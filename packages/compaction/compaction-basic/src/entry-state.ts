/** Host-side compaction ownership across appends, restore and fork. @module */
import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

/** An inherited marker ceases to own a session when its seed closes. */
export interface CompactionEntryState {
  readonly openTurn: number | null
  readonly active: boolean
}

/** Incremental lock and enclosing turn for pressure checks and manual compaction. */
export const entryStateProjectionDefinition = {
  key: 'compactionEntry',
  stateVersion: 1,
  stateSchema: z.object({ openTurn: z.number().int().nonnegative().nullable(), active: z.boolean() }).strict(),
  init: (): CompactionEntryState => ({ openTurn: null, active: false }),
  apply: (state, event) => {
    switch (event.type) {
      case 'turn/start': return { ...state, openTurn: event.data.turn }
      case 'turn/end': return { ...state, openTurn: null }
      case 'compaction/start': return { ...state, active: true }
      case 'compaction/end':
      case 'session/end-seed': return { ...state, active: false }
      default: return state // Other session events do not affect ownership.
    }
  },
} satisfies ProjectionDefinition<'compactionEntry', CompactionEntryState>
