/** Seek CLI discovery and Codex model calls with inert fixtures only. */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import LlmRuntime, {
  createAssistantMessage, createToolResultMessage, markAgentLoopRequest, type GenerateOptions, type ReasoningEffortId, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SubprocessExecutableNotFoundError, type SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import * as Cli from '../src/cli.ts'
import { CodexThreads } from '../src/cli-thread.ts'
import { runServer } from '../src/cli-server.ts'
import { CodexReply, usageOf } from '../src/cli-protocol.ts'

afterEach(() => { vi.unstubAllEnvs() })

const request: GenerateOptions = {
  provider: 'codex-cli', model: 'test-model',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Inspect the fixture' }] }],
  tools: [{ name: 'read', description: 'Read one file', parameters: { type: 'object' } }],
}

describe('CLI discovery', () => {
  it.each([false, true])('limits passive lookup to the selected host names, installed = %s', async (installed) => {
    vi.stubEnv('SEEK_CLI_ONLY', 'codex')
    vi.stubEnv('SEEK_CODEX_PATH', process.execPath)
    const ctx = new Context()
    const resolveExecutable = vi.fn(async () => {
      if (!installed) throw new SubprocessExecutableNotFoundError('missing')
      return process.execPath
    })
    const spawn = vi.fn()
    ctx.provide('subprocess', { resolveExecutable, spawn } as never)
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(Cli)
      const rows = await ctx.llm.discoverModels('seek-cli', { provider: 'installed' })
      expect(resolveExecutable.mock.calls).toHaveLength(1)
      expect(resolveExecutable).toHaveBeenCalledWith(process.execPath, expect.anything(), expect.anything())
      expect(rows[0]).toMatchObject({ id: 'host' })
      expect(rows.slice(1).map(row => row.id)).toEqual(installed ? [expect.stringMatching(/^codex-cli\//)] : [])
      expect(spawn).not.toHaveBeenCalled()
      expect(ctx.llm.listProviders()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('separates uncached tokens, cache reads and writes without inventing missing counters', () => {
    expect(usageOf({ inputTokens: 98, cachedInputTokens: 50, cacheWriteInputTokens: 8, outputTokens: 12 }))
      .toEqual({ inputTokens: 40, outputTokens: 12, totalTokens: 110, cacheReadTokens: 50, cacheWriteTokens: 8 })
    expect(usageOf({ inputTokens: 98, outputTokens: 12 })).toEqual({ inputTokens: 0, outputTokens: 12, totalTokens: 110 })
    expect(usageOf({ inputTokens: 98, outputTokens: 12, cachedInputTokens: 0, cacheWriteInputTokens: 0 }))
      .toEqual({ inputTokens: 98, outputTokens: 12, totalTokens: 110, cacheReadTokens: 0, cacheWriteTokens: 0 })
    expect(usageOf({ cachedInputTokens: 2 })).toBeUndefined()
  })
})

function server(mode: 'answer' | 'signed-out' | 'interrupt' | 'approval' | 'invalid' | 'failed' | 'early' | 'malformed' | 'expired' | 'new-catalog' | 'cancelled') {
  let account = 'first'
  const controller = new AbortController()
  const output = new PassThrough()
  const terminate = vi.fn(() => { output.end() })
  const messages: { id?: number; method: string; params?: object }[] = []
  const send = (data: object): void => { output.write(JSON.stringify(data) + '\n') }
  const message = (method: string, facts: object): void => {
    send({ method, params: { threadId: 'fixture', turnId: 'generation', ...facts } })
  }
  const input = new Writable({
    write(data: Buffer, _encoding, cb) {
      const frame = JSON.parse(data.toString()) as (typeof messages)[number]
      messages.push(frame)
      const id = frame.id
      if (frame.method === 'initialize') send({ id, result: {} })
      if (frame.method === 'account/read') send({ id, result: { account: mode === 'signed-out' ? null : { type: 'chatgpt', account } } })
      if (frame.method === 'model/list') send({ id, result: { data: mode === 'new-catalog' ? [
        { id: 'new', contextWindow: 2048, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
      ] : [
        { id: 'a' }, { id: 'b', isDefault: true }, { id: 'c', hidden: true },
      ] } })
      if (frame.method === 'thread/start') send({ id, result: { thread: { id: 'fixture' } } })
      if (frame.method === 'turn/start') {
        send({ id, result: { turn: { id: 'generation' } } })
        if (mode === 'interrupt') controller.abort()
        const text = mode === 'invalid' ? 'broken JSON' : JSON.stringify({ text: 'Hi "there"', calls: [{ name: 'read', arguments: '{"path":"fixture"}' }] })
        for (const delta of text) message('item/agentMessage/delta', { delta })
        message('item/completed', { item: { type: 'agentMessage', text } })
        message('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 10, outputTokens: 1 } } })
        message('thread/tokenUsage/updated', { tokenUsage: {
          total: { inputTokens: 12, cachedInputTokens: 8, outputTokens: 3 },
          last: { inputTokens: 7, cachedInputTokens: 6, outputTokens: 2 },
        } })
        message('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 'invalid' } } })
        if (mode === 'approval') send({ id: 100, method: 'item/commandExecution/requestApproval' })
        if (mode === 'expired') send({ id: 4, error: { code: 401 } })
        if (mode === 'malformed') output.write('not json\n')
        if (mode === 'early' || mode === 'cancelled') {
          if (mode === 'cancelled') setImmediate(() => { controller.abort(); output.end() })
          else output.end()
          cb()
          return
        }
        message('turn/completed', { turn: { id: 'generation', status: mode === 'failed' ? 'failed' : 'completed' } })
      }
      cb()
    },
  })
  const spawn = vi.fn((_spec: SubprocessSpawnSpec) => ({
    stdout: output, stdin: input, stderr: undefined, control: undefined, collected: {},
    done: Promise.resolve({ exitCode: 0, signal: null }), terminate, waitForExit: async () => true,
  }))
  const connection = { subprocess: { spawn }, path: '', signal: controller.signal, graceMs: 1000, executable: '/test/codex' }
  return { connection, messages, terminate, spawn, output, switchAccount: () => { account = 'second' } }
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const chunks: T[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

describe('Codex tool continuations', () => {
  async function pending(idleMs = 60_000) {
    const ctx = new Context()
    const threads = new CodexThreads(ctx, idleMs)
    onTestFinished(async () => { await threads.dispose(); await ctx.fiber.dispose() })
    const fixture = server('answer')
    const connection = { ...fixture.connection, id: 'pinned' }
    const signal = new AbortController()
    const first = markAgentLoopRequest({ ...request, sessionId: SessionId('lead'), signal: signal.signal })
    const chunks = await collect(runServer(connection, first, threads))
    const content = chunks.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : [])
    const call = content.find(block => block.type === 'tool-call')!
    const assistant = createAssistantMessage({ content, source: { model: first.model, provider: first.provider } })
    const result = createToolResultMessage({ callId: call.id, isError: false, content: [{ type: 'text', text: 'body' }] })
    const next = markAgentLoopRequest({ ...first, messages: [...first.messages, assistant, result] })
    return { fixture, connection, threads, next, call, signal }
  }

  it('continues the matching ephemeral thread with just the result and charges this turn once', async () => {
    const { threads, connection, fixture, next, call } = await pending()
    expect(fixture.terminate).not.toHaveBeenCalled()
    const chunks = await collect(runServer(connection, next, threads))
    expect(fixture.spawn).toHaveBeenCalledTimes(1)
    expect(fixture.messages.map(frame => frame.method)).toEqual([
      'initialize', 'initialized', 'account/read', 'thread/start', 'turn/start', 'account/read', 'turn/start',
    ])
    const params = fixture.messages.at(-1)?.params as { input: { text: string }[] }
    expect(JSON.parse(params.input[0]!.text)).toEqual({
      toolCallIds: [call.id], messages: [{ role: 'tool', toolCallId: call.id, isError: false, content: [{ type: 'text', text: 'body' }] }],
    })
    expect(chunks.filter(chunk => chunk.type === 'usage')).toEqual([{
      type: 'usage', usage: { inputTokens: 1, cacheReadTokens: 6, outputTokens: 2, totalTokens: 9 },
    }])
    threads.clear(SessionId('other'))
    expect(fixture.terminate).not.toHaveBeenCalled()
    threads.clear(next.sessionId)
    await threads.dispose()
    expect(fixture.terminate).toHaveBeenCalledOnce()
  })

  it.each(['session', 'tools', 'compaction', 'model', 'signal', 'installation', 'purpose', 'reply', 'turn'] as const)(
    'starts fresh after a change to %s', async (change) => {
      const { threads, fixture, next } = await pending()
      const fresh = server('answer')
      const modified: GenerateOptions = { ...next }
      if (change === 'model') modified.model = 'other'
      if (change === 'session') modified.sessionId = SessionId('child')
      if (change === 'tools') modified.tools = [{ ...request.tools![0]!, description: 'Different tool policy' }]
      if (change === 'compaction') modified.messages = next.messages.slice(1)
      if (change === 'reply') modified.messages = [...next.messages.slice(0, -1), next.messages[0]!]
      if (change === 'purpose') modified.purpose = 'compaction'
      if (change === 'signal') modified.signal = new AbortController().signal
      if (change === 'turn') threads.clear(next.sessionId)
      const connection = { ...fresh.connection, id: change === 'installation' ? 'other' : 'pinned' }
      await collect(runServer(connection, markAgentLoopRequest(modified), threads))
      expect(fixture.terminate).toHaveBeenCalledOnce()
      expect(fresh.spawn).toHaveBeenCalledOnce()
      expect(fresh.messages.filter(frame => frame.method === 'thread/start')).toHaveLength(1)
    },
  )

  it('rechecks account identity before delivering results to a warm thread', async () => {
    const { fixture, connection, threads, next } = await pending()
    fixture.switchAccount()
    await expect(collect(runServer(connection, next, threads))).rejects.toMatchObject({ code: 'AUTH' })
    expect(fixture.messages.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
    expect(fixture.terminate).toHaveBeenCalledOnce()
  })

  it('closes the process immediately with reuse disabled', async () => {
    const { fixture } = await pending(0)
    expect(fixture.terminate).toHaveBeenCalledOnce()
  })

  it('expires an idle thread without requiring another request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { fixture, threads } = await pending(50)
      vi.advanceTimersByTime(49)
      expect(fixture.terminate).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(fixture.terminate).toHaveBeenCalledOnce()
      await threads.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes a parked process on cancellation and waits for removal of its directory', async () => {
    const { fixture, threads, signal } = await pending()
    signal.abort()
    await threads.dispose()
    expect(fixture.terminate).toHaveBeenCalledOnce()
    await expect(realpath(fixture.spawn.mock.calls[0]![0].cwd)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('Codex app server', () => {
  it('lists available models in default-first order without sending a prompt', async () => {
    const fixture = server('answer')
    const result = await runServer(fixture.connection).next()
    expect(result.value).toEqual([{ id: 'b', name: 'b' }, { id: 'a', name: 'a' }])
    expect(fixture.messages.map(m => m.method)).toEqual(['initialize', 'initialized', 'account/read', 'model/list'])
    expect(fixture.terminate).toHaveBeenCalledOnce()
  })

  it('returns streamed text and a registered tool call to Seek with exact usage', async () => {
    const fixture = server('answer')
    const chunks = await collect(runServer(fixture.connection, request))
    expect(fixture.messages.find(m => m.method === 'thread/start')?.params)
      .toMatchObject({ model: request.model, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only' })
    expect(fixture.spawn.mock.calls[0]?.[0].argv).toContain('features.shell_tool=false')
    expect(chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')).toBe('Hi "there"')
    expect(chunks.slice(-3)).toMatchObject([
      { type: 'block-end', block: { type: 'tool-call', name: 'read', arguments: '{"path":"fixture"}' } },
      { type: 'usage', usage: { inputTokens: 4, cacheReadTokens: 8, outputTokens: 3, totalTokens: 15 } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
    expect(fixture.terminate).toHaveBeenCalledOnce()
  })

  it.each([
    ['interrupt', 'ABORTED'], ['signed-out', 'AUTH'], ['approval', 'UNSUPPORTED_OPTION'],
  ] as const)('terminates the server on %s', async (mode, code) => {
    const fixture = server(mode)
    await expect(collect(runServer(fixture.connection, request))).rejects.toMatchObject({ code })
    expect(fixture.terminate).toHaveBeenCalledOnce()
  })

  it.each(['failed', 'invalid'] as const)('accounts once before reporting a %s turn', async (mode) => {
    const fixture = server(mode)
    const chunks: StreamChunk[] = []
    const collectAttempt = async (): Promise<void> => {
      for await (const chunk of runServer(fixture.connection, request)) chunks.push(chunk)
    }
    await expect(collectAttempt()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    const measured = { type: 'usage', usage: { inputTokens: 4, cacheReadTokens: 8, outputTokens: 3, totalTokens: 15 } }
    expect(chunks.filter(chunk => chunk.type === 'usage')).toEqual([measured])
    expect(chunks.at(-1)).toEqual(measured)
    expect(chunks.some(chunk => chunk.type === 'tool-call-delta')).toBe(false)
    expect(fixture.terminate).toHaveBeenCalledOnce()
  })

  it('rejects unregistered tools before dispatch', () => {
    const reply = new CodexReply()
    const raw = JSON.stringify({ text: '', calls: [{ name: 'unavailable', arguments: '{}' }] })
    expect(() => Array.from(reply.finish(raw, request))).toThrow('unavailable Seek tool')
  })
})

describe('Codex request controls and accounting', () => {
  it.each([{ maxTokens: 1 }, { temperature: 0 }, { stop: ['end'] }])('refuses an unsupported control before launch %j', async (controls) => {
    const fixture = server('answer')
    await expect(collect(runServer(fixture.connection, { ...request, ...controls })))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_OPTION' })
    expect(fixture.spawn).not.toHaveBeenCalled()
  })

  it('sends effort on the actual turn', async () => {
    const fixture = server('answer')
    await collect(runServer(fixture.connection, { ...request, reasoningEffort: 'low' as ReasoningEffortId }))
    expect(fixture.messages.find(message => message.method === 'turn/start')?.params).toMatchObject({ effort: 'low' })
  })

  it.each([
    ['early', 'TRANSPORT'], ['approval', 'UNSUPPORTED_OPTION'], ['malformed', 'INVALID_RESPONSE'],
    ['expired', 'AUTH'], ['cancelled', 'ABORTED'],
  ] as const)('preserves one partial cumulative observation on %s', async (mode, code) => {
    const fixture = server(mode)
    const chunks: StreamChunk[] = []
    const read = async () => {
      for await (const chunk of runServer(fixture.connection, request)) chunks.push(chunk)
    }
    await expect(read()).rejects.toMatchObject({ code })
    expect(chunks.filter(chunk => chunk.type === 'usage')).toEqual([{
      type: 'usage',
      usage: { inputTokens: 4, cacheReadTokens: 8, outputTokens: 3, totalTokens: 15, partial: true },
    }])
    expect(chunks.some(chunk => chunk.type === 'tool-call-delta')).toBe(false)
  })
})

async function mountedCli() {
  const ctx = new Context()
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'seek-test-cli-')))
  const executable = join(dir, 'inert')
  await writeFile(executable, 'fixture')
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  vi.stubEnv('SEEK_CODEX_PATH', executable)
  vi.stubEnv('SEEK_CLI_ONLY', 'codex')
  let project: string | undefined
  ctx.provide('agents', { currentInitiator: () => ({ session: { header: { cwd: project } } }) } as never)
  let fixture = server('answer')
  const spawn = vi.fn((spec: SubprocessSpawnSpec) => fixture.spawn(spec))
  ctx.provide('subprocess', { resolveExecutable: async () => executable, spawn } as never)
  await ctx.plugin(LlmRuntime)
  const plugin = ctx.plugin(Cli, { enabled: true })
  await plugin
  return {
    ctx, dir, executable, spawn, plugin,
    use: (next: typeof fixture) => { fixture = next },
    changeProject: (path: string) => { project = path },
  }
}

describe('Host CLI lifecycle', () => {
  it('checks the project independently of the Host and refuses changed executable identities', async () => {
    const h = await mountedCli()
    const scan = () => h.ctx.llm.discoverModels('seek-cli', { provider: 'installed' })
    const before = (await scan())[1]!.id
    h.changeProject(h.dir)
    expect(await scan()).toHaveLength(1)
    await expect(h.ctx.llm.discoverModels('seek-cli', { provider: before })).rejects.toMatchObject({ code: 'NO_ADAPTER' })
    h.changeProject(process.cwd())
    await writeFile(h.executable, 'different fixture')
    const replacement = (await scan())[1]!.id
    expect(replacement).not.toBe(before)
    await expect(h.ctx.llm.discoverModels('seek-cli', { provider: before })).rejects.toMatchObject({ code: 'NO_ADAPTER' })
    expect(h.spawn).not.toHaveBeenCalled()
    await h.ctx.llm.discoverModels('seek-cli', { provider: replacement })
    expect(h.spawn.mock.calls[0]?.[0].argv[0]).toBe(h.executable)
  })

  it('refreshes account models after sign-out and exposes model-specific metadata', async () => {
    const h = await mountedCli()
    await h.ctx.llm.listModels('codex-cli')
    await h.ctx.llm.listModels('codex-cli')
    expect(h.spawn).toHaveBeenCalledOnce()
    const changed = vi.fn()
    h.ctx.on('llm/adapters-updated', changed)
    h.use(server('signed-out'))
    const chunks = await collect(h.ctx.llm.stream(request))
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'error', failure: { code: 'AUTH' } } })
    expect(changed).toHaveBeenCalledOnce()
    h.use(server('new-catalog'))
    expect(await h.ctx.llm.listModels('codex-cli')).toMatchObject([{ id: 'new' }])
    expect(await h.ctx.llm.resolveModelInfo('codex-cli', 'new')).toMatchObject({
      context: { contextWindow: 2048 }, supportsMaxTokens: false, reasoning: { efforts: [{ id: 'low' }] },
    })
    await writeFile(h.executable, 'replaced')
    await expect(h.ctx.llm.listModels('codex-cli')).rejects.toMatchObject({ code: 'NO_ADAPTER' })
    expect(h.spawn).toHaveBeenCalledTimes(3)
  })

  it('rejects a tiny cap before dispatch through the public runtime', async () => {
    const h = await mountedCli()
    await expect(h.ctx.llm.prepareCall({ provider: 'codex-cli', model: 'm', maxTokens: 1 }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_OPTION' })
    expect((await collect(h.ctx.llm.stream({ ...request, maxTokens: 1 }))).at(-1))
      .toMatchObject({ reason: { failure: { code: 'UNSUPPORTED_OPTION' } } })
    expect(h.spawn).not.toHaveBeenCalled()
  })

  it.each(['discovery', 'stream'])('waits for exit and directory removal when disposing during %s', async (kind) => {
    const h = await mountedCli()
    const fixture = server('answer')
    const releasing = Promise.withResolvers<boolean>()
    const closing = Promise.withResolvers<boolean>()
    const child = fixture.spawn({} as SubprocessSpawnSpec)
    child.waitForExit = () => { closing.resolve(true); return releasing.promise }
    fixture.spawn.mockReturnValue(child)
    h.use(fixture)
    const stream = h.ctx.llm.stream(request)[Symbol.asyncIterator]()
    const pending = kind === 'discovery' ? h.ctx.llm.listModels('codex-cli') : stream.next()
    const result = Promise.allSettled([pending])
    if (kind === 'stream') await pending
    else await closing.promise
    let disposed = false
    const disposal = h.plugin.dispose().then(() => { disposed = true })
    await closing.promise
    const spec = h.spawn.mock.calls[0]![0]
    expect(spec.signal?.aborted).toBe(true)
    expect(disposed).toBe(false)
    releasing.resolve(true)
    await disposal
    await expect(realpath(spec.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    await result
    if (kind === 'discovery') expect((await result)[0].status).toBe('rejected')
    expect(h.ctx.llm.listProviders()).toEqual([])
  })
})
