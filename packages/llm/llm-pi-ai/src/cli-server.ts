/** One managed Codex App Server connection for discovery and verified Seek tool steps. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, LlmDiscoveredModel, LlmModelReasoningInfo, ReasoningEffortId, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { digest, type CodexThreads, type Connection } from './cli-thread.ts'
import { CodexReply, instructions, parseObject, record, turnParams, usageOf, validateControls } from './cli-protocol.ts'

/** Host-selected execution parameters and the shared request cancellation signal. */
export interface CodexConnection {
  readonly subprocess: Pick<SubprocessRuntime, 'spawn'>
  readonly id?: string
  readonly executable: string
  readonly path: string
  readonly graceMs: number
  readonly signal: AbortSignal
}

/** Account-specific controls stay with the Host catalog. */
export interface CodexModel extends LlmDiscoveredModel {
  reasoning?: LlmModelReasoningInfo
}

function reasoningOptions(value: unknown): LlmModelReasoningInfo | undefined {
  if (!Array.isArray(value)) return
  const efforts = value.flatMap((entry: unknown) => {
    if (!record(entry) || typeof entry.reasoningEffort !== 'string' || !entry.reasoningEffort) return []
    return [{
      id: brandString<ReasoningEffortId>(entry.reasoningEffort),
      name: entry.reasoningEffort,
      ...typeof entry.description === 'string' ? { description: entry.description } : {},
    }]
  })
  if (efforts.length > 0) return { efforts }
}

const flags = [
  'mcp_servers={}', 'plugins={}', 'features.shell_tool=false', 'features.hooks=false',
  'features.multi_agent=false', 'features.apps=false', 'features.plugins=false', 'features.unified_exec=false',
  'features.image_generation=false', 'features.shell_snapshot=false', 'features.skill_search=false',
  'features.memories=false', 'features.in_app_browser=false', 'features.in_app_local_automation=false', 'web_search="disabled"', 'history.persistence="none"',
].flatMap(option => ['-c', option])

function transport(): LlmError {
  return new LlmError('The Codex connection closed unexpectedly. Check the installation and retry.', 'TRANSPORT')
}

function unavailable(): LlmError {
  return new LlmError('Codex is unavailable. Check its installation and sign in using codex login, then reconnect.', 'AUTH')
}

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw interrupted(signal)
}

function interrupted(signal: AbortSignal): LlmError {
  if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
    return new LlmError('The Codex connection timed out. Try again.', 'TIMEOUT')
  }
  return new LlmError('Codex request cancelled.', 'ABORTED')
}

async function launch({ subprocess, executable, path, graceMs, signal }: CodexConnection): Promise<Connection> {
  const cwd = await mkdtemp(join(tmpdir(), 'seek-codex-'))
  const lifetime = new AbortController()
  try {
    checkSignal(signal)
    const child = subprocess.spawn({
      argv: [executable, 'app-server', '--stdio', ...flags],
      cwd, graceMs, signal: lifetime.signal, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      env: { PATH: path, NODE_OPTIONS: undefined, OPENAI_BASE_URL: undefined },
    })
    void child.done.catch(() => { child.terminate() })
    const { stdin, stdout, stderr } = child
    const stop = async () => {
      lifetime.abort()
      stdin?.end()
      child.terminate()
      await child.waitForExit()
    }
    try {
      if (!stdin || !stdout) throw transport()
      stdin.on('error', () => { child.terminate() })
      stderr?.on('error', () => { child.terminate() })
      stderr?.resume()
      const frames = createInterface({ input: stdout })[Symbol.asyncIterator]()
      return {
        child, lifetime, cwd, frames,
        async close() {
          try { await stop() } finally { await rm(cwd, { recursive: true, force: true }) }
        },
      }
    } catch (error) {
      await stop()
      throw error
    }
  } catch (error) {
    await rm(cwd, { recursive: true, force: true })
    throw error
  }
}

/**
 * A discovery call lists account models. Inference starts an ephemeral thread unless the preceding
 * tool call and the complete logged prefix match the current turn.
 * @param connection - trusted Host executable and lifetime.
 * @param request - model generation options, omitted for an explicit account check.
 * @param threads - optional adapter-owned slot for a verified tool continuation.
 * @returns the catalog for discovery and an empty list for inference.
 */
