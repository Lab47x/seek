/** Sequential coding delegation with one-shot workers and checkout-bound observations. */
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-shell'
import type { WorkspaceCheckpoint } from '@deepseek-ai/dsh-workspace-changes/types'
import type { CodingPhase, CodingPhaseEvidence } from './projection-types.ts'
import type { CodingPhaseState } from './phase-projection.ts'
import { fitsHandoff, PhaseWorker, type PhaseLimits } from './phase-worker.ts'
import { SubagentError } from './error.ts'
import type { SubagentActivationSpec, SubagentResult } from './types.ts'

/** Only Reproduce accepts a brief. Later steps inherit the exact check and file ownership. */
export interface CodingPhaseRequest extends Pick<SubagentActivationSpec, 'agentOptions' | 'agentPreset' | 'maxDepth'> {
  readonly parent: Agent
  readonly signal: AbortSignal
  readonly provider: string
  readonly phase: CodingPhase
  readonly objective?: string | undefined
  readonly check?: string | undefined
  readonly paths?: string[] | undefined
}

type Brief = Pick<CodingPhaseEvidence, 'objective' | 'check' | 'paths'>
type Verdict = Pick<CodingPhaseEvidence, 'status' | 'next' | 'blocker' | 'blockerCode'>
type Scope = Pick<CodingPhaseEvidence, 'instruction' | 'directory' | 'policy'>

const report = z.object({
  answer: z.string().trim().min(1),
  changed: z.array(z.string()),
  blockers: z.array(z.string()),
}).strict()

function blocked(reason: string): never {
  throw new SubagentError(reason, 'PHASE_BLOCKED')
}

function scopeOf(parent: Agent, state: CodingPhaseState): Scope {
  const { session, ctx } = parent
  const policy = createHash('sha256').update(JSON.stringify([
    state.permissions, ctx.get('permissionPresets')?.current(session), ctx.get('sandboxPolicy')?.resolve({ session }),
    ctx.get('approval')?.overrideOf(session), ctx.get('workingDirectory')?.host(session),
  ])).digest('hex')
  return { instruction: state.instruction, directory: state.directory, policy }
}

function sameScope(a: Scope, b: Scope): boolean {
  return a.instruction === b.instruction && a.directory === b.directory && a.policy === b.policy
}

function planFor(request: CodingPhaseRequest, state: CodingPhaseState, before: WorkspaceCheckpoint, scope: Scope): Brief {
  if (request.phase === 'reproduce') {
    const objective = request.objective?.trim()
    const check = request.check?.trim()
    const paths = request.paths
    if (!objective || !check || !paths?.length) blocked('Start Reproduce with an objective, exact test command and owned file paths.')
    if (paths.some(path => !path || isAbsolute(path) || relative(before.cwd, resolve(before.cwd, path)).split(sep).join('/') !== path
      || path.split('/').some(part => part === '..' || part === '.git'))) {
      blocked('Use exact repository-relative file paths without traversal.')
    }
    return { objective, check, paths: [...new Set(paths)] }
  }
  if (request.objective !== undefined || request.check !== undefined || request.paths !== undefined) {
    blocked('Start a new Reproduce phase to change requirements or ownership.')
  }
  const previous = state.entries.at(-1)
  if (previous?.next === 'done') blocked('The check already passed. Review the combined diff or start a new reproduction.')
  if (previous === undefined || previous.next !== request.phase) {
    blocked(`Run ${previous?.next ?? 'reproduce'} before proceeding. New requirements start at Reproduce.`)
  }
  if (previous.checkout !== before.checkout || previous.base !== before.base || previous.revision !== before.tree) {
    blocked('The worktree changed after the last handoff. Review the diff and reproduce again.')
  }
  if (!sameScope(scope, previous) || state.recovery === 'uncertain' || state.recovery === 'reconcile') {
    blocked('Review the current instructions, permissions and diff. Reconcile the brief in a new Reproduce phase.')
  }
  return { objective: previous.objective, paths: previous.paths, check: previous.check }
}

function retry(next: CodingPhase, blockerCode: Verdict['blockerCode'], blocker: string): Verdict {
  return { status: 'blocked', next, blockerCode, blocker }
}

