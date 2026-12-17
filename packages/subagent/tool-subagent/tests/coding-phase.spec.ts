/** The lead dispatches real structured workers through the native registry. Git receipts and command exits are scripted. */
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { CodingPhaseEvidence, SubagentPromptRequestId } from '@deepseek-ai/dsh-subagent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { describe, expect, it, vi } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { TestSessionQuery } from '../../subagent/tests/test-session-query.ts'
import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
import * as tool from '../src/index.ts'
import { ownContext } from './harness.ts'

const reproduce = toolCallResponse('repro', 'coding_phase', {
  phase: 'reproduce', paths: ['sum.js'], objective: 'Fix addition', check: 'node test.js',
})
const edit = toolCallResponse('edit', 'coding_phase', { phase: 'edit' })
const verify = toolCallResponse('verify', 'coding_phase', { phase: 'verify' })
const check = toolCallResponse('test', 'bash', { command: 'node test.js' })
const output = toolCallResponse('report', 'structured_output', { answer: 'Checked', changed: [], blockers: [] })
const changed = toolCallResponse('report', 'structured_output', { answer: 'Edited', changed: ['sum.js'], blockers: [] })
const done = textResponse('done')
const fix = toolCallResponse('write', 'edit', { file_path: 'sum.js' })

function blob(value: string) {
  return createHash('sha1').update(`blob ${value.length}\0${value}`).digest('hex')
}

async function boot(script: StreamChunk[][], exits = [1, 0], persistence?: { root: string; resume?: true },
  settings: { depth?: number; phaseTokens?: number; customModel?: boolean } = {}) {
  const ctx = ownContext(new Context())
  await mountAgentLoopTestDependencies(ctx)
  if (persistence !== undefined) await ctx.plugin(Persistence, { root: persistence.root })
  await ctx.plugin(AgentLoop, {})
  await mountWorkingDirectoryFixture(ctx)
  if (persistence) await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime, { phaseCheckPolicy: 'trusted-local', phaseTokens: settings.phaseTokens ?? 8192 })
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(tool, {
    provider: 'spawn', codingPhases: true, ...settings.depth === undefined ? {} : { maxDepth: settings.depth },
    ...settings.customModel ? { agentOptions: { provider: 'mock', model: 'worker', maxTokens: 1024 } } : {},
  })
  expect(ctx.tools.get('coding_phase')).toBeUndefined()
  const cwd = process.cwd()
  let tree = (persistence?.resume ? 'c' : 'a').repeat(40)
  const host = { checkout: brandString<CodingPhaseEvidence['checkout']>('f'.repeat(64)), file: 'sum.js', content: 'after', uncertain: false }
  ctx.provide('workspaceChanges', {
    summary: () => undefined, diff: async () => undefined,
    guardMutation: () => {},
    checkpoint: async (_id, _signal, prior) => {
      if (host.uncertain && prior !== undefined) return undefined
      const delta = prior !== undefined && tree !== prior ? [{
        path: host.file, before: blob('before'), after: blob(host.content), beforeMode: '100644', afterMode: '100644',
      }] : []
      return { cwd, checkout: host.checkout, base: 'b'.repeat(40), tree, delta, changed: delta.map(row => row.path) }
    },
  })
  const flags: { timedOut?: boolean; stopped?: string; sandbox?: { denied: boolean }; kind?: string } = {}
  const bash = vi.fn(async () => ({
    kind: 'foreground', cwd, exitCode: exits.shift() ?? 2, signal: null, timedOut: false, aborted: false, ...flags,
  }))
  ctx.tools.register(defineTool({
    name: 'bash', isConcurrencySafe: () => true, description: 'Test command', parameters: { command: { type: 'string', required: true } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        kind: { type: 'string' }, cwd: { type: 'string' }, exitCode: { type: 'integer' },
        stopped: { type: 'string' }, sandbox: { type: 'object', additionalProperties: false, properties: { denied: { type: 'boolean' } } },
        signal: { type: 'null' }, timedOut: { type: 'boolean' }, aborted: { type: 'boolean' },
      } },
      render: () => [{ type: 'text', text: 'checked' }],
    },
    execute: bash,
  }))
  const write = vi.fn(async () => {
    tree = 'c'.repeat(40)
    return { path: join(cwd, 'sum.js'), before: 'before', after: 'after' }
  })
  ctx.tools.register(defineTool({
    name: 'edit', description: 'Test edit', parameters: { file_path: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: false, properties: {
      path: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' },
    } }, render: () => [{ type: 'text', text: 'edited' }] },
    execute: write,
  }))
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const id = brandString<SessionId>('lead')
  const agentOptions = { provider: 'mock', model: 'mock' }
  const { agent: parent } = persistence?.resume
    ? await ctx.agents.resume({ resumeSessionId: id, agentOptions })
    : await ctx.agents.create({ sessionId: id, agentOptions })
  const run = async (text?: string) => {
    if (text !== undefined || parent.session.seq === 0 || !persistence?.resume) {
      parent.followup(createUserMessage({ content: [{ type: 'text', text: text ?? 'Fix it' }], source: { kind: 'user' } }))
    } else {
      parent.followup(createUserMessage({
        content: [{ type: 'text', text: 'Continue the same plan' }],
        source: { kind: 'agent-message', senderSessionId: id, form: 'relay' },
      }))
    }
    return results()
  }
  const results = async () => {
    await parent.whenIdle()
    return parent.session.snapshotEvents().flatMap(event => event.type === 'tool/result'
      ? [event.data.meta ?? event.data.message.content] : [])
  }
  return { ctx, run, results, flags, adapter, host, write, bash, parent, change: () => { tree = 'd'.repeat(40) } }
}

