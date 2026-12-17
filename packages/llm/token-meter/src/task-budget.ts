/** Admission and settlement for a coding task, shared by its root and in-process children. */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolExecutionFailure, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { taskProjection } from './task-projection.ts'
import type { Charge, Prefix, Reservation, TaskState } from './task-projection.ts'

const limit = z.number().int().positive()
const price = z.number().nonnegative()
const rate = z.object({
  version: z.string().min(1), provider: z.string().min(1), model: z.string().min(1),
  input: price, output: price, read: price, write: price,
}).strict()
type Rate = z.infer<typeof rate>
/** Validated per-task admission limits and optional per-million USD rates. */
export const taskBudgetSchema = z.object({
  maxCalls: limit.optional(), maxTools: limit.optional(), maxDurationMs: limit.optional(),
  maxTokens: limit.optional(), maxCostUsd: price.optional(),
  reserveCalls: z.number().int().nonnegative().optional(), rates: z.array(rate).optional(),
}).strict().refine(b => !b.reserveCalls || (b.maxCalls !== undefined && b.reserveCalls < b.maxCalls),
  'reserveCalls requires a larger maxCalls')
/** Opt-in host configuration for admission across all in-process workers. */
export type TaskBudget = z.infer<typeof taskBudgetSchema>

function valid(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0
}

/** Treat absent counters as unknown. A reported total can still prove the exact charge.
 * @param usage - final disjoint counters reported by this attempt.
 * @param rates - per-million prices matched to the provider and model.
 * @returns a charge with explicit uncertainty, or null for missing or invalid usage.
 */
export function classify(usage: TokenUsage | undefined, rates?: Rate): Charge | null {
  if (!usage || !valid(usage.inputTokens) || !valid(usage.outputTokens)) return null
  const input = usage.inputTokens
  const output = usage.outputTokens
  const read = valid(usage.cacheReadTokens) ? usage.cacheReadTokens : null
  const write = valid(usage.cacheWriteTokens) ? usage.cacheWriteTokens : null
  const known = input + output + (read ?? 0) + (write ?? 0)
  if (!valid(known)) return null
  const reported = usage.totalTokens
  const consistent = valid(reported) && reported >= known
  const total = consistent ? reported : known
  const exact = !usage.partial && (consistent || (reported === undefined && read !== null && write !== null))
  const usd = rates && exact && total === known && read !== null && write !== null
    ? (input * rates.input + output * rates.output + read * rates.read + write * rates.write) / 1_000_000
    : null
  return { input, output, read, write, total, exact, usd }
}

interface Trace {
  route: string
  tools: string
  system: string
  history: string
  messages: number
  bytes: number
}

/** Only keyed digests live in memory. The log receives byte counts and change categories. */
function trace(key: Buffer, options: GenerateOptions, previous?: Trace): { next: Trace; prefix: Prefix } {
  const hash = (text: string): string => createHmac('sha256', key).update(text).digest('base64url')
  const route = hash(JSON.stringify([options.provider, options.model, options.reasoningEffort, options.temperature, options.stop]))
  const declarations = JSON.stringify(options.tools ?? [])
  const instructions = JSON.stringify(options.system ?? [])
  const tools = hash(declarations)
  const system = hash(instructions)
  const history = createHash('sha256')
  let bytes = 0
  let messages = 0
  let matched = previous?.messages === 0
  for (const message of options.messages) {
    // Preserve the order of developer and system updates in the conversation.
    const text = JSON.stringify(message.role === 'tool'
      ? [message.role, message.toolCallId, message.isError, message.content]
      : [message.role, message.content])
    bytes += Buffer.byteLength(text)
    history.update(text)
    if (++messages === previous?.messages) matched = hash(history.copy().digest('hex')) === previous.history
  }
  const next = { route, tools, system, history: hash(history.digest('hex')), messages, bytes }
  const toolsBytes = Buffer.byteLength(declarations)
  const systemBytes = Buffer.byteLength(instructions)
  const change = !previous ? 'cold' : previous.route !== route ? 'route' : previous.tools !== tools ? 'tools'
    : previous.system !== system ? 'system' : !matched ? 'history' : previous.messages === messages ? 'same' : 'append'
  const matchedBytes = change === 'cold' || change === 'route' || change === 'tools' ? 0
    : toolsBytes + (change === 'system' ? 0 : systemBytes + (matched ? previous?.bytes ?? 0 : 0))
  return { next, prefix: { change, toolsBytes, systemBytes, historyBytes: bytes, matchedBytes } }
}