function verdict(
  phase: CodingPhase, plan: Brief, before: WorkspaceCheckpoint, after: WorkspaceCheckpoint,
  worker: PhaseWorker, output: z.infer<typeof report> | undefined,
): Verdict {
  if (before.checkout !== after.checkout || before.base !== after.base || before.cwd !== after.cwd) {
    return retry('reproduce', 'scope', 'The checkout changed during the phase.')
  }
  if (after.changed.some(path => !plan.paths.includes(path)) || !worker.ownsDelta(after)
    || (phase !== 'edit' && before.tree !== after.tree)) {
    return retry('reproduce', 'conflict', 'Unexplained workspace changes. Review the diff before restarting.')
  }
  const recovery = before.tree === after.tree ? phase : 'reproduce'
  if (worker.exhausted) return retry(recovery, 'limit', 'The phase exceeded its allowance. Inspect the worker history.')
  if (!output) return retry(recovery, 'worker', 'The worker did not return a complete handoff.')
  if (output.blockers.length > 0) return retry(recovery, 'worker', output.blockers.join('\n'))
  if (output.changed.length !== after.changed.length || after.changed.some(path => !output.changed.includes(path))) {
    return retry(recovery, 'worker', 'The reported files differ from the observed diff.')
  }
  if (phase === 'edit') {
    if (after.changed.length === 0) return retry('edit', 'worker', 'No edit appeared in the worktree.')
    return { status: 'returned', next: 'verify', blocker: '', blockerCode: 'none' }
  }
  const { outcome, duplicate } = worker.observations
  if (duplicate || (outcome !== 'passed' && outcome !== 'failed')) {
    return retry(phase, 'check', 'A single conclusive foreground check is required. Inspect the worker history.')
  }
  if (phase === 'reproduce') {
    if (outcome !== 'failed') return retry(phase, 'check', 'The check passed before the edit. Review the reproduction.')
    return { status: 'verified', next: 'edit', blocker: '', blockerCode: 'none' }
  }
  if (outcome === 'failed') return retry('edit', 'check', 'The check still fails on the edited tree.')
  return { status: 'passed', next: 'done', blocker: '', blockerCode: 'none' }
}

/** Serialize checked workers by checkout. Durable decisions come from the lead's committed tool results. */
export class CodingPhases {
  private readonly active = new Set<string>()

  constructor(
    private readonly ctx: Context,
    private readonly history: (lead: Agent) => CodingPhaseState,
    private readonly limits: PhaseLimits,
  ) {}

  /**
   * Gate phase registration on the active host services.
   * @returns whether the host supports the check policy and workspace checkpoints.
   */
  supported(): boolean {
    const workspace = this.ctx.get('workspaceChanges')
    return workspace?.checkpoint !== undefined && workspace.guardMutation !== undefined
      && (this.limits.phaseCheckPolicy === 'trusted-local'
        || (this.ctx.get('sandboxPolicy') !== undefined && this.ctx.get('shell')?.sandboxMode !== undefined))
  }

  /**
   * Inbox insertion commits the deduplication marker synchronously.
   * @param parent - owning lead.
   * @param childId - failed attempt selected in the Session panel.
   * @returns whether this attempt already has or just received a recovery request.
   */
  retry(parent: Agent, childId: SessionId): boolean {
    const state = this.history(parent)
    const row = state.entries.at(-1)
    if (!row || row.childId !== childId || !sameScope(scopeOf(parent, state), row)
      || row.status !== 'blocked' || row.next === 'done' || row.blockerCode === 'uncertain'
      || row.blockerCode === 'conflict' || row.blockerCode === 'scope' || state.active || !this.supported()) return false
    if (state.recovery === 'requested') return true
    if (state.recovery !== null || parent.status !== 'idle' || parent.inbox.nextTurn.length || parent.inbox.nextStep.length) return false
    const args = row.next === 'reproduce'
      ? { phase: row.next, objective: row.objective, check: row.check, paths: row.paths }
      : { phase: row.next }
    const text = `Retry the failed ${row.phase} attempt. Review its evidence and call coding_phase with ${JSON.stringify(args)}.`
    if (!fitsHandoff(text, this.limits)) return false
    parent.followup(createUserMessage({
      source: { kind: 'subagent-phase-retry', childId, form: 'notice', summary: `Retry ${row.next}` },
      content: [{ type: 'text', text }],
    }))
    return true
  }

