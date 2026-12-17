/** Replay the last route and replacement prices for the context meter. @module */
import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { ResolvedConfig } from './types.ts'
import { resolveCompactSpec, resolveTargetPolicy, TargetPressureConfigError } from './config.ts'

const route = { provider: z.string(), model: z.string() }
const count = z.number().int().nonnegative()
const stateSchema = z.object({
  header: z.object({ ...route, output: count.nullable() }).nullable(),
  context: z.object({ ...route, window: count }).nullable(),
  selected: z.object(route).nullable(),
  pending: z.object({ seq: count, tokens: count, id: z.string() }).nullable(),
  reduction: z.object({ original: count, net: z.number().int() }).nullable(),
}).strict()
type State = z.infer<typeof stateSchema>

function sameRoute(a: z.infer<typeof stateSchema>['selected'], b: State['selected']): boolean {
  return a?.provider === b?.provider && a?.model === b?.model
}

function limits(config: ResolvedConfig, { header, context, selected }: State) {
  if (!header || !context || !sameRoute(header, context) || (selected && !sameRoute(header, selected))) return null
  try {
    const spec = resolveCompactSpec(resolveTargetPolicy(config, header), context.window, header.output ?? 0)
    return {
      inputCeiling: spec.inputCeiling,
      output: header.output,
      headroom: context.window - (header.output ?? 0) - spec.inputCeiling,
    }
  } catch (error) {
    if (error instanceof TargetPressureConfigError) return null
    throw error
  }
}

type Capacity = ProjectionDefinition<'contextCapacity', State>

/**
 * Bind current configuration only at read time so a checkpoint cannot retain
 * earlier policy limits across a reload.
 * @param config - validated route policies.
 * @returns an incremental Session projection with a conversation-only view.
 */
export function capacityProjection(config: ResolvedConfig): Capacity & Required<Pick<Capacity, 'wire'>> {
  return {
    key: 'contextCapacity',
    stateVersion: 1,
    stateSchema,
    init: (): State => ({ header: null, context: null, selected: null, pending: null, reduction: null }),
    apply(state, event) {
      const base = state.pending ? { ...state, pending: null } : state
      switch (event.type) {
        case 'model/selection': {
          const { provider, model } = event.data
          return { ...base, selected: { provider, model } }
        }
        case 'request/header': {
          const { provider, model, maxTokens } = event.data.header.config
          return { ...base, header: { provider, model, output: maxTokens ?? null } }
        }
        case 'request/context': {
          const { provider, model, contextWindow } = event.data
          if (!contextWindow) return { ...base, context: null }
          return { ...base, context: { provider, model, window: contextWindow } }
        }
        case 'compaction/summary':
          return { ...base, pending: { seq: event.seq, tokens: event.data.shadowedTokenCount, id: event.data.compactionId } }
        case 'user/message': {
          const pending = state.pending
          if (pending && pending.seq + 1 === event.seq && event.data.source.kind === 'compact-checkpoint'
            && pending.id === event.data.source.compactionId && event.surfaceOp !== 'append') {
            return { ...base, reduction: { original: pending.tokens, net: pending.tokens - estimateMessage(event.data) } }
          }
          return base
        }
        default: return base // Other events cannot change the route or land a checkpoint.
      }
    },
    wire: {
      summary: false,
      viewSchema: z.object({
        limits: z.object({ inputCeiling: count, output: count.nullable(), headroom: count }).nullable(),
        reduction: stateSchema.shape.reduction,
      }).strict(),
      view: state => ({ limits: limits(config, state), reduction: state.reduction }),
    },
  }
}