function storeOf(ctx: Context) {
  const sessions = ctx.get('sessions')
  if (!sessions) throw new LlmError('Task accounting requires a session store.', 'TASK_LIMIT')
  return sessions
}

// The producer of an auxiliary purpose is optional. Avoid a dependency on
// compaction-basic (which itself uses token-meter).
function isSummary(options: GenerateOptions<string>): boolean {
  return options.purpose === 'compaction'
}

function rootOf(ctx: Context, session: Session): Session {
  const seen = new Set<Session>()
  while (session.header.origin === 'subagent') {
    const parent = session.header.parentSession && storeOf(ctx).get(session.header.parentSession)
    if (!parent || seen.has(parent)) throw new LlmError('The parent task is unavailable.', 'TASK_LIMIT')
    seen.add(session)
    session = parent
  }
  return session
}

function paused(message: string, code: string, previous?: ToolExecutionResult): ToolExecutionFailure {
  return {
    isError: true, error: { message, haltBatch: true, info: { name: 'TaskBudgetError', code } },
    content: [{ type: 'text', text: message }, ...previous?.content ?? []],
    ...previous?.meta === undefined ? {} : { meta: previous.meta },
    ...previous?.additionalContexts === undefined ? {} : { additionalContexts: previous.additionalContexts },
  }
}

function expired(state: TaskState, budget: TaskBudget, entry: Reservation): boolean {
  return budget.maxDurationMs !== undefined && state.start !== null
    && (entry.time < state.start || entry.time - state.start >= budget.maxDurationMs)
}

function denial(state: TaskState, budget: TaskBudget, entry: Reservation): string | undefined {
  const t = state.totals
  if (expired(state, budget, entry)) {
    return `Task time limit reached (${budget.maxDurationMs} ms). Review the task before starting another.`
  }
  if (entry.kind === 'tool') {
    if (budget.maxTools && t.tools >= budget.maxTools) {
      return `Task tool limit reached (${t.tools}/${budget.maxTools}). Review results before starting another task.`
    }
    return
  }
  const protectedCalls = entry.worker || entry.kind === 'summary' || entry.retry ? budget.reserveCalls ?? 0 : 0
  if (budget.maxCalls && t.calls + protectedCalls >= budget.maxCalls) return 'Task model call limit reached.'
  if (budget.maxTokens && t.total + state.heldTokens + entry.tokens > budget.maxTokens) return 'Insufficient task tokens for a bounded request.'
  if (budget.maxCostUsd !== undefined && t.usd + state.heldUsd + entry.usd > budget.maxCostUsd) return 'Insufficient task funds for a bounded request.'
}

function quote(model: LlmResolvedModelInfo, prices: Rate | undefined, budget: TaskBudget) {
  // Strict caps use the route's combined input/output upper bound. Never promise
  // a hard stop based on heuristic context occupancy or assumed cache hits.
  const bounded = budget.maxTokens !== undefined || budget.maxCostUsd !== undefined
  const tokens = bounded ? model.context?.contextWindow : 0
  if (tokens === undefined) throw new LlmError('This model has no context bound for the task limit.', 'TASK_LIMIT')
  if (budget.maxCostUsd !== undefined && !prices) throw new LlmError('This model has no configured price for the task limit.', 'TASK_LIMIT')
  const usd = prices ? tokens * Math.max(prices.input, prices.output, prices.read, prices.write) / 1_000_000 : 0
  return { tokens, usd }
}

const dimensions = ['maxCalls', 'maxTools', 'maxTokens', 'maxCostUsd', 'maxDurationMs'] as const

function activeBudget(config: TaskBudget, state: TaskState): TaskBudget {
  const grant = state.extension
  if (!grant || dimensions.some(key => grant.base[key] !== config[key])) return config
  return { ...config, ...grant.approved }
}

