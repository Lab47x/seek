/** Bounded reuse of a read-only Codex process while the same Seek turn executes its tools. */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'

/** The caller owns the child and its temporary directory until it releases or parks them. */
export interface Connection {
  child: SubprocessHandle
  frames: AsyncIterator<string>
  cwd: string
  lifetime: AbortController
  close(): Promise<void>
}

interface Continuation {
  server: Connection
  account: string
  threadId: string
  length: number
  toolCallIds: ToolCallId[]
  prefix: string
  sessionId: NonNullable<GenerateOptions['sessionId']>
  signal: AbortSignal
  detach(): void
}

/** Retain a digest, never a second copy of the Session or the account response.
 * @param value - JSON data to match on the next step.
 * @returns Digest of its exact serialization.
 */
export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function prefix(installation: string, request: GenerateOptions, length: number, answer?: ContentBlock[]): string {
  const messages = request.messages.slice(0, length).map(message => ({
    role: message.role, content: message.content,
    ...message.role === 'tool' ? { toolCallId: message.toolCallId, isError: message.isError } : {},
  }))
  if (answer) messages.push({ role: 'assistant', content: answer })
  return digest([installation, request.provider, request.model, request.reasoningEffort, request.system, request.tools, messages])
}

function auxiliary(request: GenerateOptions<string>): boolean {
  return request.purpose !== undefined
}

function matches(saved: Continuation, installation: string, request: GenerateOptions): boolean {
  if (!isAgentLoopRequest(request) || auxiliary(request) || request.sessionId !== saved.sessionId
    || request.signal !== saved.signal || saved.signal.aborted || saved.server.child.stdout?.readable !== true
    || saved.server.child.stdin?.writable !== true || request.messages.length !== saved.length + saved.toolCallIds.length) return false
  const answer = request.messages[saved.length - 1]
  if (answer?.role !== 'assistant' || answer.source.provider !== request.provider || answer.source.model !== request.model) return false
  return saved.toolCallIds.every((id, i) => {
    const message = request.messages[saved.length + i]
    return message?.role === 'tool' && message.toolCallId === id
  }) && prefix(installation, request, saved.length) === saved.prefix
}

/** At most one idle child per adapter. Taking it transfers exclusive ownership to one request. */
export class CodexThreads {
  private idle: Continuation | undefined
  private readonly closing = new Set<Promise<void>>()
  private disposed = false
  private generation = 0

  constructor(private readonly ctx: Context, private readonly idleMs: number) {}

  /** A stale in-flight request cannot repopulate the cache after a disconnect. */
  get epoch(): number { return this.generation }

  /**
   * Consume a matching idle thread or close it before starting a new one.
   * @param installation - Identity of the executable selected for this call.
   * @param request - Current agent request including the tool replies.
   * @returns The exclusively owned connection and its matched prefix, or undefined for a new thread.
   */
  async take(installation: string, request: GenerateOptions): Promise<Continuation | undefined> {
    const saved = this.idle
    if (!saved) return
    this.idle = undefined
    saved.detach()
    let accepted = false
    try {
      accepted = matches(saved, installation, request)
      if (accepted) return saved
    } finally {
      if (!accepted) await saved.server.close()
    }
  }

  /**
   * Retain an answered tool request until its results arrive or the turn expires.
   * @param epoch - Adapter generation at dispatch.
   * @param server - Process and temporary directory to retain.
   * @param installation - Identity of the executable that answered.
   * @param request - Full request logged by the agent.
   * @param threadId - Ephemeral thread on the running process.
   * @param account - Digest of the account response at dispatch.
   * @param answer - Blocks emitted to the agent.
   * @returns Whether the slot took ownership. The caller closes the process on false.
   */
  park(
    epoch: number, server: Connection, installation: string, request: GenerateOptions,
    threadId: string, account: string, answer: ContentBlock[],
  ): boolean {
    const { sessionId, signal } = request
    if (!this.idleMs || this.disposed || this.idle || epoch !== this.generation || !isAgentLoopRequest(request)
      || !sessionId || !signal || signal.aborted || auxiliary(request)) return false
    const toolCallIds = answer.flatMap(block => block.type === 'tool-call' ? [block.id] : [])
    if (!toolCallIds.length) return false
    const hash = prefix(installation, request, request.messages.length, answer)
    const expire = () => { if (this.idle?.server === server) this.clear() }
    const timeout = setTimeout(expire, this.idleMs)
    timeout.unref()
    signal.addEventListener('abort', expire, { once: true })
    this.idle = {
      server, account, threadId, sessionId, signal, toolCallIds, prefix: hash, length: request.messages.length + 1,
      detach() {
        clearTimeout(timeout)
        signal.removeEventListener('abort', expire)
      },
    }
    return true
  }

  /**
   * Close an idle connection after a turn or invalidate all pending continuations.
   * @param sessionId - Ended session. Omit to invalidate the entire adapter generation.
   */
  clear(sessionId?: GenerateOptions['sessionId']): void {
    if (sessionId === undefined) this.generation++
    const saved = this.idle
    if (!saved || (sessionId !== undefined && sessionId !== saved.sessionId)) return
    this.idle = undefined
    saved.detach()
    const closing = saved.server.close().catch((error: unknown) => { this.ctx.logger.error(error) })
    this.closing.add(closing)
    void closing.then(() => this.closing.delete(closing))
  }

  /** Prevent new transfers and wait for every idle process to exit and release its directory. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.clear()
    await Promise.all(this.closing)
  }
}
