/** Budget recovery through real root turns, user decisions, and replay. */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { type Branded, brandString } from '@deepseek-ai/dsh-brand'
import {
  checkpointRowsOf, MemorySessionDataService, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, restoreCheckpoint,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, type StreamChunk, ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { defineTool } from '@deepseek-ai/dsh-tools'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import TokenMeter from '../src/index.ts'
import type { TaskBudget } from '../src/task-budget.ts'

class RecoveryAdapter extends LlmAdapter {
  calls = 0
  override async resolveModel(provider: string, id: string) {
    return { provider, id, name: id, context: { contextWindow: 1024 } }
  }

  async * stream(): AsyncIterable<StreamChunk> {
    this.calls++
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, partial: true } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function setup(taskBudget: TaskBudget) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(ApprovalService, {})
  await ctx.plugin(TokenMeter, { taskBudget })
  const harness = await mountAgentLoopTestHarness(ctx)
  const adapter = new RecoveryAdapter()
  ctx.llm.registerAdapter(['fixture'], adapter)
  const agent = await harness.create(SessionId('lead'), { provider: 'fixture', model: 'test' })
  const session = agent.session
  const prompt = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'start' }] })
  const retry = () => createUserMessage({
    source: { kind: 'retry', rpcId: brandString<Branded<'session-request-id'>>(randomUUID()) }, content: [],
  })
  const run = async (message: UserMessage = prompt()) => {
    agent.followup(message)
    await agent.whenIdle()
    return message.id
  }
  const usage = () => ctx.sessionProjections.getProjections(session).values.taskUsage
  return { ctx, adapter, agent, session, run, usage, retry }
}