describe('checked coding phases', () => {
  it('binds a reproduction, edit and independent check to one plan', async () => {
    const fixture = await boot([reproduce, check, output, edit, fix, changed, verify, check, output, done])
    expect(await fixture.run()).toMatchObject([
      { phase: 'reproduce', status: 'verified', next: 'edit', exitCode: 1 },
      { phase: 'edit', status: 'returned', next: 'verify', changed: ['sum.js'] },
      { phase: 'verify', status: 'passed', next: 'done', exitCode: 0 },
    ])
    expect(fixture.bash).toHaveBeenCalledTimes(2)
    const requests = fixture.adapter.requests.filter(request => request.sessionId !== fixture.parent.id)
    expect(requests.map(request => request.tools?.map(tool => tool.name).sort())).toEqual([
      ['bash', 'structured_output'], ['bash', 'structured_output'], ['edit', 'structured_output'],
      ['edit', 'structured_output'], ['bash', 'structured_output'], ['bash', 'structured_output'],
    ])
    const catalog = fixture.parent.session.snapshotEvents().flatMap(event => event.type === 'subagent/catalog' ? [event.data] : [])
    expect(catalog).toMatchObject([
      { mode: 'one-shot', label: '[Seek · reproduce]' },
      { mode: 'one-shot', label: '[Seek · edit]' },
      { mode: 'one-shot', label: '[Seek · verify]' },
    ])
    expect(fixture.write).toHaveBeenCalledOnce()
  })

  it('blocks a plausible report without a test and prevents writes while reproducing', async () => {
    const fixture = await boot([reproduce, fix, output, done])
    expect(await fixture.run()).toMatchObject([{ status: 'blocked', next: 'reproduce', exitCode: null }])
    expect(fixture.write).not.toHaveBeenCalled()
  })

  it('applies standing approval policy to the exact test and records no success when denied', async () => {
    const fixture = await boot([reproduce, check, output, done])
    fixture.ctx.on('tools/pre-execute', (exec, next) => exec.name === 'bash'
      ? Promise.resolve({ kind: 'deny' as const, reason: 'unapproved test' })
      : next(), { prepend: true })
    expect(await fixture.run()).toMatchObject([{ status: 'blocked', next: 'reproduce', exitCode: null }])
    expect(fixture.bash).not.toHaveBeenCalled()
  })

  it('detects stale evidence before starting dependent work', async () => {
    const fixture = await boot([reproduce, check, output, done, edit, done])
    await fixture.run()
    fixture.change()
    expect(JSON.stringify(await fixture.run())).toContain('worktree changed')
    expect(fixture.write).not.toHaveBeenCalled()
  })

  it('retries only the verification worker after an inconclusive check', async () => {
    const fixture = await boot([reproduce, check, output, edit, fix, changed, verify, check, output, done,
      verify, check, output, done], [1, 2, 0])
    expect((await fixture.run()).at(-1)).toMatchObject({ phase: 'verify', status: 'blocked', next: 'verify' })
    const snapshot = fixture.ctx.sessionProjections.getProjections(fixture.parent.session, ['codingPhases'])
    if ('error' in snapshot) throw snapshot.error
    const childId = snapshot.values.codingPhases!.entries.at(-1)!.childId
    const retry = () => fixture.ctx.subagents.retryPhase({ sessionId: fixture.parent.id, childId }, new AbortController().signal)
    await expect(Promise.all([retry(), retry()])).resolves.toEqual([{ accepted: true }, { accepted: true }])
    expect((await fixture.results()).at(-1)).toMatchObject({ phase: 'verify', status: 'passed' })
    await expect(retry()).resolves.toEqual({ accepted: false })
    expect(fixture.write).toHaveBeenCalledOnce()
  })

  it('resumes from the persisted edit after replacing the entire host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'seek-phase-'))
    try {
      const first = await boot([reproduce, check, output, edit, fix, changed, done], [1], { root })
      expect((await first.run()).at(-1)).toMatchObject({ phase: 'edit', next: 'verify' })
      await first.ctx.fiber.dispose()
      const second = await boot([verify, check, output, done], [0], { root, resume: true })
      expect((await second.run()).at(-1)).toMatchObject({ phase: 'verify', status: 'passed' })
      expect(second.write).not.toHaveBeenCalled()
      await second.ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a fabricated edit and holds verification', async () => {
    const fixture = await boot([reproduce, check, output, edit,
      toolCallResponse('outside', 'edit', { file_path: 'unowned.js' }), changed, done])
    expect((await fixture.run()).at(-1)).toMatchObject({ phase: 'edit', status: 'blocked', next: 'edit', changed: [] })
    expect(fixture.write).not.toHaveBeenCalled()
  })

  it('reopens the edit when the check still fails', async () => {
    const fixture = await boot([reproduce, check, output, edit, fix, changed, verify, check, output, done], [1, 1])
    expect((await fixture.run()).at(-1)).toMatchObject({ phase: 'verify', status: 'blocked', next: 'edit' })
  })
  it('rejects user input, agent messages and model selection on either side of restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'seek-view-only-'))
    try {
      const first = await boot([reproduce, check, output, edit, fix, changed, done], [1], { root })
      await first.run()
      const entry = first.parent.session.snapshotEvents().findLast(event => event.type === 'subagent/catalog')
      if (entry?.type !== 'subagent/catalog') throw new Error('missing child')
      const target = entry.data.childId
      const signal = new AbortController().signal
      const assertClosed = async ({ ctx, parent, adapter }: typeof first) => {
        const calls = adapter.requests.length
        const content = [{ type: 'text' as const, text: 'Change an unrelated file' }]
        await expect(ctx.subagents.prompt({
          childSessionId: target, requestId: brandString<SubagentPromptRequestId>('continue'), delivery: 'queue', content,
        }, signal)).rejects.toMatchObject({ code: 'subagent/not-resumable' })
        await expect(ctx.subagents.sendMessage(parent, target, content, { signal })).rejects.toMatchObject({ code: 'NOT_RESUMABLE' })
        await expect(ctx.subagents.selectModel(target, { provider: 'mock', model: 'mock' }, { kind: 'user' }, signal))
          .rejects.toMatchObject({ code: 'NOT_RESUMABLE' })
        expect(adapter.requests).toHaveLength(calls)
      }
      await assertClosed(first)
      expect(first.write).toHaveBeenCalledOnce()
      await first.ctx.fiber.dispose()
      const second = await boot([], [], { root, resume: true })
      await assertClosed(second)
      expect(second.write).not.toHaveBeenCalled()
      await second.ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([1, 0])('admits only one Verify check and preserves exit %i when another call follows', async (exit) => {
    const fixture = await boot([reproduce, check, output, edit, fix, changed, verify, check, check, output, done], [1, exit, 1 - exit])
    expect((await fixture.run()).at(-1)).toMatchObject({
      phase: 'verify', status: 'blocked', next: 'verify', checkCallId: 'test', duplicate: true, exitCode: exit,
    })
    expect(fixture.bash).toHaveBeenCalledTimes(2)
  })

  it('rejects concurrent duplicate calls while allowing the pipeline to recheck the same token', async () => {
    const next = toolCallResponse('later', 'bash', { command: 'node test.js' })
    const concurrent = [...check.slice(0, -2), ...next.map(chunk => 'index' in chunk ? { ...chunk, index: 1 } : chunk)]
    const fixture = await boot([reproduce, concurrent, output, done])
    expect((await fixture.run()).at(-1)).toMatchObject({ status: 'blocked', duplicate: true })
    expect(fixture.bash).toHaveBeenCalledOnce()
  })

  it.each([
    ['denied', { sandbox: { denied: true } }], ['timed-out', { timedOut: true }],
    ['stopped', { stopped: 'user' }], ['promoted', { kind: 'promoted' }],
  ] as const)('keeps %s checks from proving a reproduction', async (outcome, flags) => {
    const fixture = await boot([reproduce, check, output, done])
    Object.assign(fixture.flags, flags)
    expect((await fixture.run()).at(-1)).toMatchObject({ status: 'blocked', next: 'reproduce', outcome })
  })

  it.each(['checkout', 'move', 'correction'] as const)('requires a new brief after a %s', async (reason) => {
    const fixture = await boot([reproduce, check, output, done, edit, done])
    await fixture.run()
    const { parent } = fixture
    if (reason === 'checkout') fixture.host.checkout = brandString<CodingPhaseEvidence['checkout']>('a'.repeat(64))
    if (reason === 'move') {
      parent.session.append('workspace-root/change', { cwd: '/another' })
      parent.session.append('workspace-root/change', { cwd: process.cwd() })
    }
    const source = reason === 'correction' ? { kind: 'user' as const }
      : { kind: 'agent-message' as const, senderSessionId: parent.id, form: 'relay' as const }
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Leave sum.js unchanged' }], source }))
    expect(JSON.stringify((await fixture.results()).at(-1))).toMatch(/worktree changed|Reconcile the brief/)
    expect(fixture.write).not.toHaveBeenCalled()
    expect(fixture.adapter.requests).toHaveLength(6)
  })

  it('denies the sensitive action when permissions narrow after worker startup', async () => {
    const fixture = await boot([reproduce, check, output, edit, fix, done])
    fixture.ctx.on('tools/pre-execute', (exec, next) => {
      if (exec.name === 'edit') fixture.parent.session.append('sandbox/mode', { mode: 'read-only', source: 'delegation' })
      return next()
    })
    expect((await fixture.run()).at(-1)).toMatchObject({ status: 'blocked', blockerCode: 'scope' })
    expect(fixture.write).not.toHaveBeenCalled()
  })

  it.each(['no edit', 'same file', 'other file'] as const)('holds unexplained edits with %s', async (kind) => {
    const fixture = await boot([reproduce, check, output, edit, ...kind === 'no edit' ? [] : [fix], changed, done])
    fixture.ctx.on('tools/pre-execute', (exec, next) => {
      if (exec.name === 'structured_output' && !fixture.write.mock.calls.length && kind === 'no edit'
        && JSON.stringify(exec.arguments).includes('sum.js')) fixture.change()
      return next()
    })
    if (kind === 'same file') fixture.host.content = 'another writer'
    if (kind === 'other file') fixture.host.file = 'other.js'
    expect((await fixture.run()).at(-1)).toMatchObject({ status: 'blocked', blockerCode: 'conflict', next: 'reproduce' })
  })

  it('records a lost post-work checkpoint as uncertain and refuses Retry', async () => {
    const fixture = await boot([reproduce, check, output, done])
    fixture.host.uncertain = true
    expect((await fixture.run()).at(-1)).toMatchObject({ blockerCode: 'uncertain', status: 'blocked' })
    const state = fixture.ctx.sessionProjections.getProjections(fixture.parent.session, ['codingPhases'])
    if ('error' in state) throw state.error
    expect(state.values.codingPhases?.recovery).toBe('uncertain')
    const childId = state.values.codingPhases!.entries[0]!.childId
    await expect(fixture.ctx.subagents.retryPhase({ sessionId: fixture.parent.id, childId }, new AbortController().signal))
      .resolves.toEqual({ accepted: false })
  })

  it('limits Unicode reports, omits previous answers from handoffs and preserves usage by attempt', async () => {
    const huge = toolCallResponse('report', 'structured_output', { answer: '秘密'.repeat(50_000), changed: [], blockers: [] })
    const fixture = await boot([reproduce, check, huge, done])
    expect((await fixture.run()).at(-1)).toMatchObject({
      status: 'blocked', answer: '', blockerCode: 'limit', usage: { calls: 2, input: 20, output: 10 },
    })
    const answer = toolCallResponse('report', 'structured_output', { answer: 'private marker', changed: [], blockers: [] })
    const next = await boot([reproduce, check, answer, edit, fix, changed, done])
    await next.run()
    expect(JSON.stringify(next.adapter.requests[4])).not.toContain('private marker')
  })

  it('enforces instance depth, configured route and output token cap', async () => {
    const disabled = await boot([reproduce, done], [], undefined, { depth: 0 })
    expect(JSON.stringify(await disabled.run())).toContain('exceeds maxDepth')
    expect(disabled.adapter.requests).toHaveLength(2)
    const fixture = await boot([reproduce, check, output, done], [1], undefined, { customModel: true })
    expect(await fixture.run()).toMatchObject([{ status: 'verified' }])
    expect(fixture.adapter.requests[1]).toMatchObject({ model: 'worker', maxTokens: 1024 })
  })

})