function recoveryPlan(config: TaskBudget, state: TaskState, interrupted: Reservation[],
  request: { tokens: number; usd: number }, time: number) {
  const current = activeBudget(config, state)
  const base: TaskBudget = {}
  const approved: TaskBudget = {}
  for (const key of dimensions) {
    if (config[key] !== undefined) base[key] = config[key]
    if (current[key] !== undefined) approved[key] = current[key]
  }
  const actions: string[] = []
  if (interrupted.length) {
    const tools = interrupted.filter(item => item.kind === 'tool').length
    const tokens = interrupted.reduce((sum, item) => sum + item.tokens, 0)
    const usd = interrupted.reduce((sum, item) => sum + item.usd, 0)
    actions.push(`Check the workspace and billing first. Unknown outcomes include ${tools} tool call(s) and ${interrupted.length - tools} model request(s).`)
    if (tokens || usd) actions.push(`The ledger holds ${tokens} tokens and USD ${usd}.`)
    actions.push('Keep the outstanding reservations and resume work?')
  }
  const { calls, tools, total, usd } = state.totals
  if (current.maxCalls && calls >= current.maxCalls) {
    approved.maxCalls = calls + 1
    actions.push(`Allow one more model request (${approved.maxCalls} total).`)
  }
  if (current.maxTools && tools >= current.maxTools) {
    approved.maxTools = tools + 1
    actions.push(`Allow one more tool call (${approved.maxTools} total).`)
  }
  const tokens = total + state.heldTokens + request.tokens
  if (current.maxTokens && tokens > current.maxTokens) {
    approved.maxTokens = tokens
    actions.push(`Raise the token limit from ${current.maxTokens} to ${tokens}.`)
  }
  const cost = usd + state.heldUsd + request.usd
  if (current.maxCostUsd !== undefined && cost > current.maxCostUsd) {
    approved.maxCostUsd = cost
    actions.push(`Raise the cost limit from USD ${current.maxCostUsd} to USD ${cost}.`)
  }
  const start = state.start
  if (current.maxDurationMs && start !== null && time < start) {
    throw new LlmError('The task clock moved backwards. Check the system clock before resuming.', 'TASK_LIMIT')
  }
  const extendTime = start !== null && current.maxDurationMs !== undefined && time - start >= current.maxDurationMs
  if (extendTime) actions.push(`Allow ${config.maxDurationMs} ms from approval.`)
  return { base, approved, extendTime, reason: actions.join(' ') }
}

/** Reserve synchronously before any await. Flush the reservation before dispatch.
 * @param ctx - token meter service context.
 * @param budget - validated per-task limits and prices.
 */
