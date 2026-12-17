/** Durable task totals. Only host-generated, bounded metadata crosses the wire. */
import { z } from 'zod'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import type {} from '@deepseek-ai/dsh-user-approval'

const count = z.number().int().nonnegative()
const amount = z.number().nonnegative()
const segment = z.enum(['cold', 'route', 'tools', 'system', 'history', 'append', 'same'])
const prefix = z.object({
  change: segment, toolsBytes: count, systemBytes: count, historyBytes: count, matchedBytes: count,
})
/** Projected byte counts and first change category, excluding message text. */
export type Prefix = z.infer<typeof prefix>

const charge = z.object({
  input: count, output: count, read: count.nullable(), write: count.nullable(),
  total: count, exact: z.boolean(), usd: amount.nullable(),
})
/** Provider-reported attempt counts and any known price. */
export type Charge = z.infer<typeof charge>

const reservation = z.object({
  op: z.literal('reserve'), id: z.uuid(), time: count,
  task: z.string().transform(MessageId).nullable().optional(),
  session: z.string().transform(SessionId).optional(),
  call: z.string().transform(ToolCallId).optional(),
  kind: z.enum(['tool', 'model', 'summary']), worker: z.boolean(), retry: z.boolean(),
  tokens: count, usd: amount, rateVersion: z.string().nullable(),
  outputLimit: count.nullable(), prefix: prefix.nullable(), callLimit: count.nullable(),
})
const limits = z.object({
  maxCalls: count.positive().optional(), maxTools: count.positive().optional(), maxTokens: count.positive().optional(),
  maxCostUsd: amount.optional(), maxDurationMs: count.positive().optional(),
}).strict()
const extension = z.object({ base: limits, approved: limits })
const record = z.discriminatedUnion('op', [
  reservation,
  z.object({ op: z.literal('settle'), id: z.uuid(), charge: charge.nullable(), failed: z.boolean() }),
  z.object({
    op: z.literal('resume'), id: z.uuid(), task: z.string().transform(MessageId),
    attempts: z.array(z.uuid()), extension: extension.nullable(),
  }),
])
/** Durable pre-dispatch hold on a shared root allowance. */
export type Reservation = z.infer<typeof reservation>
/** One reservation, its settlement, or a user decision to resume a task. */
export type TaskUsageEvent = z.infer<typeof record>
declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Root task reservation, final charge or approved recovery. */
    'task/usage': TaskUsageEvent
  }
}

const totalsSchema = z.object({
  calls: count, callLimit: count.nullable(), tools: count, failed: count, unsettled: count, unknown: count,
  input: count, output: count, read: count, write: count, total: count, unclassified: count,
  partialRead: z.boolean(), partialWrite: z.boolean(),
  summaries: count, workers: count, retries: count, afterCut: count,
  afterCutCalls: count, invalid: z.boolean(), workerView: z.boolean(), mixedRates: z.boolean(), previousUnsettled: count,
  usd: amount, unpriced: count, rateVersion: z.string().nullable(),
  outputLimit: count.nullable(), lastReduction: count.nullable(), prefix: prefix.nullable(),
})
/** Latest independent task with overlapping attribution, never summed twice. */
export type TaskUsageProjection = z.infer<typeof totalsSchema>
const stateSchema = z.object({
  inherited: count, queuedUsers: z.array(z.string().transform(MessageId).nullable()),
  task: z.string().transform(MessageId).nullable(), retry: z.boolean(), start: count.nullable(),
  totals: totalsSchema, afterCutRemaining: count, heldTokens: count, heldUsd: amount,
  pending: z.record(z.uuid(), reservation), priorPending: z.record(z.uuid(), reservation),
  reviewed: z.array(z.uuid()), extension: extension.nullable(),
  review: z.object({ id: z.uuid(), allowed: z.boolean() }).nullable(),
})
/** Replay state for the latest task and any outstanding reservations. */
export type TaskState = z.infer<typeof stateSchema>

