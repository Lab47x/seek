/** Running local descendants of an idle lead, excluding ordinary forks and unrelated trees. */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Find a live descendant without opening worker conversations.
 * @param root - the lead Session identity.
 * @param rows - durable lineage and initial running facts.
 * @param statuses - latest Host status events.
 * @returns the worker identity for Escape gesture matching, or undefined for an idle tree.
 */
export function activeWorker(
  root: SessionId,
  rows: SessionListState['byId'],
  statuses: SessionStatusSnapshot,
): SessionId | undefined {
  for (const worker of Object.values(rows)) {
    if (worker.origin !== 'subagent' || !(statuses.get(worker.id)?.running ?? worker.running)) continue
    const seen = new Set<SessionId>()
    let row = worker
    while (row.origin === 'subagent' && row.parentId !== undefined && !seen.has(row.id)) {
      if (row.parentId === root) return worker.id
      seen.add(row.id)
      const parent = rows[row.parentId]
      if (parent === undefined) break
      row = parent
    }
  }
  return undefined
}
