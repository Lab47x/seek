/**
 * Pure folds for durable provider-reported token usage and context occupancy.
 */

import { z } from 'zod'
import { lastAssistantStreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { ContextPressureProjection, TokenUsageProjection } from './projection.ts'
import { classify } from './task-budget.ts'
import { foldSurfaceProjection } from './surface-projection.ts'

const count = z.number().int().nonnegative()
const projectionSchema = z.object({
  uncachedInputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  unclassifiedTokens: count.positive().optional(),
  attempts: count,
  partial: z.boolean(),
  partialRead: z.boolean(),
  partialWrite: z.boolean(),
  inherited: z.object({ tokens: count, partial: z.boolean() }).strict().optional(),
}).strict() satisfies z.ZodType<TokenUsageProjection>

type Totals = z.infer<typeof projectionSchema>

function accumulate(before: Totals, sample: TokenUsage | undefined, inherited: boolean): Totals {
  const charge = classify(sample)
  if (inherited && before.inherited) {
    return {
      ...before,
      inherited: {
        tokens: before.inherited.tokens + (charge?.total ?? 0),
        partial: before.inherited.partial || !charge?.exact,
      },
    }
  }

  const input = charge?.input ?? 0
  const output = charge?.output ?? 0
  const read = charge?.read ?? 0
  const write = charge?.write ?? 0
  const residual = (charge?.total ?? 0) - input - output - read - write
  const unclassifiedTokens = (before.unclassifiedTokens ?? 0) + residual
  return {
    ...before,
    attempts: before.attempts + 1,
    partial: before.partial || !charge?.exact,
    partialRead: before.partialRead || charge?.read == null,
    partialWrite: before.partialWrite || charge?.write == null,
    uncachedInputTokens: before.uncachedInputTokens + input,
    outputTokens: before.outputTokens + output,
    cacheReadTokens: before.cacheReadTokens + read,
    cacheWriteTokens: before.cacheWriteTokens + write,
    ...unclassifiedTokens > 0 ? { unclassifiedTokens } : {},
  }
}

function sameTotals(a: Totals, b: Totals): boolean {
  return a.attempts === b.attempts && a.partial === b.partial
    && a.partialRead === b.partialRead && a.partialWrite === b.partialWrite
    && a.uncachedInputTokens === b.uncachedInputTokens && a.outputTokens === b.outputTokens
    && a.cacheReadTokens === b.cacheReadTokens && a.cacheWriteTokens === b.cacheWriteTokens
    && a.unclassifiedTokens === b.unclassifiedTokens
    && a.inherited?.tokens === b.inherited?.tokens && a.inherited?.partial === b.inherited?.partial
}

const tokenUsageStateSchema = z.object({
  inheritedCount: count,
  totals: projectionSchema,
  last: z.object({
    turn: count,
    step: count,
    inherited: z.boolean(),
    // Replacing the sample must also restore the previous coverage flags.
    before: projectionSchema,
  }).nullable(),
}).strict()

type TokenUsageState = z.infer<typeof tokenUsageStateSchema>

const pressureSchema: z.ZodType<ContextPressureProjection> = z.object({
  pressureTokens: z.number().int().nonnegative().optional(),
  projectedTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
}).strict().transform(({ pressureTokens, projectedTokens, contextWindow }) => ({
  ...pressureTokens === undefined ? {} : { pressureTokens },
  ...projectedTokens === undefined ? {} : { projectedTokens },
  ...contextWindow === undefined ? {} : { contextWindow },
}))

/** Prompt-side pressure of one request: input plus cache traffic, no output. */
const pressureFrom = (usage: TokenUsage): number =>
  Math.max(usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
    Number.isSafeInteger(usage.totalTokens) ? (usage.totalTokens ?? 0) - usage.outputTokens : 0)

/** The usage one durable Assistant settlement reports for its attempt, if any. */
function usageOf(event: SessionEvent): TokenUsage | undefined {
  if (event.type === 'assistant/message' && event.data.usage !== undefined) return event.data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  return lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
}

/** The context-pressure state schema and source of its inferred type. */
const contextPressureStateSchema = z.object({
  contextWindow: z.number().int().positive().optional(),
  pressureTokens: z.number().int().nonnegative().optional(),
  surfaceTokens: z.number().int().nonnegative(),
  sampledSurfaceTokens: z.number().int().nonnegative().optional(),
  claim: z.object({
    start: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(SessionSeq),
    end: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(SessionSeq),
    tokens: z.number().int().nonnegative(),
  }).optional(),
}).strict()

/** Host fold state for provider pressure and surface adjustments. */
export type ContextPressureState = z.infer<typeof contextPressureStateSchema>

/**
 * Token-meter's session projection unit.
 *
 * Each v2 Assistant settlement contributes the last usage sample embedded in
 * its stream. `llm/retry-started` closes the replacement slot so the retried
 * attempt adds to the total.
 */
export const tokenUsageProjectionDefinition = {
  key: 'tokenUsage',
  stateVersion: 4,
  stateSchema: tokenUsageStateSchema,
  init: (header, inheritedCount) => ({
    inheritedCount: header.origin === 'subagent' ? inheritedCount : 0,
    totals: {
      uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      attempts: 0, partial: false, partialRead: false, partialWrite: false,
      ...header.origin === 'subagent' ? { inherited: { tokens: 0, partial: false } } : {},
    },
    last: null,
  }),
  apply: (state, event) => {
    if (event.type === 'compaction/summary' || event.type === 'compaction/prune' || event.type === 'image/offload') {
      return state.last === null ? state : { ...state, last: null }
    }
    if (event.type === 'llm/retry-started') {
      return state.last?.turn === event.data.turn && state.last.step === event.data.step
        ? { ...state, last: null }
        : state
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') {
      return state
    }
    const { turn, step } = event.data
    const inherited = event.seq < state.inheritedCount
    const last = state.last
    const replacing = last?.turn === turn && last.step === step && last.inherited === inherited
    const sample = usageOf(event)
    if (replacing && sample === undefined) return state
    const before = replacing ? last.before : state.totals
    const totals = accumulate(before, sample, inherited)
    if (replacing && sameTotals(state.totals, totals)) return state
    return { ...state, totals, last: { turn, step, inherited, before } }
  },
  wire: { viewSchema: projectionSchema, view: state => state.totals },
} satisfies ProjectionDefinition<'tokenUsage', TokenUsageState>

/**
 * Token-meter's context-occupancy projection unit.
 *
 * Independent last-wins slots: the newest usage sample supplies the provider
 * numerator, the newest `request/context` record the denominator. Both are
 * whole values, so replay order alone decides the result and no cross-field
 * consistency is claimed — the pair is explicitly not one atomic request
 * observation (see {@link ContextPressureProjection}).
 *
 * `pressureTokens` is prompt-side only, so it holds still while a turn streams
 * and steps forward once the next request reports its usage. Because nothing
 * but a request reports usage, it also cannot see a compaction: the fold
 * therefore carries a running surface total alongside it and publishes
 * `projectedTokens` — the sample plus the surface's signed movement since it
 * was taken — so occupancy answers for the next request rather than the last
 * one. The total rides {@link foldSurfaceProjection}, so the state stays O(1)
 * and a replacement shrinks it by its logged shadow price. A replacement
 * without a claim preserves the previous total. A usage sample is stamped
 * BEFORE the same event joins the surface, so an `assistant/message` anchors
 * against the surface its own request saw.
 */
export const contextPressureProjectionDefinition = {
  key: 'contextPressure',
  stateVersion: 7,
  stateSchema: contextPressureStateSchema,
  init: () => ({ surfaceTokens: 0 }),
  apply: (state, event) => {
    const fold = foldSurfaceProjection(state.claim, event)
    let next = state
    if (event.type === 'request/context') {
      const contextWindow = event.data.contextWindow
      if (contextWindow !== state.contextWindow) {
        if (contextWindow !== undefined) {
          next = { ...next, contextWindow }
        } else {
          const { contextWindow: _removed, ...withoutContextWindow } = next
          next = withoutContextWindow
        }
      }
    }
    const usage = usageOf(event)
    if (usage !== undefined) {
      const pressureTokens = pressureFrom(usage)
      if (pressureTokens !== next.pressureTokens || next.sampledSurfaceTokens !== next.surfaceTokens) {
        next = { ...next, pressureTokens, sampledSurfaceTokens: next.surfaceTokens }
      }
    }
    if (fold.deltaTokens !== 0) {
      next = { ...next, surfaceTokens: next.surfaceTokens + fold.deltaTokens }
    }
    // A defined fold.claim is always freshly built, so presence decides claim
    // bookkeeping: no claim before or after this event leaves `next` as is.
    if (state.claim === undefined && fold.claim === undefined) return next
    const { claim: _expired, ...withoutClaim } = next
    return fold.claim === undefined ? withoutClaim : { ...withoutClaim, claim: fold.claim }
  },
  wire: {
    viewSchema: pressureSchema,
    view: ({ contextWindow, pressureTokens, surfaceTokens, sampledSurfaceTokens }) => ({
      ...contextWindow === undefined ? {} : { contextWindow },
      ...pressureTokens === undefined ? {} : { pressureTokens },
      ...pressureTokens === undefined || sampledSurfaceTokens === undefined
        ? {}
        : { projectedTokens: Math.max(0, pressureTokens + surfaceTokens - sampledSurfaceTokens) },
    }),
    summary: false,
  },
} satisfies ProjectionDefinition<'contextPressure', ContextPressureState>