export async function installTaskBudget(ctx: Context, budget: TaskBudget): Promise<void> {
  const ledger = await ctx.sessionProjections.register(taskProjection)
  if (ctx.fiber.uid === null) return
  const traces = new WeakMap<Session, Trace>()
  const secret = randomBytes(32)
  const bindings = new WeakMap<Session, TaskState['task']>()
  const live = new Set<string>()
  const clocks = new WeakMap<Session, { task: TaskState['task']; epoch: number; origin: number }>()
  // Charge all elapsed time including approval waits. A restart uses the
  // journal timestamp and fails closed if the wall clock moved behind it.
  function now(root: Session, state: TaskState): number {
    const clock = clocks.get(root)
    if (clock && clock.task === state.task) return clock.epoch + Math.floor(performance.now() - clock.origin)
    const epoch = Date.now()
    clocks.set(root, { task: state.task, epoch, origin: performance.now() })
    return epoch
  }
  const interrupted = new WeakSet<Session>()
  const reviewing = new WeakSet<Session>()
  function orphans(state: TaskState) {
    const reviewed = new Set(state.reviewed)
    return [...Object.values(state.priorPending), ...Object.values(state.pending)]
      .filter(item => !live.has(item.id) && !reviewed.has(item.id))
  }
  ctx.on('session/created', (session) => {
    if (session.header.origin !== 'subagent' || !session.header.parentSession) return
    const parent = ctx.get('sessions')?.get(session.header.parentSession)
    if (parent) bindings.set(session, bindings.has(parent) ? bindings.get(parent) ?? null : ledger.stateOf(parent).task)
  })
  function unavailable(root: Session, session: Session, state: TaskState): string | undefined {
    if (state.totals.invalid || interrupted.has(root)) {
      return 'Task accounting is unavailable. Inspect the session and stored effects before resuming.'
    }
    if (session !== root && bindings.has(session) && bindings.get(session) !== state.task) {
      return 'The worker belongs to a previous task. Start a new worker for this request.'
    }
    if (reviewing.has(root) || orphans(state).length) {
      return 'A previous attempt has no confirmed outcome. Check its effects before starting a new task.'
    }
  }
  // Provider policies, including always-retry, cannot override task admission.
  ctx.on('agent/request-error', async ({ failure }, next) => failure.code === 'TASK_LIMIT' ? undefined : next(), { prepend: true })
  ctx.on('agent/pre-step', async ({ agent, messages, step, modelSelection, signal }, next) => {
    const root = agent.session
    if (step !== 1 || root.header.origin === 'subagent') return next()
    const state = ledger.stateOf(root)
    if (!state.task || state.totals.invalid || interrupted.has(root)) return next()
    const attempts = orphans(state)
    // Retry sources are contributed by the optional Session and phase controllers.
    const retry = messages.some(({ source }) => ['retry', 'subagent-phase-retry'].includes(source.kind))
    const claimed = messages.some(message => message.source.kind === 'user' && message.id === state.task)
    if (!retry && (!claimed || !attempts.length)) return next()
    if (reviewing.has(root)) throw new LlmError('Task review is already in progress.', 'TASK_LIMIT')
    let request = { tokens: 0, usd: 0 }
    if (retry && (budget.maxTokens !== undefined || budget.maxCostUsd !== undefined)) {
      const { provider, model } = modelSelection
      const llm = ctx.get('llm')
      if (!llm) throw new LlmError('Task review requires a model route.', 'TASK_LIMIT')
      const info = await llm.resolveModelInfo(provider, model, signal)
      request = quote(info, budget.rates?.find(p => p.provider === provider && p.model === model), budget)
    }
    const plan = recoveryPlan(budget, state, attempts, request, now(root, state))
    if (!plan.reason) return next()
    const approval = ctx.get('approval')
    if (!approval) throw new LlmError('Task paused. Review outstanding work with an approval channel before resuming.', 'TASK_LIMIT')
    reviewing.add(root)
    try {
      const outcome = await approval.request({ agent, toolName: 'task_budget', reason: plan.reason, signal })
      signal.throwIfAborted()
      // A refusal settles this claim. Returning it to the front of the queue
      // would repeat the same question on the user's next independent request.
      if (outcome === 'rejected') return { kind: 'reject' as const }
      const updated = ledger.stateOf(root)
      const current = ctx.get('approval')
      if (outcome !== 'allowed-once' || !updated.review?.allowed || !current
        || (current.overrideOf(root) ?? current.config.policy) === 'never'
        || updated.task !== state.task || updated.pending !== state.pending || updated.priorPending !== state.priorPending
        || updated.totals.invalid || interrupted.has(root) || ctx.fiber.uid === null) {
        throw new LlmError('Task paused. Review the current limits and pending work before resuming.', 'TASK_LIMIT')
      }
      if (plan.extendTime && state.start !== null && budget.maxDurationMs !== undefined) {
        plan.approved.maxDurationMs = now(root, state) - state.start + budget.maxDurationMs
      }
      try {
        root.append('task/usage', {
          op: 'resume', task: state.task, id: updated.review.id, attempts: attempts.map(item => item.id),
          extension: { base: plan.base, approved: plan.approved },
        })
        await storeOf(ctx).flush(root)
      } catch (error) {
        interrupted.add(root)
        throw new LlmError('Could not save the budget decision. Reopen the session and check task history.', 'TASK_LIMIT', { cause: error })
      }
      signal.throwIfAborted()
    } finally {
      reviewing.delete(root)
    }
    return next()
  }, { prepend: true })
  ctx.on('llm/dispatch', async function* ({ options, model }, next): AsyncGenerator<StreamChunk> {
    if (!options.sessionId) {
      yield* next()
      return
    }
    const session = storeOf(ctx).get(options.sessionId)
    if (!session) throw new LlmError('The task session is no longer available.', 'TASK_LIMIT')
    const root = rootOf(ctx, session)
    const state = ledger.stateOf(root)
    const problem = unavailable(root, session, state)
    if (problem) throw new LlmError(problem, 'TASK_LIMIT')
    const limits = activeBudget(budget, state)
    const rates = budget.rates?.find(p => p.provider === options.provider && p.model === options.model)
    const worker = root !== session
    const summary = isSummary(options)
    const sample = summary ? undefined : trace(secret, options, traces.get(session))
    const reservation: Reservation = {
      op: 'reserve', id: randomUUID(), kind: summary ? 'summary' : 'model', time: now(root, state),
      task: state.task, session: session.id,
      worker, retry: !summary && ledger.stateOf(session).retry, ...quote(model, rates, budget),
      rateVersion: rates?.version ?? null, outputLimit: options.maxTokens ?? model.defaultMaxTokens ?? null,
      prefix: sample?.prefix ?? null, callLimit: limits.maxCalls ?? null,
    }
    const blocked = denial(ledger.stateOf(root), limits, reservation)
    if (blocked) throw new LlmError(blocked, 'TASK_LIMIT')
    root.append('task/usage', reservation)
    live.add(reservation.id)
    let usage: TokenUsage | undefined
    let terminal: StreamChunk | undefined
    let failed = true
    try {
      await storeOf(ctx).flush(root)
      options.signal?.throwIfAborted()
      if (state.task !== ledger.stateOf(root).task || interrupted.has(root)) {
        throw new LlmError('The active task changed before dispatch.', 'TASK_LIMIT')
      }
      if (sample) traces.set(session, sample.next)
      for await (const chunk of next()) {
        if (chunk.type === 'usage') usage = chunk.usage
        if (chunk.type === 'finish') {
          failed = chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted'
          terminal = chunk
          break
        }
        yield chunk
      }
    } finally {
      live.delete(reservation.id)
      try {
        root.append('task/usage', { op: 'settle', id: reservation.id, charge: classify(usage, rates), failed })
        await storeOf(ctx).flush(root)
      } catch (error) {
        interrupted.add(root)
        throw new LlmError('Model usage could not be saved. Inspect task history before continuing.', 'TASK_LIMIT', { cause: error })
      }
    }
    if (terminal) yield terminal
  })
  ctx.on('tools/execute', async (exec, next) => {
    if (!exec.agent) return next()
    const session = exec.agent.session
    const root = rootOf(ctx, session)
    const state = ledger.stateOf(root)
    const problem = unavailable(root, session, state)
    if (problem) return paused(problem, 'TASK_UNAVAILABLE')
    const reservation: Reservation = {
      op: 'reserve', id: randomUUID(), kind: 'tool', time: now(root, state), worker: session !== root,
      task: state.task, session: session.id, call: exec.callId,
      retry: false, tokens: 0, usd: 0, rateVersion: null, outputLimit: null, prefix: null, callLimit: null,
    }
    const limits = activeBudget(budget, state)
    const message = denial(state, limits, reservation)
    if (message) {
      const dimension = expired(state, limits, reservation) ? 'durationMs' : 'tools'
      const limit = dimension === 'tools' ? limits.maxTools : limits.maxDurationMs
      const used = dimension === 'tools' ? state.totals.tools : Math.max(0, reservation.time - (state.start ?? reservation.time))
      const refusal = paused(message, 'TASK_LIMIT')
      return { ...refusal, error: { ...refusal.error, info: { name: 'TaskBudgetError', code: 'TASK_LIMIT',
        reason: JSON.stringify({ dimension, used, limit, actions: ['review', 'extend', 'new-task'] }) } } }
    }
    let result: ToolExecutionResult | undefined
    let dispatched = false
    try {
      root.append('task/usage', reservation)
      live.add(reservation.id)
      await storeOf(ctx).flush(root)
      exec.signal.throwIfAborted()
      if (state.task !== ledger.stateOf(root).task || interrupted.has(root)) {
        result = paused('The task changed before dispatch. Review the active task.', 'TASK_UNAVAILABLE')
      } else {
        dispatched = true
        result = await next()
      }
    } catch (error) {
      if (exec.signal.aborted) {
        root.append('task/usage', { op: 'settle', id: reservation.id, charge: null, failed: true })
        await storeOf(ctx).flush(root)
        throw error
      }
      interrupted.add(root)
      ctx.logger.warn('Tool attempt did not complete. Check task history before resuming.')
      const detail = dispatched ? 'Tool outcome unknown. Inspect the workspace before retrying.'
        : 'The reservation could not be saved. The tool did not run.'
      result = paused(detail, 'TASK_UNAVAILABLE')
    } finally {
      live.delete(reservation.id)
    }
    try {
      root.append('task/usage', { op: 'settle', id: reservation.id, charge: null, failed: result.isError })
      await storeOf(ctx).flush(root)
    } catch (_storageFailure) {
      interrupted.add(root)
      ctx.logger.warn('Tool settlement could not be persisted. Task paused.')
      const outcome = result.isError ? 'The tool reported an error.' : 'The tool completed.'
      return paused(outcome + ' Saving the task record failed. Check the workspace before retrying.', 'TASK_SETTLEMENT', result)
    }
    return result
  })
}
