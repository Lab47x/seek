import { randomUUID } from 'node:crypto'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, ToolCallId, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import { SessionId, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import {
  type CheckpointRows, checkpointRowsOf, createLiveSession, type DecodedSessionLog,
  MemorySessionDataService, prepareStoredSession, restoreCheckpoint,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import TokenMeter from '../src/index.ts'
import { classify, type TaskBudget } from '../src/task-budget.ts'

const rates = { version: 'test-1', provider: 'fixture', model: 'test', input: 2, output: 5, read: 1, write: 3 }
const sample = { inputTokens: 10, outputTokens: 4, cacheReadTokens: 8, cacheWriteTokens: 2 }

class Fixture extends LlmAdapter {
  calls = 0
  usage: TokenUsage | undefined = sample
  fail = false
  override async resolveModel(provider: string, id: string) {
    return { provider, id, name: id, context: { contextWindow: 1024 } }
  }
  async * stream(): AsyncIterable<StreamChunk> {
    this.calls++
    if (this.usage) {
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } }
      yield { type: 'usage', usage: this.usage }
    }
    if (this.fail) throw new Error('failure after billing')
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

interface SavedTask {
  log: DecodedSessionLog
  checkpoint: CheckpointRows
}

function reopen(ctx: Context, { log, checkpoint }: SavedTask) {
  const provider = ctx.sessionData
  if (!(provider instanceof MemorySessionDataService)) throw new Error('expected memory session data')
  const data = provider.replayDecodedLog(log, { checkpoint })
  const session = prepareStoredSession(ctx, data, { mode: 'restore' })
  ctx.effect(() => ctx.sessions.enter(session))
  ctx.effect(() => () => data.close())
  ctx.sessions.announce(session)
  return session
}

async function setup(taskBudget: TaskBudget, saved?: SavedTask) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter, { taskBudget })
  await ctx.plugin(LlmRuntime)
  const fixture = new Fixture()
  ctx.llm.registerAdapter(['fixture', 'other'], fixture)
  const root = saved ? reopen(ctx, saved) : await createLiveSession(ctx, { id: SessionId('lead') })
  const worker = await createLiveSession(ctx, {
    id: SessionId('worker'), meta: { parentSession: root.id, origin: 'subagent', delegationDepth: 1 },
  })
  const call = async (session: Session = root, args: Partial<GenerateOptions> = {}) => {
    const options = { provider: 'fixture', model: 'test', sessionId: session.id, messages: [], ...args }
    for await (const chunk of ctx.llm.stream(options)) {
      if (chunk.type === 'finish') return chunk.reason
    }
    throw new Error('no terminal chunk')
  }
  const usage = () => ctx.sessionProjections.getProjections(root).values.taskUsage!
  return { ctx, root, worker, fixture, call, usage }
}

function claim(root: Session, prompt = createUserMessage({ source: { kind: 'user' }, content: [] })) {
  root.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [prompt] })
  root.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  return prompt
}

