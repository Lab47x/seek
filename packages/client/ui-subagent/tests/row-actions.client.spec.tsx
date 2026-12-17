// @vitest-environment jsdom
/** The subagent row control in the Session panel: open the row's subagent in the right Sidebar. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionProjectionSnapshot, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentCatalogEntry } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SubagentRowActions, type SubagentRowActionsProps } from '../src/client/SubagentRowActions.tsx'
import type { CodingPhaseEvidence } from '@deepseek-ai/dsh-subagent/client'
import { PhaseEvidence, type PhaseEvidenceProps } from '../src/client/PhaseEvidence.tsx'
import { subagentActivities } from '../src/client/SubagentCatalog.tsx'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
})

const sid = (id: string) => id as SessionId
const ROOT = sid('root')
const t = makeTranslate(en) as SubagentRowActionsProps['t']

function summary(id: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return { id: sid(id), displayTitle: id, running: false, blank: false, updatedAt: 1, retainedBy: {}, ...over }
}

/** A Session list whose held catalogs list the given entries under each parent; `null` holds a projection without one. */
function listOf(
  catalogs: Readonly<Record<string, readonly SubagentCatalogEntry[] | null>>, summaries: readonly SessionSummary[] = [],
): SessionListState {
  const projectionsBySession: Record<SessionId, SessionProjectionSnapshot> = {}
  for (const [id, entries] of Object.entries(catalogs)) {
    projectionsBySession[sid(id)] = { state: 'ready', error: null, values: entries === null ? {} : { subagentCatalog: [...entries] } }
  }
  return {
    ids: summaries.map(row => row.id),
    byId: Object.fromEntries(summaries.map(row => [row.id, row])),
    phase: 'ready',
    projectionsBySession,
  }
}

const TREE = listOf({
  unrelated: null,
  root: [
    { id: sid('worker'), mode: 'continuable', name: 'worker', label: 'Scan the files', createdAt: 1 },
    { id: sid('titled'), mode: 'one-shot', createdAt: 2 },
    { id: sid('external'), mode: 'external', name: 'ci', createdAt: 3 },
  ],
  worker: [{ id: sid('nested'), mode: 'unknown', createdAt: 4 }],
}, [summary('titled', { title: 'Review the diff' })])

function mount(itemId: string) {
  const store = createSnapshotStore(TREE)
  const openChildAside = vi.fn()
  const dismissOverlay = vi.fn()
  const props = { sessionId: ROOT, itemId, status: 'running', dismissOverlay, useSessions: bindSnapshotSelector(store), openChildAside, t } as
    Pick<SubagentRowActionsProps, 'sessionId' | 'itemId' | 'status' | 'dismissOverlay' | 'useSessions' | 'openChildAside' | 't'>
  const view = render(<SubagentRowActions {...props as SubagentRowActionsProps} />)
  return { view, store, openChildAside, dismissOverlay }
}

describe('SubagentRowActions', () => {
  it('expands a failed handoff to its actual test and retries without opening the worker', async () => {
    const receipt: CodingPhaseEvidence = {
      kind: 'coding-phase', objective: 'Fix addition', phase: 'verify', childId: sid('worker'), base: 'a'.repeat(40),
      revision: 'b'.repeat(40), paths: ['sum.js'], changed: [], check: 'node test.js', exitCode: 2,
      checkout: 'f'.repeat(64) as CodingPhaseEvidence['checkout'], policy: 'e'.repeat(64),
      instruction: 1, directory: 0, checkCallId: null, outcome: 'inconclusive', duplicate: false, mutations: [],
      usage: { calls: 2, tools: 1, refused: 0, input: 20, output: 10, cached: 0, incomplete: false },
      blockerCode: 'worker', answer: 'Test unavailable', blocker: 'Missing runner', status: 'blocked', next: 'verify',
    }
    const codingPhases = { active: null, entries: [receipt] }
    const root = TREE.projectionsBySession[ROOT]!
    const projections = { ...TREE.projectionsBySession, [ROOT]: { ...root, values: { ...root.values, codingPhases } } }
    const openHandler = vi.fn(() => vi.fn())
    const items = subagentActivities(projections, TREE.byId, new Map(), ROOT, { t, openHandler })
    expect(items[0]).toMatchObject({ action: { kind: 'expand' }, status: 'failed', text: 'Verify · Blocked' })
    expect(items[1]?.action?.kind).toBe('goto')
    const retryPhase = vi.fn(async () => true)
    const props = {
      itemId: 'worker', retryPhase, useProjection: () => codingPhases, useSession: () => false, useAccess: () => true, t,
    } as PhaseEvidenceProps
    const view = render(<PhaseEvidence {...props} />)
    expect(screen.getByText('node test.js')).toBeTruthy()
    expect(screen.getByText('Exit 2')).toBeTruthy()
    expect(screen.getByText('Missing runner')).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
    expect(retryPhase).toHaveBeenCalledWith(receipt)
    expect(screen.getByText('Assigned files')).toBeTruthy()
    expect(screen.getByText('Observed changes')).toBeTruthy()
    expect(screen.getByText('Worker report Test unavailable')).toBeTruthy()
    Object.assign(codingPhases, { recovery: 'requested' })
    view.rerender(<PhaseEvidence {...props} />)
    expect(screen.getByText('Retry requested')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })


  it('opens a subagent in the right Sidebar at the Session whose catalog lists it, then closes the overlay', () => {
    const { openChildAside, dismissOverlay } = mount('nested')
    fireEvent.click(screen.getByRole('button', { name: 'Open nested in sidebar' }))
    expect(openChildAside).toHaveBeenCalledWith({ parentSessionId: sid('worker'), childSessionId: sid('nested'), mode: 'unknown' })
    expect(dismissOverlay).toHaveBeenCalledOnce()
    cleanup()
    mount('worker')
    expect(screen.getByRole('button', { name: 'Open Scan the files in sidebar' })).not.toBeNull()
  })

  it('offers nothing for an external task or a Session no held catalog lists', () => {
    expect(mount('external').view.container.childElementCount).toBe(0)
    expect(mount('missing').view.container.childElementCount).toBe(0)
  })

  it('follows the Session list: a renamed row renames its control, and a row no catalog lists drops it', () => {
    const { view, store } = mount('titled')
    const button = screen.getByRole('button', { name: 'Open Review the diff in sidebar' })
    // An unrelated change keeps the same control.
    act(() => { store.set({ ...TREE, byId: { ...TREE.byId, [sid('other')]: summary('other') } }) })
    expect(screen.getByRole('button', { name: 'Open Review the diff in sidebar' })).toBe(button)
    act(() => { store.set({ ...TREE, byId: { ...TREE.byId, [sid('titled')]: summary('titled', { title: 'Ship it' }) } }) })
    expect(screen.getByRole('button', { name: 'Open Ship it in sidebar' })).toBe(button)
    act(() => { store.set(listOf({ root: [] })) })
    expect(view.container.childElementCount).toBe(0)
    act(() => { store.set(listOf({})) })
    expect(view.container.childElementCount).toBe(0)
  })
})
