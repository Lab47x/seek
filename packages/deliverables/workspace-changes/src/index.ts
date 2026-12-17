/**
 * Summarizes the files each top-level turn changed from git working-tree
 * snapshots taken at turn start and turn end, plus whole-file captures taken
 * around each file-tool edit for paths git does not cover, and serves each
 * listed file's before-and-after comparison on demand. Each summary is
 * announced by a `workspace/changes` Session event that carries only the turn
 * number; summaries and comparisons are served through the `workspaceChanges`
 * service until the Session is disposed. Outside a git repository, or without
 * git, the summary lists file-tool edits only.
 */
import { homedir, tmpdir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { ToolExecutionFailure } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { FsError, type FsTarget } from '@deepseek-ai/dsh-fs'
import { GitRunner } from './git.ts'
import { TurnRecorder } from './recorder.ts'
import type { WorkspaceChanges } from './types.ts'

export type {
  CheckoutId, WorkspaceDelta, WorkspaceCheckpoint, WorkspaceChangedFile, WorkspaceChanges,
  WorkspaceChangesSummary, WorkspaceDiffHunk, WorkspaceFileDiff,
} from './types.ts'

/** Stable Loader identity. */
export const name = 'workspace-changes'

/** Services used to run git, resolve mutation targets, and observe turns. */
export const inject = ['subprocess', 'fs']

/** Snapshot, capture, and comparison bounds. Invalid values fail plugin load. */
export interface Config {
  /** Require a fresh root decision for each tool with possible side effects. */
  askBeforeEffects?: boolean
  /** Milliseconds one git command may run before the turn's record is abandoned. */
  timeoutMs: number
  /** Bytes of git output retained per command; a larger diff listing abandons the record. */
  outputMaxBytes: number
  /** Maximum files carried by one summary; `total` still reports the complete count. */
  maxFiles: number
  /**
   * Bytes a file may hold to be captured around a file-tool edit or read from a snapshot for its comparison.
   * A larger file gets no comparison; one captured around a file-tool edit is also listed without counts.
   */
  maxFileBytes: number
  /** Milliseconds a line comparison may run before it degrades to whole-file replacement. */
  diffTimeoutMs: number
}

/** Schemastery validation for {@link Config}. */
export const Config: z<Config> = z.object({
  askBeforeEffects: z.boolean().default(false),
  timeoutMs: z.number().default(3_000),
  outputMaxBytes: z.number().default(8 * 1024 * 1024),
  maxFiles: z.number().default(500),
  maxFileBytes: z.number().default(2 * 1024 * 1024),
  diffTimeoutMs: z.number().default(100),
})

/** The original directory of a summarized Session: a top-level Session with a recorded directory. */
function eligible(session: Session): string | undefined {
  const { cwd, origin, delegationDepth } = session.header
  return origin === 'subagent' || (delegationDepth ?? 0) > 0 ? undefined : cwd
}

/**
 * Resolve the git executable once. On macOS the Xcode stub at `/usr/bin/git`
 * opens an installer dialog instead of running, so it counts as absent until
 * developer tools are selected.
 * @param ctx - subprocess capability.
 * @param signal - plugin lifetime.
 * @returns the executable path, or null when git is unavailable.
 */
async function resolveGit(ctx: Context, signal: AbortSignal): Promise<string | null> {
  let executable: string
  try {
    executable = await ctx.subprocess.resolveExecutable('git', undefined, signal)
  } catch {
    return null
  }
  if (process.platform !== 'darwin' || executable !== '/usr/bin/git') return executable
  const probe = ctx.subprocess.spawn({
    argv: ['/usr/bin/xcode-select', '-p'], cwd: homedir(),
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } }, graceMs: 1_000, signal,
  })
  const outcome = await probe.done.catch(() => ({ exitCode: null }))
  return outcome.exitCode === 0 ? executable : null
}

/**
 * Observe top-level turns of every Session with a working directory, capture
 * file-tool edits, announce change summaries, and serve them with their
 * comparisons as `workspaceChanges`.
 * @param ctx - host context with `subprocess` and `fs`.
 * @param config - validated bounds.
 */