describe('task admission and settlement', () => {
  it('measures only the first five lead calls after the latest cut, across user claims', async () => {
    const { root, call, usage } = await setup({})
    const cut = () => root.append('compaction/summary', {
      compactionId: brandString<CompactionId>(randomUUID()), summary: [{ type: 'text', text: 'summary' }],
      shadowedRange: { start: SessionSeq(0), end: SessionSeq(0) }, shadowedSeqs: [SessionSeq(0)],
      shadowedTokenCount: 100, provider: 'fixture', model: 'test',
    })
    claim(root)
    for (let window = 0; window < 2; window++) {
      cut()
      await call(root, { purpose: 'compaction' })
      expect(usage()).toMatchObject({ afterCutCalls: 0, afterCut: 0 })
      claim(root)
      for (let i = 0; i < 6; i++) await call()
      expect(usage()).toMatchObject({ calls: 6, afterCutCalls: 5, afterCut: 120, total: 144 })
    }
  })

  it('keeps failed summary spend on a returned inbox claim', async () => {
    const { root, call, usage, fixture } = await setup({ maxCalls: 2 })
    const prompt = claim(root)
    fixture.fail = true
    await call(root, { purpose: 'compaction' })
    fixture.fail = false
    claim(root, prompt)
    await call()
    expect(usage()).toMatchObject({ calls: 2, summaries: 24, total: 48, failed: 1 })
    expect((await call()).kind).toBe('error')
  })

  it('rejects unresolved replay, then isolates a new claim from a late settlement', async () => {
    const { root, call, usage } = await setup({ maxCalls: 2 })
    claim(root)
    await call()
    const id = randomUUID()
    root.append('task/usage', { op: 'reserve', id, time: 1, kind: 'model', worker: true, retry: false,
      tokens: 0, usd: 0, rateVersion: null, outputLimit: null, prefix: null, callLimit: 2 })
    expect((await call()).kind).toBe('error')
    claim(root)
    expect((await call()).kind).toBe('error')
    root.append('task/usage', { op: 'settle', id, failed: false, charge: classify(sample) })
    expect((await call()).kind).toBe('stop')
    expect(usage()).toMatchObject({ calls: 1, total: 24, unsettled: 0 })
  })

  it('exposes a single terminal failure when provider settlement cannot be saved', async () => {
    const { ctx, fixture, root, call } = await setup({ maxCalls: 2 })
    let flushes = 0
    ctx.on('session/flush', () => {
      if (++flushes === 2) throw new Error('settlement unavailable')
    })
    const terminal = []
    for await (const chunk of ctx.llm.stream({ provider: 'fixture', model: 'test', sessionId: root.id, messages: [] })) {
      if (chunk.type === 'finish') terminal.push(chunk.reason)
    }
    expect(terminal).toMatchObject([{ kind: 'error', failure: { code: 'TASK_LIMIT' } }])
    expect(await call()).toMatchObject({ kind: 'error', failure: { code: 'TASK_LIMIT' } })
    expect(fixture.calls).toBe(1)
  })

  it.each(['journal', 'checkpoint'])('keeps interrupted charges separate from a new task after %s restore', async (mode) => {
    const budget = { maxCalls: 1, maxTokens: 1024 }
    const { ctx, root, call, fixture } = await setup(budget)
    const original = claim(root)
    let saved: SavedTask | undefined
    ctx.on('session/flush', () => {
      if (saved) throw new Error('settlement unavailable')
      saved = {
        log: {
          header: root.header, events: root.snapshotEvents(), inheritedEventCount: root.inheritedEventCount,
          eventState: 'shared-frozen',
        },
        checkpoint: checkpointRowsOf(ctx, root),
      }
    })
    expect(await call()).toMatchObject({ kind: 'error', failure: { code: 'TASK_LIMIT' } })
    expect(await call()).toMatchObject({ kind: 'error', failure: { code: 'TASK_LIMIT' } })
    expect(fixture.calls).toBe(1)
    if (!saved) throw new Error('missing durable reservation')
    expect(saved.checkpoint.taskUsage?.val).toMatchObject({ task: original.id, heldTokens: 1024 })
    const restored = await setup(budget, mode === 'checkpoint' ? saved : { ...saved, checkpoint: {} })
    expect(restored.usage()).toMatchObject({ calls: 1, unsettled: 1, total: 0 })
    claim(restored.root, original)
    expect(await restored.call()).toMatchObject({ kind: 'error', failure: { code: 'TASK_LIMIT' } })
    expect(restored.fixture.calls).toBe(0)
    const independent = claim(restored.root)
    expect(restored.usage()).toMatchObject({ calls: 0, unsettled: 0, previousUnsettled: 1 })
    expect((await restored.call()).kind).toBe('error')
    const settlement = root.snapshotEvents().find(event => event.type === 'task/usage' && event.data.op === 'settle')
    if (settlement?.type !== 'task/usage') throw new Error('missing late settlement')
    restored.root.append('task/usage', settlement.data)
    restored.root.append('task/usage', settlement.data)
    claim(restored.root, independent)
    expect((await restored.call()).kind).toBe('stop')
    expect((await restored.call()).kind).toBe('error')
    expect(restored.fixture.calls).toBe(1)
    expect(restored.usage()).toMatchObject({ calls: 1, total: 24, unsettled: 0, previousUnsettled: 0 })
  })

  it('refuses further spending after a damaged required record, including new claims', async () => {
    const { root, call, usage, fixture } = await setup({})
    root.append('task/usage', { op: 'settle', id: 'malformed', failed: false, charge: null })
    claim(root)
    expect((await call()).kind).toBe('error')
    expect(usage().invalid).toBe(true)
    expect(fixture.calls).toBe(0)
  })

  it('holds incomplete costs even when all reported counters are zero', async () => {
    const { fixture, call, usage } = await setup({ maxTokens: 1024, rates: [rates] })
    fixture.usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, partial: true }
    await call()
    expect(usage()).toMatchObject({ unknown: 1, unpriced: 1 })
    expect((await call()).kind).toBe('error')
    expect(classify({ ...sample, cacheWriteTokens: 0 }, rates)?.usd).toBeCloseTo(48 / 1_000_000, 9)
  })

  it('distinguishes changed tool result flags and IDs from appended system messages', async () => {
    const { root, call, usage } = await setup({})
    const result = (id: string, isError = false) => createToolResultMessage({
      callId: ToolCallId(id), content: [{ type: 'text', text: 'file' }], isError,
    })
    await call(root, { messages: [result('one')] })
    await call(root, { messages: [result('one', true)] })
    expect(usage().prefix?.change).toBe('history')
    await call(root, { messages: [result('two', true)] })
    expect(usage().prefix?.change).toBe('history')
  })

  it('protects the last call after direct recovery without a retry plugin event', async () => {
    const { root, call, usage } = await setup({ maxCalls: 3, reserveCalls: 1 })
    root.append('turn/start', { turn: 1 })
    root.append('step/start', { turn: 1, step: 1 })
    await call()
    root.append('assistant/attempt', { turn: 1, step: 1, stream: [] })
    await call(root, { purpose: 'compaction' })
    expect((await call()).kind).toBe('error')
    expect(usage()).toMatchObject({ calls: 2, summaries: 24, retries: 0 })
  })

  it('admits only one rival for the last slot and replays it once across a checkpoint', async () => {
    const { ctx, root, worker, fixture, call, usage } = await setup({ maxCalls: 1 })
    const results = await Promise.all([call(worker), call(root)])
    expect(results.map(value => value.kind).sort()).toEqual(['error', 'stop'])
    expect(results.find(value => value.kind === 'error')).toMatchObject({ failure: { code: 'TASK_LIMIT' } })
    expect(fixture.calls).toBe(1)
    expect(usage()).toMatchObject({ total: 24, calls: 1, unsettled: 0 })
    const rows = checkpointRowsOf(ctx, root)
    const events = root.snapshotEvents()
    const settlement = events.find(event => event.type === 'task/usage' && event.data.op === 'settle')
    if (settlement?.type !== 'task/usage') throw new Error('missing charge')
    root.append('task/usage', settlement.data)
    const replay = await setup({ maxCalls: 1 })
    const restored = restoreCheckpoint(replay.ctx, rows, {
      header: root.header, events: root.snapshotEvents(), inheritedEventCount: root.inheritedEventCount, eventState: 'shared-frozen',
    })
    expect(restored.snapshot.values.taskUsage).toEqual(usage())
    expect(usage().total).toBe(24)
  })

  it('settles failed, summary, and worker costs once, holding back a final call for the lead', async () => {
    const { root, worker, fixture, call, usage } = await setup({ maxCalls: 4, reserveCalls: 1, rates: [rates] })
    fixture.fail = true
    await call()
    fixture.fail = false
    await call(root, { purpose: 'compaction' })
    await call(worker)
    expect((await call(worker)).kind).toBe('error')
    expect((await call()).kind).toBe('stop')
    expect(usage()).toMatchObject({ total: 96, calls: 4, failed: 1, workers: 24, summaries: 24, unpriced: 0 })
    expect(usage().usd).toBeCloseTo(4 * 54 / 1_000_000, 9)
  })

  it('distinguishes reported cache usage from a matching prefix and never logs prompt text in the ledger', async () => {
    const { call, root, usage, fixture } = await setup({})
    const prompt = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'private code' }] })
    const options = { messages: [prompt] }
    await call(root, options)
    expect(usage().prefix?.change).toBe('cold')
    fixture.usage = { inputTokens: 18, outputTokens: 4, totalTokens: 22, cacheReadTokens: 0 }
    await call(root, options)
    expect(usage().prefix?.change).toBe('same')
    expect(usage().read).toBe(8)
    await call(root, { messages: [prompt, prompt] })
    expect(usage().prefix?.change).toBe('append')
    await call(root, { messages: [prompt] })
    expect(usage().prefix?.change).toBe('history')
    await call(root, { ...options, tools: [{ name: 'test', description: 'tool', parameters: {} }] })
    expect(usage().prefix?.change).toBe('tools')
    await call(root, options)
    expect(usage().prefix?.change).toBe('tools')
    await call(root, { ...options, provider: 'other' })
    expect(usage().prefix?.change).toBe('route')
    expect(JSON.stringify(root.snapshotEvents())).not.toContain('private code')
  })

  it('charges pre-step compaction to the claimed request and keeps steering in scope', async () => {
    const { root, call, usage } = await setup({ maxCalls: 2 })
    const prompt = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'next task' }] })
    await call()
    await call()
    root.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [prompt] })
    expect(usage().calls).toBe(2)
    root.append('turn/start', { turn: 1 })
    root.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    expect((await call(root, { purpose: 'compaction' })).kind).toBe('stop')
    root.append('step/start', { turn: 1, step: 1 })
    root.append('user/message', prompt, { surfaceOp: 'append' })
    await call()
    root.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [prompt] })
    root.append('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] })
    expect((await call()).kind).toBe('error')
    expect(usage()).toMatchObject({ total: 48, calls: 2, summaries: 24 })
  })

  it('withholds unknown billing and refuses an unpriced route before dispatch', async () => {
    const { fixture, call, root, usage } = await setup({ maxTokens: 1024, maxCostUsd: 1, rates: [rates] })
    expect((await call(root, { model: 'unpriced' })).kind).toBe('error')
    expect(fixture.calls).toBe(0)
    fixture.usage = undefined
    await call()
    expect(usage()).toMatchObject({ unknown: 1, unpriced: 1, partialRead: true })
    expect((await call()).kind).toBe('error')
    expect(fixture.calls).toBe(1)
    expect(classify({ inputTokens: 100, outputTokens: 20, totalTokens: 170 }, rates))
      .toMatchObject({ total: 170, exact: true, read: null, write: null, usd: null })
  })
})
