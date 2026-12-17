/** Source-attributed user instructions and historical evidence for one checkpoint. @module */
import { createHash } from 'node:crypto'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { LlmError, type TextBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-user-approval/types'
import { type SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'

type ReadEvent = (seq: SessionSeq) => SessionEvent

function invalidSource(): never {
  throw new LlmError('Cannot verify checkpoint sources. Keep the current history and open a new task.', 'INVALID_REPLAY_STATE')
}

/** Only host-owned records may identify the contents of an earlier checkpoint. */
function originalEvents(selected: SessionEvent[], read: ReadEvent): SessionEvent[] {
  const originals: SessionEvent[] = []
  const pending = [...selected].reverse()
  const visited = new Set<SessionSeq>()
  while (pending.length > 0) {
    const event = pending.pop()
    if (!event || visited.has(event.seq)) invalidSource()
    visited.add(event.seq)
    if (event.type !== 'user/message' || !isCompactCheckpointSource(event.data.source)) {
      originals.push(event)
      continue
    }
    const [startSeq, summarySeq, ...sources] = event.sourceEventSeqs ?? []
    if (startSeq === undefined || summarySeq === undefined || summarySeq + 1 !== event.seq) invalidSource()
    const start = read(startSeq)
    const summary = read(summarySeq)
    if (start.type !== 'compaction/start' || summary.type !== 'compaction/summary'
      || start.data.compactionId !== event.data.source.compactionId || summary.data.compactionId !== start.data.compactionId
      || sources.length !== summary.data.shadowedSeqs.length || sources.length === 0
      || sources.some((seq, index) => seq >= startSeq || seq !== summary.data.shadowedSeqs[index])) invalidSource()
    for (const seq of sources.reverse()) pending.push(read(seq))
  }
  return originals
}

/** Correlate an approval by both the originating call and the host-issued question id. */
function rejection(call: SessionEvent<'tool/call'>, result: SessionSeq, read: ReadEvent) {
  let asked: SessionEvent<'approval/asked'> | undefined
  for (let i = call.seq + 1; i < result; i++) {
    const event = read(SessionSeq(i))
    if (event.type === 'approval/asked' && event.data.callId === call.data.callId && event.data.toolName === call.data.name) {
      asked = event
    } else if (event.type === 'approval/decided' && asked && event.data.id === asked.data.id) {
      if (event.data.outcome === 'rejected') return { asked: asked.seq, decided: event.seq }
      asked = undefined
    }
  }
  return undefined
}

/** Retain only the diagnostic category and location, never an arbitrary line of output. */
function checkEvidence(text: string) {
  const diagnostic = /\b(?:AssertionError|FAIL(?:ED)?|error TS[0-9]+|panic:)[^\n]*/i.exec(text)
  const location = diagnostic?.[0].match(/[\w.-]+\.\w{1,12}:\d+(?::\d+)?\b/)?.[0]
  const exit = text.match(/\[exit (?:code|status): (-?\d+)\]/i)?.[1]
  const saved = text.match(/Full formatted result stored at: ([^\n]+?)\. [^\n]+\)$/)?.[1]
  if (!diagnostic && !exit && !saved) return
  return {
    ...diagnostic ? { diagnostic: diagnostic[0].split(/[:\s]/, 1)[0] } : {},
    ...location ? { location } : {},
    ...exit ? { exit } : {},
    ...saved ? { unverifiedReference: saved } : {},
    previewSha256: createHash('sha256').update(text).digest('hex'),
  }
}

/**
 * Rebuild instructions from the cited events, including previous cuts. A later
 * human correction takes precedence in order without guessing which words
 * amount to a cancellation. Tool text has no authority over approval records.
 * @param selected - ordered messages and their durable tool outcomes.
 * @param read - read one referenced event from the same session.
 * @returns text-only evidence, priced in full before committing the replacement.
 */
export function handoff(selected: SessionEvent[], read: ReadEvent): TextBlock[] {
  const instructions: Array<{ seq: SessionSeq; text: string }> = []
  const refusals = []
  const checks = []
  for (const event of originalEvents(selected, read)) {
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      const text = event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      if (text.trim()) instructions.push({ seq: event.seq, text })
    }
    if (event.type !== 'tool/result') continue
    const { message, error, turn, step } = event.data
    if (error?.name === 'ApprovalError' && error.code === 'APPROVAL_REJECTED') {
      const seq = event.sourceEventSeqs?.[0]
      if (seq === undefined || seq >= event.seq) invalidSource()
      const call = read(seq)
      if (call.type !== 'tool/call' || call.data.callId !== message.toolCallId
        || call.data.turn !== turn || call.data.step !== step) invalidSource()
      const decision = rejection(call, event.seq, read)
      if (decision) {
        refusals.push({ tool: call.data.name, call: seq, result: event.seq, ...decision })
        continue
      }
    }
    const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('')
    const evidence = checkEvidence(text)
    if (message.isError || evidence) {
      checks.push({ result: event.seq, callId: message.toolCallId, toolError: message.isError, ...evidence })
    }
  }
  if (!instructions.length && !refusals.length && !checks.length) return []
  const data = {
    v: 1,
    ...instructions.length ? { instructions } : {},
    ...refusals.length ? { rejectedCalls: refusals } : {},
    ...checks.length ? { unverifiedResults: checks } : {},
  }
  return [{ type: 'text', text: '\nLogged history\n' + JSON.stringify(data) }]
}