  /**
   * Produce one receipt for the lead's committed tool result.
   * @param request - validated tool arguments and owning runtime identities.
   * @returns a host-observed receipt, including recoverable failure details.
   */
  async run(request: CodingPhaseRequest): Promise<CodingPhaseEvidence> {
    const { parent, signal, phase, provider } = request
    signal.throwIfAborted()
    const runtime = this.ctx.subagents
    const backend = runtime.getProvider(provider)
    if (runtime.rootOf(parent) !== parent || backend?.continuable !== true || backend.inheritsParentContext
      || parent.ctx.get('workingDirectory')?.host(parent.session) !== undefined) {
      blocked('Use a fresh local worker from the lead Session.')
    }
    const workspace = this.ctx.get('workspaceChanges')
    if (workspace?.checkpoint === undefined || !this.supported()) blocked('Enable workspace checkpoints and a supported check runner.')
    const depth = Math.min(runtime.resolveMaxDepth() ?? Infinity, request.maxDepth ?? Infinity)
    const state = this.history(parent)
    const scope = scopeOf(parent, state)
    const current = (): boolean => sameScope(scope, scopeOf(parent, this.history(parent))) && this.supported()
      && !parent.inbox.nextTurn.some(message => message.source.kind === 'user')
      && !parent.inbox.nextStep.some(message => message.source.kind === 'user')
      && this.ctx.get('workspaceChanges') === workspace && runtime.getProvider(provider) === backend
    const before = await workspace.checkpoint(parent.id, signal)
    if (!before?.checkout || !current()) blocked('Use the same local Git repository root with a committed base and no submodules.')
    signal.throwIfAborted()
    if (this.active.has(before.checkout) || runtime.capacityOf(parent).running > 0) blocked('Wait for current workers to finish before starting a coding phase.')
    const plan = planFor(request, state, before, scope)
    const work = phase === 'edit'
      ? 'Use edit or write on the owned files only. Return the changed paths, without running the test.'
      : 'Run the exact check once with bash in the default directory. Do not edit files. Report any denial or interruption.'
    const prompt = [
      `Coding phase: ${phase}. ${plan.objective}`,
      `Owned files: ${JSON.stringify(plan.paths)}. Revision: ${before.tree}.`,
      `Check: ${plan.check}`, work,
      'Return a short answer, exact repository-relative changed paths and blockers using structured_output.',
    ].join('\n')
    if ((request.paths?.length ?? plan.paths.length) > this.limits.phaseItems
      || !fitsHandoff(prompt, this.limits) || !fitsHandoff(JSON.stringify(plan), this.limits)) {
      blocked('The phase handoff exceeds the configured limits. Shorten the brief or reduce the file list.')
    }
    this.active.add(before.checkout)
    try {
      const childId = brandString<SessionId>(randomUUID())
      const worker = new PhaseWorker(phase, plan, before, this.limits, current)
      const unwatch = worker.watch(this.ctx, childId)
      const off = this.ctx.on('agent/created', ({ agent }) => {
        if (agent.id === childId) worker.attach(agent)
      }, { global: true, prepend: true })
      let result: SubagentResult
      try {
        const run = await runtime.startActivation({
          provider, parent, signal, childId, delivery: 'caller', oneShot: true, cwd: before.cwd, maxDepth: depth,
          label: `[Seek · ${phase}]`,
          ...request.agentOptions === undefined ? {} : { agentOptions: request.agentOptions },
          ...request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset },
          prompt: [{ type: 'text', text: prompt }],
          outputSchema: {
            type: 'object', additionalProperties: false, required: ['answer', 'changed', 'blockers'],
            properties: {
              answer: { type: 'string' }, changed: { type: 'array', items: { type: 'string' } },
              blockers: { type: 'array', items: { type: 'string' } },
            },
          },
        })
        const cancel = (): void => { void run.dispose().catch(() => undefined) }
        signal.addEventListener('abort', cancel, { once: true })
        try {
          signal.throwIfAborted()
          result = await run.result
        } finally {
          signal.removeEventListener('abort', cancel)
          await run.dispose()
        }
      } finally {
        off()
        unwatch()
      }
      signal.throwIfAborted()
      const after = await workspace.checkpoint(parent.id, signal, before.tree)
      signal.throwIfAborted()
      const parsed = report.safeParse(result.structured)
      const output = result.stopReason === 'completed' && parsed.success ? parsed.data : undefined
      if (output && (output.blockers.length > this.limits.phaseItems || output.changed.length > this.limits.phaseItems
        || !fitsHandoff(JSON.stringify(output), this.limits))) worker.exhausted = true
      let decision: Verdict
      if (!after) decision = retry('reproduce', 'uncertain', 'The final checkout could not be verified. Review all changes.')
      else if (!current()) decision = retry('reproduce', 'scope', 'The task or permissions changed. Reconcile the brief.')
      else decision = verdict(phase, plan, before, after, worker, output)
      const receipt: CodingPhaseEvidence = {
        kind: 'coding-phase', ...plan, ...scope, phase, childId, checkout: before.checkout, base: before.base,
        revision: after?.tree ?? before.tree, changed: after?.changed ?? [], ...worker.observations,
        answer: worker.exhausted ? '' : output?.answer ?? '', ...decision,
      }
      if (receipt.changed.length > this.limits.phaseItems || receipt.mutations.length > this.limits.phaseItems
        || !fitsHandoff(JSON.stringify(receipt), this.limits)) {
        blocked('The receipt exceeds the phase limits. Review the worker history and worktree before restarting.')
      }
      return receipt
    } finally {
      this.active.delete(before.checkout)
    }
  }
}
