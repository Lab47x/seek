/** Recover the current coding plan and its latest handoffs from completed native tool calls. */
import { z } from 'zod'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { CheckoutId } from '@deepseek-ai/dsh-workspace-changes/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { CodingPhaseEvidence } from './projection-types.ts'

const stage = z.enum(['reproduce', 'edit', 'verify'])
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const count = z.number().int().nonnegative()
const call = z.string().min(1).transform(value => brandString<ToolCallId>(value))
const evidence: z.ZodType<CodingPhaseEvidence> = z.object({
  kind: z.literal('coding-phase'),
  phase: stage,
  objective: z.string().trim().min(1),
  check: z.string().trim().min(1),
  paths: z.array(z.string().min(1)).nonempty(),
  childId: z.string().min(1).transform(value => brandString<SessionId>(value)),
  status: z.enum(['verified', 'returned', 'blocked', 'passed']),
  checkout: z.string().regex(/^[a-f0-9]{64}$/).transform(value => brandString<CheckoutId>(value)),
  instruction: count,
  directory: count,
  policy: oid,
  checkCallId: call.nullable(),
  outcome: z.enum(['missing', 'denied', 'stopped', 'timed-out', 'promoted', 'inconclusive', 'passed', 'failed']),
  duplicate: z.boolean(),
  blockerCode: z.enum(['none', 'worker', 'conflict', 'check', 'scope', 'uncertain', 'limit']),
  mutations: z.array(z.object({ path: z.string(), before: oid.nullable(), after: oid, callId: call })),
  usage: z.object({ calls: count, tools: count, refused: count, input: count, output: count, cached: count, incomplete: z.boolean() }),
  next: z.enum(['reproduce', 'edit', 'verify', 'done']),
  base: oid,
  revision: oid,
  changed: z.array(z.string()),
  answer: z.string(),
  blocker: z.string(),
  exitCode: z.number().int().nullable(),
}).strict()

const stateSchema = z.object({
  inherited: z.number().int().nonnegative().transform(SessionLogOffset),
  pending: z.string().nullable(),
  instruction: count,
  directory: count,
  permissions: count,
  recovery: z.enum(['requested', 'uncertain', 'reconcile']).nullable(),
  active: stage.nullable(),
  entries: z.array(evidence).max(3),
}).strict()

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Owner-requested recovery of a particular checked attempt with the existing task allowance. */
    'subagent-phase-retry': { kind: 'subagent-phase-retry'; form: 'notice'; summary: string; childId: SessionId }
  }
}

/** Current plan, pending call identity and durable scope revisions. */
export type CodingPhaseState = z.infer<typeof stateSchema>

/** One active plan per lead. A replacement drops superseded steps and every dependent step. */
export const codingPhaseProjectionDefinition = {
  key: 'codingPhases',
  stateSchema,
  stateVersion: 2,
  init: (_header, inherited) => ({
    inherited, pending: null, active: null, entries: [], recovery: null, instruction: 0, directory: 0, permissions: 0,
  }),
  apply: (state, event) => {
    if (event.seq < state.inherited) return state
    const inserted = event.type === 'agent/inbox/spliced' ? event.data.inserted : []
    if (event.type === 'workspace-root/change') return { ...state, directory: event.seq + 1, recovery: 'reconcile' }
    if (event.type === 'permission/preset' || event.type === 'sandbox/mode' || event.type === 'approval/policy') {
      return { ...state, permissions: event.seq + 1, recovery: 'reconcile' }
    }
    if (inserted.some(message => message.source.kind === 'user')
      || (event.type === 'user/message' && event.data.source.kind === 'user')) {
      return { ...state, instruction: event.seq + 1, recovery: 'reconcile' }
    }
    if (inserted.some(({ source }) => source.kind === 'subagent-phase-retry' && source.childId === state.entries.at(-1)?.childId)) {
      return { ...state, recovery: 'requested' }
    }
    if (event.type === 'tool/call' && event.data.name === 'coding_phase') {
      try {
        const args: unknown = JSON.parse(event.data.arguments)
        const request = z.object({ phase: stage }).safeParse(args)
        if (request.success) return { ...state, pending: event.data.callId, active: request.data.phase }
      } catch (error: unknown) {
        // Malformed tool JSON has no admissible phase or receipt.
        if (!(error instanceof SyntaxError)) throw error
      }
      return state
    }
    if (state.pending === null) return state
    if (event.type === 'step/end' || event.type === 'turn/end') {
      return { ...state, active: null, pending: null, recovery: 'uncertain' }
    }
    if (event.type !== 'tool/result' || event.data.message.toolCallId !== state.pending) return state
    const parsed = evidence.safeParse(event.data.meta)
    if (event.data.message.isError === true || !parsed.success || parsed.data.phase !== state.active) {
      return { ...state, active: null, pending: null, recovery: 'uncertain' }
    }
    const row = parsed.data
    const prior = state.entries.slice(0, stage.options.indexOf(row.phase))
    const stale = row.instruction !== state.instruction || row.directory !== state.directory
    const recovery = row.blockerCode === 'uncertain' ? 'uncertain' : null
    return { ...state, active: null, pending: null, entries: [...prior, row], recovery: stale ? 'reconcile' : recovery }
  },
  wire: {
    viewSchema: stateSchema.pick({ active: true, entries: true, recovery: true }),
    view: state => ({ active: state.active, entries: state.entries, recovery: state.recovery }),
  },
} satisfies ProjectionDefinition<'codingPhases', z.infer<typeof stateSchema>>