export function apply(ctx: Context, config: Config): void {
  for (const [field, value] of [
    ['timeoutMs', config.timeoutMs], ['outputMaxBytes', config.outputMaxBytes], ['maxFiles', config.maxFiles],
    ['maxFileBytes', config.maxFileBytes], ['diffTimeoutMs', config.diffTimeoutMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`workspace-changes requires a positive integer ${field}`)
  }
  const lifetime = new AbortController()
  const recorders = new Map<Session, TurnRecorder>()
  const mutations = new WeakMap<object, TurnRecorder>()
  const byId = new Map<SessionId, TurnRecorder>()
  const forget = (session: Session): Promise<void> => {
    const recorder = recorders.get(session)
    recorders.delete(session)
    byId.delete(session.id)
    return recorder?.dispose() ?? Promise.resolve()
  }
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.all([...recorders.keys()].map(forget))
  })
  const mutationChecks = new WeakMap<object, string>()
  const service: WorkspaceChanges = {
    guardMutation: (actor, expected) => { mutationChecks.set(actor, expected) },
    checkpoint: (id, signal, prior) => byId.get(id)?.checkpoint(signal, prior) ?? Promise.resolve(undefined),
    summary: (sessionId, seq) => byId.get(sessionId)?.summary(seq),
    diff: (sessionId, seq, index, signal) => byId.get(sessionId)?.diff(seq, index, signal) ?? Promise.resolve(undefined),
  }
  ctx.provide('workspaceChanges', service)
  if (config.askBeforeEffects) installEffectPolicy(ctx, service)
  let runner: Promise<GitRunner | null> | undefined
  const gitRunner = (): Promise<GitRunner | null> => {
    runner ??= resolveGit(ctx, lifetime.signal).then((executable) => {
      if (executable === null) {
        ctx.logger.info('workspace-changes: git is unavailable; only file-tool edits are summarized')
        return null
      }
      return new GitRunner(ctx.subprocess, executable, { timeoutMs: config.timeoutMs, outputMaxBytes: config.outputMaxBytes })
    })
    return runner
  }
  const recorderFor = (session: Session, original: string): TurnRecorder => {
    let recorder = recorders.get(session)
    if (recorder === undefined) {
      // The Session's directory now; `workspace-root/change` events report later moves.
      recorder = new TurnRecorder(session, ctx.get('workingDirectory')?.get(session) ?? original, {
        git: gitRunner(), tempRoot: tmpdir(), maxFiles: config.maxFiles,
        maxFileBytes: config.maxFileBytes, diffTimeoutMs: config.diffTimeoutMs,
        warn: (message) => { ctx.logger.warn(message) },
      })
      recorders.set(session, recorder)
      byId.set(session.id, recorder)
    }
    return recorder
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      const original = eligible(session)
      if (original !== undefined) recorderFor(session, original).start(event.data.turn)
      return
    }
    if (event.type === 'workspace-root/change') recorders.get(session)?.moveTo(event.data.cwd)
    else if (event.type === 'tool/result') recorders.get(session)?.observe(event)
    else if (event.type === 'turn/end') recorders.get(session)?.end(event.data.turn)
  })
  ctx.on('session/disposed', (session) => { void forget(session) })
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    await recorders.get(agent.session)?.stopping(turn)
  })
  const capture = async (target: FsTarget, actor: object | undefined): Promise<void> => {
    if (actor === undefined) return
    const expected = mutationChecks.get(actor)
    if (expected !== undefined && ctx.fs.processPath(target) !== expected) {
      throw new FsError('The resolved edit target differs from the assigned file.', 'FS_PERMISSION_DENIED')
    }
    const recorder = mutations.get(actor)
    if (recorder === undefined) return
    recorder.capture(ctx.fs.processPath(target))
    await recorder.settled()
  }
  ctx.on('fs/write-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('fs/edit-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('fs/delete-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session
    // A call bound to a non-local host mutates that host's files, not the Session directory.
    const recorder = session === undefined || exec.host !== undefined ? undefined : recorders.get(session)
    if (recorder !== undefined) {
      mutations.set(exec, recorder)
      await recorder.settled()
    }
    return next()
  })
}

