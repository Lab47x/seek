/**
 * Token-budgeted tool content with recoverable text and image addresses.
 * Post-execute policies settle before retention; canonical program values
 * remain intact. Unavailable recovery storage leaves a bounded
 * preview and an explicit warning in the model-facing result.
 * @module @deepseek-ai/dsh-spill-policy
 */
import type {} from '@deepseek-ai/dsh-tool-registry-ptc'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage, resolveImageAttachmentAccess, HarnessError, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, ImageBlock, LlmImageRequestPrice, ToolCallId } from '@deepseek-ai/dsh-llm'
import { estimateContent, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
import type { ToolExecutionInput } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-fs'
import type { SpillPolicyExec } from './types.ts'
import { formatSpillNotice, hasSpillNotice } from './notice.ts'
import { retainContent } from './retention.ts'
import type { RetainableBlock } from './retention.ts'

export type { SpillPolicyExec } from './types.ts'

/** Optional result-retention budget. */
export interface Config {
  /** Maximum estimated tokens in a retained result, including image descriptors and omission notices. Omitted disables retention. */
  maxInlineTokens?: number
  /** Shared root batch cap, divided evenly before dispatch. Defaults to maxInlineTokens. */
  maxBatchTokens?: number
}

/** Cordis plugin identity. */
export const name = 'spill-policy'
/** Tools own both model-facing results and PTC dispatch logs. */
export const inject = ['tools']
export const Config: z<Config> = z.object({ maxInlineTokens: z.number(), maxBatchTokens: z.number() })

/** Narrow the model's ordered content without rewriting unsupported blocks. */
function retainable(content: readonly ContentBlock[]): content is RetainableBlock[] {
  return content.every(block => block.type === 'text' || block.type === 'image')
}

function invalidConfig(message: string): HarnessError {
  return new HarnessError(message, 'SPILL_INVALID_CONFIG')
}

const GAP = { type: 'text', text: '\n\n[...]\n\n' } as const
const OMITTED = { type: 'text', text: '[Output omitted]' } as const
const noticeCost = estimateContent([OMITTED])

/** Keep a diagnostic even when it occurs in the discarded middle of a long log. */
function failureExcerpt(content: readonly ContentBlock[], budget: number): RetainableBlock[] {
  for (const block of content) {
    if (block.type !== 'text') continue
    const match = /(?:^|\n)[^\n]*?\b(?:AssertionError|FAIL(?:ED)?|error TS[0-9]+|panic:)\b/i.exec(block.text)
    if (match === null) continue
    const code = match[0].trim().match(/\b(?:AssertionError|FAIL(?:ED)?|error TS[0-9]+|panic:)/i)?.[0]
    const end = block.text.indexOf('\n', match.index + match[0].length)
    const line = block.text.slice(match.index, end < 0 ? undefined : end)
    const location = line.match(/[\w.-]+\.\w{1,12}:\d+(?::\d+)?\b/)?.[0]
    const status = block.text.match(/\[exit (?:code|status): -?\d+\]/i)?.[0]
    const text = [code, location, status].filter(Boolean).join(' ')
    const excerpt = [{ type: 'text' as const, text: `Diagnostic: ${text}\n` }]
    if (estimateContent(excerpt) <= budget) return excerpt
  }
  return []
}

/** A failed save must never put an oversized result back into the model input. */
function boundedPreview(content: readonly ContentBlock[], budget: number, message: string): ContentBlock[] {
  const notice = [{ type: 'text' as const, text: `\n[${message}]\n` }]
  if (estimateContent(notice) > budget) {
    return noticeCost <= budget ? [OMITTED] : []
  }
  const evidence = failureExcerpt(content, budget - estimateContent(notice))
  const remaining = budget - estimateContent(notice) - estimateContent(evidence)
  if (remaining < 0) return notice
  const text = content.filter(block => block.type === 'text')
  const { head, tail } = retainContent(text, remaining, block => estimateContent([block]))
  return [...head, ...notice, ...evidence, ...tail]
}

/**
 * Mount token retention for finalized tool results and PTC log copies.
 * @param ctx - tool registry and optional pricing, filesystem, attachment, and spill services.
 * @param config - maximum estimated result tokens; omission disables the plugin.
 */
export function apply(ctx: Context, config: Config): void {
  const cap = config.maxInlineTokens
  if (cap === undefined) {
    if (config.maxBatchTokens !== undefined) throw invalidConfig('spill-policy: maxBatchTokens requires maxInlineTokens')
    return
  }
  if (!Number.isSafeInteger(cap) || cap < 0) {
    throw invalidConfig(`spill-policy: maxInlineTokens must be a non-negative integer (got ${cap})`)
  }
  const batchCap = config.maxBatchTokens ?? cap
  if (!Number.isSafeInteger(batchCap) || batchCap < 0) {
    throw invalidConfig('spill-policy: maxBatchTokens must be a non-negative integer')
  }
  const inlineCap = cap

  /** Price actual request images and their accompanying descriptor text. */
  function pricing(exec: ToolExecutionInput, images: ImageBlock[]): (block: RetainableBlock) => number {
    const costs = new Map<ImageBlock, number>()
    if (images.length > 0) {
      const routed = exec.agent?.session.requestHeader()?.config
      const provider = routed?.provider ?? exec.agent?.options.provider
      const model = routed?.model ?? exec.agent?.options.model
      const calculator = provider === undefined || model === undefined
        ? undefined
        : ctx.get('llm')?.imageRequestPricing(provider, model)
      if (calculator === undefined) throw new Error('the current model has no image token calculator')
      const prices = calculator.priceImages(images)
      if (prices.length !== images.length) throw new Error('image token calculator returned an inconsistent occurrence count')
      for (const [index, image] of images.entries()) {
        const cost = prices[index] as LlmImageRequestPrice
        costs.set(image, cost.visualTokens + estimateContent([{ type: 'text', text: cost.text }]))
      }
    }
    return block => block.type === 'image' ? costs.get(block) as number : estimateContent([block])
  }

  /** Full ordered text with an execution-readable attachment path at each image position. */
  function fullText(content: RetainableBlock[]): string {
    return content.map((block) => {
      if (block.type === 'text') return block.text
      const attachments = ctx.get('attachments')
      const fs = ctx.get('fs')
      const access = attachments === undefined || fs === undefined ? undefined : resolveImageAttachmentAccess(
        attachments, path => fs.processPathFromHostPath(path), block.attachment)
      if (access === undefined) throw new Error(`image ${block.attachment.attachmentId} has no readable attachment path`)
      return `\n[Image: ${JSON.stringify(access.readonlyPath)}; ${block.attachment.mediaType}; ${block.attachment.width}x${block.attachment.height}. Use read_image to view it.]\n`
    }).join('')
  }

  /** Recoverably bound one display copy while preserving the canonical tool value. */
  async function bound(
    exec: ToolExecutionInput, content: ContentBlock[], toolName: string, callId: ToolCallId, label: 'result' | 'dispatch',
    maxTokens = inlineCap,
  ): Promise<ContentBlock[] | undefined> {
    if (!retainable(content)) {
      if (label === 'dispatch' || estimateContent(content) <= maxTokens) return undefined
      return boundedPreview(content, maxTokens, 'Mixed output omitted. Request a narrower result.')
    }
    try {
      const images = content.filter((block): block is ImageBlock => block.type === 'image')
      const price = pricing(exec, images)
      if (content.reduce((total, block) => total + price(block), 0) <= maxTokens) return undefined
      if (toolName === 'read') return boundedPreview(content, maxTokens, 'Read shortened. Request one line alone. If one line still exceeds the limit, inspect it with a bounded byte range in an authorized viewer.')
      const owner = (exec as SpillPolicyExec).agent?.session.header.id
      if (owner === undefined) throw new Error(`no session owner for ${toolName} ${label}`)
      const spillStore = ctx.get('spillStore')
      if (!spillStore?.supportsReferenceCheck) {
        throw new HarnessError('A store with reference checks is required.', 'SPILL_STORE_UNAVAILABLE')
      }
      const totalBytes = content.reduce((total, block) => total + (block.type === 'text' ? Buffer.byteLength(block.text, 'utf8') : 0), 0)
      const format = (ref: SpillRef, bytes: number, count: number): Extract<RetainableBlock, { type: 'text' }> => ({
        type: 'text', text: formatSpillNotice({ kind: 'exact', count: bytes }, ref, count),
      })
      const ref = await spillStore.saveText({
        owner: { sessionId: owner }, source: { kind: 'tool', toolName, callId, label },
        suggestedName: `${toolName}.txt`, content: fullText(content),
        checkReference(candidate) {
          if (price(format(candidate, totalBytes, images.length)) > maxTokens) {
            throw new HarnessError('Reference does not fit.', 'SPILL_REFERENCE_LIMIT')
          }
        },
      })
      const notice = (bytes: number, count: number) => format(ref, bytes, count)
      const worstNotice = notice(totalBytes, images.length)
      const framing = price(GAP) + price({ type: 'text', text: `\n\n${worstNotice.text}` })
      const evidence = failureExcerpt(content, maxTokens - framing)
      const reserved = framing + estimateContent(evidence)
      const retained = retainContent(content, Math.max(0, maxTokens - reserved), price)
      const footer = notice(retained.omittedBytes, retained.omittedImages)
      const result = retained.head.length + retained.tail.length + evidence.length === 0
        ? [footer]
        : [...retained.head, GAP, ...evidence, ...retained.tail, { type: 'text' as const, text: `\n\n${footer.text}` }]
      // Adjacent text has one framing cost on the wire and in the spill preview.
      const merged: ContentBlock[] = []
      for (const block of result) {
        const previous = merged.at(-1)
        if (block.type === 'text' && previous?.type === 'text') previous.text += block.text
        else merged.push(block.type === 'text' ? { ...block } : block)
      }
      return merged
    } catch (error: unknown) {
      const insufficient = error instanceof HarnessError && error.code === 'SPILL_REFERENCE_LIMIT'
      ctx.logger.warn(insufficient
        ? 'spill-policy: reference exceeds the available space. Increase the output limit.'
        : 'spill-policy: full output could not be saved. Check storage and permissions.')
      if (label === 'dispatch' || (exec.agent === undefined && exec.batchSize === undefined)) return undefined
      return boundedPreview(content, maxTokens, 'Full output unavailable. Inspect the result before retrying any action.')
    }
  }

  ctx.on('tools/result-content', async (exec, result, next) => {
    const visible = await next()
    const { content } = visible
    const hasImages = content.some(block => block.type === 'image')
    if (exec.parent !== undefined) {
      if (!hasImages) return visible
      const retained = await bound(exec, content, exec.name, exec.callId, 'dispatch')
      if (retained === undefined) return visible
      const additionalContexts = [...visible.additionalContexts ?? []]
      if (!result.isError && !retained.some(block => block.type === 'image')) {
        additionalContexts.push(createUserMessage({ content: retained, source: { kind: 'ptc-mode' } }))
      }
      return { content: retained, additionalContexts }
    }
    const share = Math.floor(batchCap / (exec.batchSize ?? 1))
    const framed = exec.batchSize === undefined ? share : share - ROLE_OVERHEAD
    const budget = Math.max(0, Math.min(inlineCap, framed))
    const contexts = (visible.additionalContexts ?? []).map((context) => {
      const [block] = context.content
      if (context.source.kind !== 'ptc-mode' || context.content.length !== 1
        || block?.type !== 'text' || !hasSpillNotice(block.text)) return context
      const start = block.text.lastIndexOf('\n\n(')
      if (start < 0) return context
      return { ...context, content: [{ type: 'text' as const, text: block.text.slice(start + 2) }] }
    })
    let cost = 0
    for (const context of contexts) {
      const images = context.content.filter(block => block.type === 'image')
      try {
        const price = pricing(exec, images)
        cost += ROLE_OVERHEAD
        for (const block of context.content) {
          cost += block.type === 'text' || block.type === 'image' ? price(block) : estimateContent([block])
        }
      } catch (_unpriced) {
        cost = Infinity
      }
    }
    if (cost > 0 && cost + noticeCost > budget) {
      ctx.logger.warn('spill-policy: accompanying context omitted. Reduce the batch size or increase the output limit.')
      return { content: boundedPreview(content, budget, 'Additional context omitted. Request a narrower result.') }
    }
    const retained = await bound(exec, content, exec.name, exec.callId, 'result', budget - cost)
    if (retained === undefined && contexts.every((item, index) => item === visible.additionalContexts?.[index])) return visible
    return { content: retained ?? content, ...contexts.length ? { additionalContexts: contexts } : {} }
  }, { prepend: true })

  ctx.on('llm/dispatch', async function* ({ options }, next) {
    if (isAgentLoopRequest(options)) {
      let count = 0
      let framing = 0
      let empty = false
      for (const message of options.messages) {
        if (message.role !== 'tool') {
          count = 0
          framing = 0
          empty = false
          continue
        }
        count++
        empty ||= message.content.length === 0
        framing += ROLE_OVERHEAD + estimateContent(message.content.filter(block => block.type !== 'image'))
        const cannotExplain = empty && (inlineCap < noticeCost || count * (ROLE_OVERHEAD + noticeCost) > batchCap)
        if (framing > batchCap || cannotExplain) {
          yield { type: 'finish', reason: { kind: 'error', failure: {
            code: 'TOOL_RESULT_LIMIT',
            message: 'Tool result framing exceeds the output limit. Increase the batch and inline limits before continuing.',
          } } }
          return
        }
      }
    }
    yield* next()
  }, { prepend: true })

  ctx.on('tools/ptc-dispatch-log', async (dispatch, next): Promise<ContentBlock[]> => {
    const content = await next()
    return await bound(dispatch.exec, content, dispatch.name, dispatch.subCallId, 'dispatch') ?? content
  }, { prepend: true })
}
