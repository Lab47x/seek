/** One checked activation's tool admissions, exact execution outcomes, and per-worker limits. */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution, ToolExecutionResult, ToolGuardDenial } from '@deepseek-ai/dsh-tools'
import type { WorkspaceCheckpoint } from '@deepseek-ai/dsh-workspace-changes/types'
import { SubagentError } from './error.ts'
import type { CodingPhase, CodingPhaseEvidence } from './projection-types.ts'

/** Maximum serialized handoff, collection sizes and worker dispatches inside the task budget. */
export interface PhaseLimits {
  /** Maximum UTF-8 bytes per serialized assignment or report. */
  readonly phaseBytes: number
  /** Maximum estimated tokens per handoff, bounded by its UTF-8 byte length. */
  readonly phaseTokens: number
  /** Maximum entries in each file, mutation or blocker list. */
  readonly phaseItems: number
  /** Maximum model dispatches by one worker. */
  readonly phaseCalls: number
  /** Maximum tool calls by one worker. */
  readonly phaseTools: number
  /** Check commands require a read-only sandbox unless the operator explicitly trusts local execution. */
  readonly phaseCheckPolicy: 'read-only' | 'trusted-local'
}

/**
 * Use UTF-8 bytes as a conservative token upper bound for byte-level tokenizers.
 * @param text - complete serialized text, including delimiters.
 * @param limits - active deployment ceilings.
 * @returns whether both ceilings allow this handoff.
 */
export function fitsHandoff(text: string, limits: PhaseLimits): boolean {
  const bytes = Buffer.byteLength(text)
  return bytes <= limits.phaseBytes && bytes <= limits.phaseTokens
}

type Observations = Pick<CodingPhaseEvidence, 'checkCallId' | 'outcome' | 'duplicate' | 'exitCode' | 'mutations' | 'usage'>
const command = z.object({
  command: z.string(), run_in_background: z.literal(false).optional(), workdir: z.never().optional(),
  sandbox_permissions: z.never().optional(),
})
const file = z.object({ file_path: z.string(), sandbox_permissions: z.never().optional() })
const write = z.object({
  path: z.string(), before: z.string().nullable(), after: z.string(), operation: z.enum(['create', 'update']).optional(),
})
const foreground = z.object({
  kind: z.literal('foreground'), exitCode: z.number().int().nullable(), timedOut: z.boolean(),
  aborted: z.boolean(), signal: z.string().nullable(), cwd: z.string(), stopped: z.unknown().optional(),
  sandbox: z.object({
    mode: z.string().optional(), denied: z.boolean(), runnerFailed: z.boolean().optional(),
  }).optional(),
})

function deny(reason: string): ToolGuardDenial {
  return { reason, info: { name: 'SubagentError', code: 'PHASE_BLOCKED' } }
}

function blob(text: string, tree: string): string {
  return createHash(tree.length === 64 ? 'sha256' : 'sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex')
}

/** Observations belong to an exact execution token. Rechecking that admission consumes no additional allowance. */
export class PhaseWorker {
  /** Test exit, file mutations and usage observed by the host during this activation. */
  readonly observations: Observations = {
    checkCallId: null, outcome: 'missing', duplicate: false, exitCode: null, mutations: [],
    usage: { calls: 0, tools: 0, refused: 0, input: 0, output: 0, cached: 0, incomplete: false },
  }
  private check: ToolExecution | undefined
  private readonly admitted = new WeakSet<ToolExecution>()
  private readonly targets = new WeakMap<ToolExecution, string>()
  private unexplained = false
  /** Any refused dispatch due to the per-worker allowance invalidates the handoff. */
  exhausted = false

  constructor(
    private readonly phase: CodingPhase,
    private readonly plan: Pick<CodingPhaseEvidence, 'paths' | 'check'>,
    private readonly before: WorkspaceCheckpoint,
    private readonly limits: PhaseLimits,
    private readonly current: () => boolean,
  ) {}

  /**
   * Count model calls before dispatch, including adapter retries.
   * @param ctx - active Host context.
   * @param childId - exact child to charge.
   * @returns a disposer to stop observing the finished activation.
   */
  watch(ctx: Context, childId: SessionId): () => void {
    const { current, limits } = this
    const exhaust = () => { this.exhausted = true }
    const { usage } = this.observations
    return ctx.on('llm/dispatch', async function* ({ options }, next): AsyncGenerator<StreamChunk> {
      if (options.sessionId !== childId) {
        yield* next()
        return
      }
      if (!current()) throw new SubagentError('Phase authority changed. Reconcile the task before continuing.', 'PHASE_BLOCKED')
      if (usage.calls >= limits.phaseCalls) {
        exhaust()
        throw new SubagentError('The worker reached its model call limit.', 'PHASE_BLOCKED')
      }
      usage.calls++
      let charge: TokenUsage | undefined
      try {
        for await (const chunk of next()) {
          if (chunk.type === 'usage') charge = chunk.usage
          yield chunk
        }
      } finally {
        if (charge === undefined || charge.partial) usage.incomplete = true
        if (charge !== undefined) {
          usage.input += charge.inputTokens + (charge.cacheReadTokens ?? 0) + (charge.cacheWriteTokens ?? 0)
          usage.output += charge.outputTokens
          usage.cached += charge.cacheReadTokens ?? 0
        }
      }
    }, { global: true, prepend: true })
  }