function refused(message: string, approvalCode?: 'APPROVAL_REJECTED' | 'APPROVAL_CANCELLED' | 'APPROVAL_UNAVAILABLE'): ToolExecutionFailure {
  const info = approvalCode ? { name: 'ApprovalError', code: approvalCode } : { name: 'EffectPolicyError', code: 'EFFECT_WITHHELD' }
  return {
    isError: true, content: [{ type: 'text', text: message }],
    error: { message, info },
  }
}

function authority(ctx: Context, actor: Agent | undefined): Agent | undefined {
  const seen = new Set<Session>()
  while (actor && actor.session.header.origin === 'subagent') {
    const { session } = actor
    if (seen.has(session) || !session.header.parentSession) return
    seen.add(session)
    actor = ctx.get('agents')?.get(session.header.parentSession)
  }
  return actor
}

/** Only the exact frozen call may proceed. A denial covers other tools and descendants. */
function installEffectPolicy(ctx: Context, service: WorkspaceChanges): void {
  const revisions = new WeakMap<Session, number>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'approval/policy' || event.type === 'workspace-root/change' || ['sandbox/mode'].includes(event.type)
      || event.type === 'turn/end' || event.type === 'user/message' && event.data.source.kind === 'user'
      || event.type === 'approval/decided' && event.data.outcome !== 'allowed-once') {
      revisions.set(session, event.seq)
    }
  })
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.definition?.planSafe === true || exec.definition?.delegatesEffects) return next()
    const owner = authority(ctx, exec.agent)
    const approval = ctx.get('approval')
    if (!owner || !approval || !approval.canRequestEffect(owner.session)) {
      return refused('A new user request and an interactive approval are required for this operation.')
    }
    const args = exec.arguments
    if (exec.host || (args && typeof args === 'object' && 'run_in_background' in args && args.run_in_background)) {
      return refused('Remote and background operations cannot use a local one-time approval.')
    }
    if (args && typeof args === 'object' && ('workdir' in args || 'sandbox_permissions' in args)) {
      return refused('Run the operation in the approved workspace under its current sandbox policy.')
    }
    const session = owner.session
    const caller = exec.agent?.session
    if (!caller) return refused('Missing task owner.')
    const callerRevision = revisions.get(caller)
    const revision = revisions.get(session)
    const current = () => !exec.signal.aborted && revision === revisions.get(session)
      && callerRevision === revisions.get(caller)
      && authority(ctx, exec.agent) === owner && approval.canRequestEffect(session)
    const before = await service.checkpoint?.(session.id, exec.signal)
    if (!before || !current()) return refused('A current Git checkout and an active turn are required for approval.')
    const inScope = () => (ctx.get('workingDirectory')?.get(caller) ?? caller.header.cwd) === before.cwd
    if (!inScope()) return refused('The caller is outside the approved workspace.')
    const actor = exec.agent === owner ? 'Lead' : 'Worker'
    const reason = `${actor} · ${exec.name} · ${before.cwd} · ${before.base.slice(0, 12)} / ${before.tree.slice(0, 12)}`
    const command = args && typeof args === 'object' && 'command' in args ? args.command : undefined
    const details = exec.name === 'bash' && typeof command === 'string' && exec.agent === owner
      ? reason : reason + '\n' + JSON.stringify(args)
    const answer = await approval.request({
      agent: owner, toolName: exec.name, callId: exec.callId, signal: exec.signal, reason,
      displayReason: { en: details },
    })
    if (answer === 'rejected') return refused('Operation declined. Do not retry through another tool.', 'APPROVAL_REJECTED')
    if (answer === 'cancelled') return refused('Approval cancelled. The operation did not run.', 'APPROVAL_CANCELLED')
    if (answer !== 'allowed-once') return refused('Approval unavailable. The operation did not run.', 'APPROVAL_UNAVAILABLE')
    if (!current()) return refused('Approval expired. The operation did not run.')
    const after = await service.checkpoint?.(session.id, exec.signal)
    if (!current() || !inScope() || !after || before.checkout !== after.checkout || before.cwd !== after.cwd
      || before.base !== after.base || before.tree !== after.tree) {
      return refused('The task or checkout changed during approval. The operation did not run.')
    }
    return next()
  })
}
