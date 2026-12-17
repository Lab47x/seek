/** Provider endpoints accepted by both profile resolution and draft discovery. */
import { LlmError } from '@deepseek-ai/dsh-llm'

/**
 * Reject embedded credentials and cleartext traffic outside a development loopback.
 * @param value - configured base URL, kept verbatim when valid.
 * @throws LlmError without reflecting the endpoint.
 */
export function assertEndpoint(value: string): void {
  const url = URL.parse(value)
  if (url && !url.username && !url.password && !url.hash
    && ![...url.searchParams.keys()].some(key => /^(?:api[-_]?key|key|access[-_]?token|token|password|secret)$/i.test(key))
    && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) return
  throw new LlmError('Use HTTPS or a local HTTP endpoint without credentials. Enter the key in the API key field.', 'INVALID_CONFIG')
}