  /**
   * Restrict tool schemas and recheck permission before execution.
   * @param agent - fresh checked worker before its first dispatch.
   */
  attach(agent: Agent): void {
    const check = this.phase !== 'edit'
    const allow = ['read', 'glob', 'grep', 'structured_output', ...check ? ['bash'] : ['edit', 'write']]
    agent.ctx.tools.restrict({ allow: allow.filter(name => name !== 'structured_output' && agent.ctx.tools.get(name, agent) !== undefined) })
    if (check && agent.ctx.get('sandboxPolicy') !== undefined) {
      agent.session.append('sandbox/mode', { mode: 'read-only', source: 'delegation' })
    }
    if (!this.current() || agent.ctx.tools.get('structured_output', agent) === undefined
      || agent.ctx.tools.getAll(agent).some(tool => !allow.includes(tool.name))
      || !allow.slice(4).some(name => agent.ctx.tools.get(name, agent) !== undefined)) {
      throw new SubagentError('The child preset lacks the required native tools or the task changed.', 'PHASE_BLOCKED')
    }
    agent.ctx.tools.guard((exec) => {
      if (!this.current()) return deny('The task or permissions changed. Return to the lead.')
      if (exec.host !== undefined || exec.parent !== undefined) return deny('Use only direct local tools for this phase.')
      if (!this.admitted.has(exec)) {
        if (this.observations.usage.tools >= this.limits.phaseTools) {
          this.exhausted = true
          return deny('The worker reached its tool limit.')
        }
        this.admitted.add(exec)
        this.observations.usage.tools++
      }
      if (allow.slice(0, 4).includes(exec.name)) return
      if (!check && (exec.name === 'edit' || exec.name === 'write')) {
        const parsed = file.safeParse(exec.arguments)
        if (parsed.success) {
          const expected = resolve(this.before.cwd, parsed.data.file_path)
          const owned = this.plan.paths.find(path => resolve(this.before.cwd, path) === expected)
          const workspace = agent.ctx.get('workspaceChanges')
          if (owned !== undefined && workspace?.guardMutation !== undefined) {
            workspace.guardMutation(exec, expected)
            this.targets.set(exec, owned)
            return
          }
        }
      }
      if (check && exec.name === 'bash' && command.safeParse(exec.arguments).data?.command === this.plan.check) {
        if (this.check === undefined) {
          this.check = exec
          this.observations.checkCallId = exec.callId
        }
        if (exec.token === this.check.token) return
        this.observations.duplicate = true
        return deny('This attempt already has a check. Report the first result.')
      }
      return deny('This operation is outside the assigned phase. Report any blocker through structured_output.')
    }, { recheck: true })
    agent.ctx.on('tools/result', (exec, result) => {
      if (exec.agent !== agent) return
      if (result.isError) this.observations.usage.refused++
      if (check && exec.name === 'bash') this.observeCheck(exec, result)
      if (!check && !result.isError && (exec.name === 'edit' || exec.name === 'write')) this.observeMutation(exec, result.value)
    })
  }

  private observeCheck(exec: ToolExecution, result: ToolExecutionResult): void {
    const facts = this.observations
    if (this.check === undefined) {
      this.check = exec
      facts.checkCallId = exec.callId
      if (!result.isError) {
        facts.outcome = 'inconclusive'
        return
      }
    }
    if (this.check.token !== exec.token) {
      facts.duplicate = true
      return
    }
    if (result.isError) {
      const code = result.error.info?.code
      if (code === 'TOOL_TIMEOUT') facts.outcome = 'timed-out'
      else if (code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH') facts.outcome = 'stopped'
      else facts.outcome = 'denied'
      return
    }
    const data = foreground.safeParse(result.value).data
    if (!data || data.cwd !== this.before.cwd) {
      const promoted = z.object({ kind: z.enum(['promoted', 'background']) }).safeParse(result.value)
      facts.outcome = promoted.success ? 'promoted' : 'inconclusive'
      return
    }
    if (data.sandbox?.denied || data.sandbox?.runnerFailed
      || (this.limits.phaseCheckPolicy === 'read-only' && data.sandbox?.mode !== 'read-only')) facts.outcome = 'denied'
    else if (data.timedOut) facts.outcome = 'timed-out'
    else if (data.aborted || data.signal !== null || data.stopped !== undefined) facts.outcome = 'stopped'
    else if (data.exitCode !== 0 && data.exitCode !== 1) facts.outcome = 'inconclusive'
    else facts.outcome = data.exitCode === 0 ? 'passed' : 'failed'
    facts.exitCode = data.exitCode
  }

  private observeMutation(exec: ToolExecution, value: unknown): void {
    const path = this.targets.get(exec)
    const data = write.safeParse(value).data
    if (!path || !data || data.path !== resolve(this.before.cwd, path)
      || (data.before === null && data.operation !== 'create')) {
      this.unexplained = true
      return
    }
    this.observations.mutations.push({
      path, callId: exec.callId,
      before: data.before === null ? null : blob(data.before, this.before.tree),
      after: blob(data.after, this.before.tree),
    })
  }

  /**
   * Compare successfully observed mutations to the complete Git delta.
   * @param after - independent post-work checkpoint.
   * @returns whether each path has a complete chain from its initial to final Git version.
   */
  ownsDelta(after: WorkspaceCheckpoint): boolean {
    const versions = new Map(after.delta.map(row => [row.path, row.before]))
    if (this.unexplained || versions.size !== after.changed.length
      || after.changed.some(path => !versions.has(path))) return false
    for (const mutation of this.observations.mutations) {
      if (versions.get(mutation.path) !== mutation.before) return false
      versions.set(mutation.path, mutation.after)
    }
    return after.delta.every(row => row.after !== null && row.after !== row.before && versions.get(row.path) === row.after
      && (row.afterMode === '100644' || row.afterMode === '100755')
      && (row.beforeMode === row.afterMode || (row.before === null && row.afterMode === '100644')))
  }
}
