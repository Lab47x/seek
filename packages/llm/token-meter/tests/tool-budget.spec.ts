/** Task limits and persistence failures through the native tool registry and agent loop. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, type StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool, TOOL_ABORTED_BEFORE_DISPATCH } from '@deepseek-ai/dsh-tools'
import TokenMeter from '../src/index.ts'
import type { TaskBudget } from '../src/task-budget.ts'

function write(id: string) {
  return { type: 'tool-call' as const, id: ToolCallId(id), name: 'write', arguments: '{}' }
}

class BatchAdapter extends LlmAdapter {
  calls = 0
  override async resolveModel(provider: string, id: string) {
    return { provider, id, name: id }
  }

  async * stream(): AsyncIterable<StreamChunk> {
    if (++this.calls > 1) throw new Error('unexpected follow-up request')
    for (const [index, id] of ['first', 'second', 'third'].entries()) {
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'block-end', index, block: write(id) }
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

async function setup(taskBudget: TaskBudget) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(TokenMeter, { taskBudget })
  const harness = await mountAgentLoopTestHarness(ctx)
  const adapter = new BatchAdapter()
  ctx.llm.registerAdapter(['fixture'], adapter)
  const writes: string[] = []
  ctx.tools.register(defineTool({
    name: 'write', description: 'Record one write', parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
      presentationMeta: (_args, value) => ({ receipt: value }),
    },
    async execute(_args, exec) {
      writes.push(exec.callId)
      return `wrote ${exec.callId}`
    },
  }))
  const agent = await harness.create(SessionId('lead'), { provider: 'fixture', model: 'test' })
  const execute = (...ids: string[]) => ctx.tools.execute({
    agent, calls: ids.map(write), signal: new AbortController().signal,
  })
  return { ctx, agent, adapter, writes, execute }
}

describe('task tool accounting', () => {
  it.each([
    { flush: 1, code: 'TASK_UNAVAILABLE', effects: [] },
    { flush: 2, code: 'TASK_SETTLEMENT', effects: ['first'] },
  ])('pauses the batch and blocks retries after tool flush $flush fails', async ({ flush, code, effects }) => {
    const { ctx, execute, writes } = await setup({ maxTools: 2 })
    let flushes = 0
    ctx.on('session/flush', () => {
      if (++flushes === flush) throw new Error('storage unavailable')
    })
    const batch = await execute('first', 'second')
    expect(batch.concluded).toBe(true)
    expect(batch.results).toMatchObject([
      { callId: 'first', result: { isError: true, error: { haltBatch: true, info: { name: 'TaskBudgetError', code } } } },
      { callId: 'second', result: { error: { info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH } } } },
    ])
    const result = batch.results[0]?.result
    if (flush === 1) {
      expect(result?.error?.message).toContain('The tool did not run')
    } else {
      expect(result?.error?.message).toContain('Check the workspace before retrying')
      expect(result?.content).toContainEqual({ type: 'text', text: 'wrote first' })
      expect(result?.meta).toEqual({ receipt: 'wrote first' })
    }
    expect((await execute('retry')).results[0]?.result.error?.info?.code).toBe('TASK_UNAVAILABLE')
    expect(writes).toEqual(effects)
  })

  it('uses the last slot, records every call and ends the turn without another model request', async () => {
    const { ctx, agent, writes, adapter } = await setup({ maxTools: 1 })
    const prompt = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'write' }] })
    agent.followup(prompt)
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const results = events.filter(event => event.type === 'tool/result').map(event => event.data)
    expect(results.map(result => result.message.source.callId)).toEqual(['first', 'second', 'third'])
    expect(results[0]?.meta).toEqual({ receipt: 'wrote first' })
    expect(results[1]?.error).toMatchObject({ name: 'TaskBudgetError', code: 'TASK_LIMIT' })
    expect(JSON.parse(results[1]?.error?.reason ?? 'null')).toEqual({
      dimension: 'tools', used: 1, limit: 1, actions: ['review', 'extend', 'new-task'],
    })
    expect(results[2]?.error?.code).toBe(TOOL_ABORTED_BEFORE_DISPATCH)
    const ledger = events.filter(event => event.type === 'task/usage').map(event => event.data)
    const attempt = ledger.find(item => item.op === 'reserve' && item.kind === 'tool')
    expect(attempt).toMatchObject({ task: prompt.id, session: agent.session.id, call: 'first' })
    expect(ledger).toContainEqual({ op: 'settle', id: attempt?.id, failed: false, charge: null })
    expect(events.find(event => event.type === 'turn/end')?.data.reason).toMatchObject({
      kind: 'error', error: { code: 'TASK_LIMIT' },
    })
    expect(ctx.sessionProjections.getProjections(agent.session).values.taskUsage)
      .toMatchObject({ calls: 1, tools: 1, unsettled: 0 })
    expect(adapter.calls).toBe(1)
    expect(writes).toEqual(['first'])
  })

  it('charges elapsed time across a wall-clock rollback and pauses at the exact deadline', async () => {
    const { execute, writes } = await setup({ maxDurationMs: 100, maxTools: 2 })
    const wall = vi.spyOn(Date, 'now').mockReturnValue(20_000)
    const elapsed = vi.spyOn(performance, 'now').mockReturnValue(500)
    onTestFinished(() => { wall.mockRestore(); elapsed.mockRestore() })
    await execute('first')
    wall.mockReturnValue(10_000)
    elapsed.mockReturnValue(599)
    await execute('second')
    elapsed.mockReturnValue(600)
    const batch = await execute('expired', 'skipped')
    expect(batch.concluded).toBe(true)
    const info = batch.results[0]?.result.error?.info
    expect(info).toMatchObject({ name: 'TaskBudgetError', code: 'TASK_LIMIT' })
    expect(JSON.parse(info?.reason ?? 'null')).toMatchObject({ dimension: 'durationMs', used: 100, limit: 100 })
    expect(batch.results[1]?.result.error?.info?.code).toBe(TOOL_ABORTED_BEFORE_DISPATCH)
    expect(writes).toEqual(['first', 'second'])
  })
})
