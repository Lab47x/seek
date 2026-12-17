/** Synthetic endpoint and key markers never enter diagnostics or unintended requests. */
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { assertServiceable } from '../src/config.ts'
import { discoverModels } from '../src/discovery.ts'

afterEach(() => { vi.unstubAllGlobals() })

it.each(['https://user:URL_PASSWORD@destination.example/v1', 'http://destination.example/v1',
  'https://destination.example/v1?api_key=URL_PASSWORD'])('rejects credential-bearing or cleartext endpoints before I/O', async (baseURL) => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(() => {
    assertServiceable({ providers: { test: {
      baseURL, api: 'openai-completions', models: [{ id: 'example' }],
    } } })
  }).toThrow('API key field')
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerModelDiscovery('test', request => discoverModels(request))
  const failure: unknown = await ctx.llm.remoteDiscoverModels('test',
    { baseURL, apiKey: 'KEY_MARKER' }, AbortSignal.timeout(1000)).catch((error: unknown) => error)
  expect(failure).toMatchObject({ code: 'llm/model-discovery-rejected', details: { settingsNs: 'test' } })
  expect(String(failure) + JSON.stringify(failure)).not.toMatch(/URL_PASSWORD|KEY_MARKER/)
  expect(fetch).not.toHaveBeenCalled()
})

it('only forwards saved credentials and deployment headers to the saved endpoint', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('[]', { status: 401 }))
  vi.stubGlobal('fetch', fetch)
  const saved = {
    baseURL: 'https://approved.example/v1',
    headers: { 'x-deployment': 'HEADER_MARKER' },
    resolveApiKey: vi.fn(async () => 'KEY_MARKER'),
  }
  await expect(discoverModels({ baseURL: 'https://other.example/PATH_MARKER' }, () => saved))
    .rejects.toThrow('401')
  expect(saved.resolveApiKey).not.toHaveBeenCalled()
  const first = new Headers(fetch.mock.calls[0]![1].headers)
  expect(first.has('authorization')).toBe(false)
  expect(first.has('x-deployment')).toBe(false)
  const failure: unknown = await discoverModels({ baseURL: saved.baseURL }, () => saved).catch((error: unknown) => error)
  expect(String(failure) + JSON.stringify(failure)).not.toMatch(/KEY_MARKER|HEADER_MARKER|approved\.example/)
  const approved = fetch.mock.calls[1]!
  expect(approved[0]).toBe('https://approved.example/v1/models')
  expect(approved[1].redirect).toBe('error')
  const headers = new Headers(approved[1].headers)
  expect(headers.get('authorization')).toBe('Bearer KEY_MARKER')
  expect(headers.get('x-deployment')).toBe('HEADER_MARKER')
})