function empty(inherited: number, workerView: boolean): TaskState {
  return {
    inherited, queuedUsers: [], task: null, retry: false, start: null, afterCutRemaining: 0,
    heldTokens: 0, heldUsd: 0, pending: {}, priorPending: {},
    reviewed: [], extension: null, review: null,
    totals: {
      afterCutCalls: 0, invalid: false, workerView, mixedRates: false, previousUnsettled: 0,
      calls: 0, callLimit: null, tools: 0, failed: 0, unsettled: 0, unknown: 0,
      input: 0, output: 0, read: 0, write: 0, total: 0, unclassified: 0,
      partialRead: false, partialWrite: false, summaries: 0, workers: 0, retries: 0, afterCut: 0,
      usd: 0, unpriced: 0, rateVersion: null, outputLimit: null, lastReduction: null, prefix: null,
    },
  }
}

function reserve(state: TaskState, item: Reservation): TaskState {
  if (state.pending[item.id] || state.priorPending[item.id] || (item.task !== undefined && item.task !== state.task)) return invalid(state)
  const totals = { ...state.totals, unsettled: state.totals.unsettled + 1 }
  if (item.kind === 'tool') totals.tools++
  else {
    totals.calls++
    totals.callLimit = item.callLimit
    if (item.rateVersion) {
      if (totals.rateVersion !== null && totals.rateVersion !== item.rateVersion) totals.mixedRates = true
      totals.rateVersion = item.rateVersion
    }
    if (!item.worker && item.kind === 'model') {
      totals.prefix = item.prefix
      totals.outputLimit = item.outputLimit
    }
  }
  return {
    ...state, totals, start: state.start ?? item.time, pending: { ...state.pending, [item.id]: item },
    heldTokens: state.heldTokens + item.tokens, heldUsd: state.heldUsd + item.usd,
  }
}

function settle(state: TaskState, item: Extract<z.infer<typeof record>, { op: 'settle' }>): TaskState {
  const entry = state.pending[item.id]
  const reviewed = state.reviewed.filter(id => id !== item.id)
  if (!entry) {
    const prior = state.priorPending[item.id]
    if (!prior) return state
    const { [item.id]: _settled, ...priorPending } = state.priorPending
    const resolved = prior.kind === 'tool' || item.charge?.exact
    return { ...state, priorPending, reviewed,
      totals: { ...state.totals, previousUnsettled: state.totals.previousUnsettled - (resolved ? 1 : 0) } }
  }
  const { [item.id]: _resolved, ...pending } = state.pending
  const totals = { ...state.totals, unsettled: state.totals.unsettled - 1 }
  if (item.failed) totals.failed++
  const usage = item.charge
  let afterCutRemaining = state.afterCutRemaining
  if (entry.kind === 'tool' && usage !== null) return invalid(state)
  if (entry.kind !== 'tool') {
    if (usage?.usd == null) totals.unpriced++
    else totals.usd += usage.usd
    if (!usage?.exact) totals.unknown++
    if (usage?.read == null) totals.partialRead = true
    if (usage?.write == null) totals.partialWrite = true
    if (usage) {
      totals.input += usage.input
      totals.output += usage.output
      totals.read += usage.read ?? 0
      totals.write += usage.write ?? 0
      totals.total += usage.total
      totals.unclassified += usage.total - usage.input - usage.output - (usage.read ?? 0) - (usage.write ?? 0)
      if (entry.kind === 'summary') totals.summaries += usage.total
      if (entry.worker) totals.workers += usage.total
      if (entry.retry) totals.retries += usage.total
    }
    if (!entry.worker && entry.kind === 'model' && afterCutRemaining > 0) {
      totals.afterCutCalls++
      afterCutRemaining--
      totals.afterCut += usage?.total ?? 0
    }
  }
  // Withhold an unresolved quote. A partial lower bound already appears in totals.
  return {
    ...state, totals, pending, reviewed, afterCutRemaining,
    heldTokens: Math.max(0, state.heldTokens - (usage?.exact ? entry.tokens : Math.min(usage?.total ?? 0, entry.tokens))),
    heldUsd: usage?.usd == null ? state.heldUsd : Math.max(0, state.heldUsd - entry.usd),
  }
}

