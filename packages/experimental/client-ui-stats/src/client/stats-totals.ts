/** Whole-session totals from the host projections that survive client paging. */

import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/types'
import type { TokenUsageProjection } from '@deepseek-ai/dsh-token-meter/client'
import type { StatsTotals } from './stats-aggregate.ts'

/**
 * Map the whole-session stats and token-usage projections onto the totals row.
 * @param stats - whole-log turn/step and wall-time projection.
 * @param usage - whole-log prompt and output token projection.
 * @returns totals over the complete session, or null while either projection is absent.
 */
export function totalsFromProjections(
  stats: SessionStatsProjection | undefined,
  usage: TokenUsageProjection | undefined,
): StatsTotals | null {
  if (stats === undefined || usage === undefined) return null
  const measured = stats.steps > 0 && !usage.partial && usage.attempts !== 0
  const context = usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + (usage.unclassifiedTokens ?? 0)
  const read = measured && !usage.partialRead ? usage.cacheReadTokens : null
  const active = stats.steps === 0 ? null : stats.llmMs + stats.toolMs
  return {
    turnCount: stats.turns,
    stepCount: stats.steps,
    context: measured ? context : null,
    output: measured ? usage.outputTokens : null,
    cacheHit: read !== null && context > 0 && !usage.unclassifiedTokens ? Math.min(1, read / context) : null,
    cacheRead: read,
    cacheWrite: measured && !usage.partialWrite ? usage.cacheWriteTokens : null,
    cacheContext: read === null ? null : context,
    ttft: stats.ttftSteps === 0 ? null : stats.ttftMs,
    ttftPending: 0,
    model: stats.steps === 0 ? null : stats.llmMs,
    modelPending: 0,
    tps: stats.steps > 0 && stats.decodeMs > 0 ? stats.decodeTokens / (stats.decodeMs / 1_000) : null,
    tool: stats.steps === 0 ? null : stats.toolMs,
    toolPending: 0,
    toolWall: stats.steps === 0 ? null : stats.toolMs,
    // Whole-session wall is not projected yet; model + tool is the documented substitute.
    wall: active,
  }
}