export async function* runServer(
  connection: CodexConnection, request?: GenerateOptions, threads?: CodexThreads,
): AsyncGenerator<StreamChunk, CodexModel[]> {
  const { signal, id: installation } = connection
  checkSignal(signal)
  if (request) validateControls(request)
  let usage: TokenUsage | undefined
  let final = false
  const epoch = threads?.epoch
  try {
    const prior = installation && request ? await threads?.take(installation, request) : undefined
    const server = prior?.server ?? await launch(connection)
    const { child, cwd, frames } = server
    let parked = false
    const abort = () => { server.lifetime.abort() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      checkSignal(signal)
      const { stdin } = child
      if (!stdin) throw transport()
      const send = (id: number | undefined, method: string, params?: object): void => {
        stdin.write(JSON.stringify({ id, method, params }) + '\n')
      }
      if (prior) send(2, 'account/read', { refreshToken: false })
      else send(1, 'initialize', { clientInfo: { name: 'seek', version: '1' } })
      const reply = new CodexReply()
      const models: CodexModel[] = []
      let completed = ''
      let account: string | undefined
      let threadId: string | undefined
      let reusable = true
      let turnId: string | undefined
      let nextPage = 3
      while (true) {
        const line = await frames.next()
        checkSignal(signal)
        if (line.done) throw transport()
        const { id, method, params, result, error } = parseObject(line.value)
        if (method !== undefined && id !== undefined) {
          // No native operation, credential prompt or escalation may run outside Seek's own consent flow.
          stdin.write(JSON.stringify({ id, error: { code: -32601, message: 'Use Seek tools' } }) + '\n')
          throw new LlmError('Codex requested a native action. Retry using the available Seek tools.', 'UNSUPPORTED_OPTION')
        }
        if (error) {
          if (id === 2 || (record(error) && error.code === 401)) throw unavailable()
          throw new LlmError('Codex rejected the request. Check your client version and model access.', 'INVALID_RESPONSE')
        }
        if (id === 1) {
          send(undefined, 'initialized')
          send(2, 'account/read', { refreshToken: false })
        } else if (id === 2) {
          if (!record(result)) throw transport()
          if (!record(result.account)) throw unavailable()
          account = digest(result.account)
          if (!request) send(nextPage, 'model/list', {})
          else if (prior) {
            if (account !== prior.account) throw unavailable()
            threadId = prior.threadId
            send(4, 'turn/start', turnParams(threadId, request, prior))
          } else send(3, 'thread/start', {
            cwd, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', baseInstructions: instructions,
            ...request.model === 'default' ? {} : { model: request.model },
          })
        } else if (!request && id === nextPage) {
          if (!record(result) || !Array.isArray(result.data)) throw transport()
          for (const entry of result.data) {
            if (!record(entry) || typeof entry.id !== 'string' || !entry.id || entry.hidden === true) continue
            const window = entry.contextWindow
            const reasoning = reasoningOptions(entry.supportedReasoningEfforts)
            const model = {
              id: entry.id, name: typeof entry.displayName === 'string' ? entry.displayName : entry.id,
              ...reasoning ? { reasoning } : {},
              ...typeof window === 'number' && Number.isSafeInteger(window) && window > 0 ? { contextWindow: window } : {},
            }
            if (entry.isDefault === true) models.unshift(model)
            else models.push(model)
          }
          if (!result.nextCursor) {
            if (models.length === 0) throw new LlmError('Codex listed no usable models. Check your account.', 'INVALID_CATALOG')
            return models
          }
          send(++nextPage, 'model/list', { cursor: result.nextCursor })
        } else if (request && id === 3) {
          if (!record(result) || !record(result.thread) || typeof result.thread.id !== 'string') throw transport()
          threadId = result.thread.id
          send(4, 'turn/start', turnParams(threadId, request))
        } else if (request && id === 4) {
          if (!record(result) || !record(result.turn) || typeof result.turn.id !== 'string') throw transport()
          turnId = result.turn.id
        } else if (request && threadId && record(params) && params.threadId === threadId) {
          if (!turnId || (params.turnId !== undefined && params.turnId !== turnId)) continue
          if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
            yield* reply.delta(params.delta)
          } else if (method === 'item/completed' && record(params.item)) {
            if (params.item.type === 'agentMessage' && typeof params.item.text === 'string') {
              if (completed) reusable = false
              completed = params.item.text
            } else if (params.item.type !== 'userMessage' && params.item.type !== 'reasoning') reusable = false
          } else if (method === 'thread/tokenUsage/updated' && record(params.tokenUsage)) {
            // Thread totals include earlier turns. Each continuation makes one native call.
            const observed = usageOf(prior ? params.tokenUsage.last : params.tokenUsage.total)
            if (observed) usage = observed
          } else if (method === 'turn/completed' && record(params.turn) && turnId && params.turn.id === turnId) {
            final = true
            if (params.turn.status !== 'completed') {
              throw new LlmError('Codex could not complete the turn. Check your model access and account limits.', 'INVALID_RESPONSE')
            }
            const answer: ContentBlock[] = []
            const kind = yield* reply.finish(completed, request, answer)
            if (usage) {
              const measured = usage
              usage = undefined
              yield { type: 'usage', usage: measured }
            }
            if (kind === 'tool-calls' && reusable && account && installation && threads && epoch !== undefined) {
              checkSignal(signal)
              parked = threads.park(epoch, server, installation, request, threadId, account, answer)
            }
            yield { type: 'finish', reason: { kind } }
            return []
          }
        }
      }
    } finally {
      signal.removeEventListener('abort', abort)
      if (!parked) await server.close()
    }
  } catch (error) {
    if (usage) yield { type: 'usage', usage: final ? usage : { ...usage, partial: true } }
    if (signal.aborted) throw interrupted(signal)
    if (error instanceof LlmError) throw error
    throw transport()
  }
}