function invalid(state: TaskState): TaskState {
  return { ...state, totals: { ...state.totals, invalid: true } }
}

/** Restore task totals, reservations and partial coverage without recharging a fork prefix. */
export const taskProjection = {
  key: 'taskUsage', stateVersion: 4, stateSchema,
  init: (header, inherited) => empty(inherited, header.origin === 'subagent'),
  apply: (state, event) => {
    if (state.totals.invalid) return state
    if (event.seq < state.inherited) return state
    if (event.type === 'turn/start' || event.type === 'step/start') return { ...state, retry: false, review: null }
    if (event.type === 'turn/end' && state.review) return { ...state, review: null }
    if (event.type === 'approval/asked' && event.data.toolName === 'task_budget') {
      return { ...state, review: { id: event.data.id, allowed: false } }
    }
    if (event.type === 'approval/decided' && event.data.id === state.review?.id) {
      return { ...state, review: event.data.outcome === 'allowed-once' ? { id: event.data.id, allowed: true } : null }
    }
    if (event.type === 'assistant/attempt' || event.type === 'llm/retry-started') return { ...state, retry: true }
    if (event.type === 'agent/inbox/spliced' && event.data.target === 'next-turn') {
      // The inbox claim precedes pre-step compaction. Starting at user/message
      // would drop the first summary's charge and use the previous task's limit.
      // Returning a claim before step/start preserves its durable message ID.
      const { start, removedCount, inserted, outcome } = event.data
      const queuedUsers = state.queuedUsers.slice()
      const claimed = queuedUsers.splice(start, removedCount ?? 0, ...inserted.map(message =>
        message.source.kind === 'user' ? message.id : null))
      const task = claimed.find(id => id !== null)
      if (outcome === 'canceled' || task === undefined || task === state.task) return { ...state, queuedUsers }
      // Outstanding attempts remain in the journal. A late settlement from a
      // previous task cannot debit the new task or release its reservations.
      const next = empty(state.inherited, state.totals.workerView)
      next.task = task
      next.priorPending = { ...state.priorPending, ...state.pending }
      next.reviewed = state.reviewed
      next.totals.previousUnsettled = state.totals.previousUnsettled + state.totals.unknown + state.totals.unsettled
      next.queuedUsers = queuedUsers
      // The rebuild window belongs to a Session cut, even when a human
      // starts a new task immediately after a manual compaction.
      next.afterCutRemaining = state.afterCutRemaining
      next.totals.afterCutCalls = state.totals.afterCutCalls
      next.totals.afterCut = state.totals.afterCut
      next.totals.lastReduction = state.totals.lastReduction
      return next
    }
    if (event.type === 'compaction/summary' || event.type === 'compaction/prune') {
      const totals = { ...state.totals, afterCut: 0, afterCutCalls: 0, lastReduction: event.data.shadowedTokenCount }
      return { ...state, afterCutRemaining: 5, totals }
    }
    if (event.type !== 'task/usage') return state
    const parsed = record.safeParse(event.data)
    if (!parsed.success) return invalid(state)
    if (parsed.data.op === 'resume') {
      const { id, task, attempts, extension } = parsed.data
      if (!state.review?.allowed || id !== state.review.id || task !== state.task
        || attempts.some(key => !state.pending[key] && !state.priorPending[key])) return invalid(state)
      // Acknowledgement allows work to resume. Only settlement can release a quote.
      return { ...state, review: null, reviewed: [...new Set([...state.reviewed, ...attempts])], extension }
    }
    if (parsed.data.op === 'settle' && parsed.data.charge) {
      const c = parsed.data.charge
      const known = c.input + c.output + (c.read ?? 0) + (c.write ?? 0)
      if (known > c.total || (!c.exact && c.usd !== null)) return invalid(state)
    }
    return parsed.data.op === 'reserve' ? reserve(state, parsed.data) : settle(state, parsed.data)
  },
  wire: { viewSchema: totalsSchema, view: state => state.totals, summary: false },
} satisfies ProjectionDefinition<'taskUsage', TaskState>