describe('lead task recovery', () => {
  it('requires review before dispatch, preserves prior uncertainty and admits one independent task', async () => {
    const { ctx, adapter, run, session, usage } = await setup({ maxCalls: 1, maxTools: 1 })
    const original = await run()
    const id = randomUUID()
    session.append('task/usage', {
      op: 'reserve', id, time: 1, task: original, session: session.id, kind: 'tool', call: ToolCallId('write'),
      worker: false, retry: false, tokens: 0, usd: 0, rateVersion: null, outputLimit: null, prefix: null, callLimit: null,
    })
    const checkpoint = checkpointRowsOf(ctx, session)
    const pending = Promise.withResolvers<string>()
    const decision = Promise.withResolvers<'allowed-once'>()
    const reasons: string[] = []
    ctx.on('approval/request', async (request) => {
      reasons.push(request.reason ?? '')
      pending.resolve(request.toolName)
      return decision.promise
    })
    const resumed = run()
    expect(await pending.promise).toBe('task_budget')
    expect(adapter.calls).toBe(1)
    expect(usage()).toMatchObject({ previousUnsettled: 2, calls: 0 })
    decision.resolve('allowed-once')
    const task = await resumed
    expect(reasons).toEqual([expect.stringContaining('1 tool call')])
    expect(adapter.calls).toBe(2)
    expect(usage()).toMatchObject({ previousUnsettled: 2, calls: 1, unknown: 1, total: 15 })
    const events = session.snapshotEvents()
    const grant = events.find(event => event.type === 'approval/decided')
    const resumedRecord = events.find(event => event.type === 'task/usage' && event.data.op === 'resume')
    expect(resumedRecord?.data).toMatchObject({ op: 'resume', id: grant?.data.id, task, attempts: [id] })
    const reader = new Context()
    onTestFinished(() => reader.fiber.dispose())
    await reader.plugin(SessionStore)
    await reader.plugin(MemorySessionDataService)
    await reader.plugin(SessionProjectionRegistry)
    await reader.plugin(TokenMeter, { taskBudget: { maxCalls: 1, maxTools: 1 } })
    for (const rows of [checkpoint, {}]) {
      const replay = restoreCheckpoint(reader, rows, {
        header: session.header, events, inheritedEventCount: session.inheritedEventCount, eventState: 'shared-frozen',
      })
      expect(replay.snapshot.values.taskUsage).toEqual(usage())
    }
    expect(reasons).toHaveLength(1)
    session.append('task/usage', { op: 'settle', id, charge: null, failed: false })
    expect(usage()).toMatchObject({ calls: 1, previousUnsettled: 1, total: 15 })
  })

  it('grants a single tool slot without resetting usage or extending on automatic retries', async () => {
    const { ctx, agent, run, usage, retry } = await setup({ maxTools: 1 })
    const executed: string[] = []
    ctx.tools.register(defineTool({
      name: 'record', description: 'Record one call', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(_args, exec) {
        executed.push(exec.callId)
        return exec.callId
      },
    }))
    const execute = (id: string) => ctx.tools.execute({
      agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', name: 'record', id: ToolCallId(id), arguments: '{}' }],
    })
    const reasons: string[] = []
    ctx.on('approval/request', async (request) => {
      reasons.push(request.reason ?? '')
      return 'allowed-once'
    })
    await run()
    await execute('first')
    await execute('blocked')
    expect(reasons).toHaveLength(0)
    await run(retry())
    await execute('second')
    await execute('blocked-again')
    expect(reasons).toEqual(['Allow one more tool call (2 total).'])
    expect(executed).toEqual(['first', 'second'])
    expect(usage()).toMatchObject({ calls: 2, tools: 2 })
  })

  it('refuses an extension without a matching approval audit', async () => {
    const { session, run, retry, usage, adapter } = await setup({ maxCalls: 1 })
    const task = await run()
    session.append('task/usage', {
      op: 'resume', id: randomUUID(), task, attempts: [],
      extension: { base: { maxCalls: 1 }, approved: { maxCalls: 2 } },
    })
    await run(retry())
    expect(adapter.calls).toBe(1)
    expect(usage()).toMatchObject({ calls: 1, invalid: true })
  })

  it('extends exhausted limits only for one approved retry and retains partial billing', async () => {
    const { ctx, adapter, run, usage, retry, session } = await setup({
      maxCalls: 1, maxTokens: 1024, maxCostUsd: 1.024, maxDurationMs: 100,
      rates: [{ version: 'v1', provider: 'fixture', model: 'test', input: 1000, output: 1000, read: 100, write: 200 }],
    })
    const elapsed = vi.spyOn(performance, 'now').mockReturnValue(100)
    onTestFinished(() => { elapsed.mockRestore() })
    const task = await run()
    elapsed.mockReturnValue(200)
    const reasons: string[] = []
    ctx.on('approval/request', async (request) => {
      reasons.push(request.reason ?? '')
      elapsed.mockReturnValue(500)
      return reasons.length === 1 ? 'allowed-once' : 'rejected'
    })
    await run(retry())
    expect(reasons[0]).toContain('one more model request')
    expect(reasons[0]).toContain('1024 to 2048')
    expect(reasons[0]).toContain('USD 1.024 to USD 2.048')
    expect(reasons[0]).toContain('100 ms')
    expect(adapter.calls).toBe(2)
    expect(usage()).toMatchObject({ calls: 2, callLimit: 2, unknown: 2, total: 30 })
    expect(checkpointRowsOf(ctx, session).taskUsage?.val).toMatchObject({
      task, heldTokens: 2018, heldUsd: 2.048, extension: { approved: { maxDurationMs: 500 } },
    })
    await run(retry())
    expect(adapter.calls).toBe(2)
    expect(reasons).toHaveLength(2)
    expect(usage()).toMatchObject({ calls: 2, callLimit: 2, total: 30 })
    await run()
    expect(reasons).toHaveLength(2)
    expect(adapter.calls).toBe(3)
    expect(usage()).toMatchObject({ calls: 1, callLimit: 1, total: 15 })
  })

  it.each(['stop', 'never', 'switch', 'unavailable', 'flush'])('keeps the original allowance on %s', async (mode) => {
    const { ctx, agent, run, retry, session, usage, adapter } = await setup({ maxCalls: 1 })
    await run()
    let prompts = 0
    if (mode === 'never') setApprovalPolicy(session, 'never')
    ctx.on('approval/request', async () => {
      prompts++
      if (mode === 'stop') agent.cancel({ kind: 'user' })
      if (mode === 'switch') setApprovalPolicy(session, 'never')
      if (mode === 'flush') ctx.on('session/flush', () => { throw new Error('storage unavailable') })
      return mode === 'unavailable' ? 'unavailable' : 'allowed-once'
    })
    await run(retry())
    expect(prompts).toBe(mode === 'never' ? 0 : 1)
    expect(usage()).toMatchObject({ calls: 1, callLimit: 1 })
    expect(adapter.calls).toBe(1)
  })
})
