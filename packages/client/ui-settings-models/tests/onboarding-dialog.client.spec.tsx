// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
/** First-run DeepSeek prompt behavior over the shared Models join. */
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { allowAllAccess, bindSnapshotSelector, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { DeepSeekOnboardingDialog } from '../src/client/DeepSeekOnboardingDialog.tsx'
import type { DeepSeekOnboardingDialogProps } from '../src/client/DeepSeekOnboardingDialog.tsx'
import { SettingsDescribeMirror } from '@deepseek-ai/dsh-client-ui-settings/src/client/settings-mirror.ts'
import { ModelsSettingsStore } from '../src/client/store.ts'
import { createModelsOperations } from '../src/client/operations.ts'
import { en } from '../src/client/locales.ts'
import { settingsSchema } from './settings-schema.client.ts'

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

afterEach(() => {
  cleanup()
  document.getElementById('root')?.remove()
})

/** Credentials answers over the Remote carrier, which has no envelope. */
function remoteOk<T>(value: T) {
  return { ok: true as const, value }
}
function remoteFail(message: string) {
  return { ok: false as const, error: new RemoteError('gateway/internal', message, {}) }
}

const DeepSeekConfig = Schema.object({
  apiKeyEnv: Schema.string().role('credential-ref'),
  baseURL: Schema.string().pattern(/^https:\/\//),
  reasoningEffort: Schema.union(['off', 'low', 'high', 'max']),
  defaultContextWindow: Schema.number().step(1).min(1),
  models: Schema.array(Schema.object({
    id: Schema.string().required(),
    name: Schema.string(),
    description: Schema.string(),
    contextWindow: Schema.number().step(1).min(1),
  })),
})

type AttentionSnapshot = Parameters<Parameters<DeepSeekOnboardingDialogProps['useSessionStatus']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: DeepSeekOnboardingDialogProps['useSessionStatus'] = selector => selector(noAttention)

function deepSeekNamespace(apiKeyEnv: string | null): SettingsNamespaceView {
  const value = apiKeyEnv === null ? {} : { apiKeyEnv }
  return {
    ns: 'llm-deepseek',
    schema: JSON.parse(JSON.stringify(DeepSeekConfig.toJSON())) as JsonValue,
    value,
    base: value,
    user: {},
    autoGenerate: true, applies: 'live',
    secrets: [],
    revision: 0,
  }
}

function harness(options: {
  sharedSetup?: boolean
  savedModel?: string
  cliEnabled?: boolean
  interrupted?: boolean
  refuseDefault?: boolean
  skipped?: boolean
  provider?: boolean
  providerSettingsNs?: string
  providerActive?: boolean
  settingsNamespace?: boolean
  apiKeyEnv?: string | null
  configured?: () => boolean
  credential?: { source?: string; writable: boolean }
  describeFailure?: string
  settingsWritable?: boolean
  providersFailure?: string
  setFailure?: string
  automatic?: boolean
} = {}) {
  if (document.getElementById('root') === null) {
    const appRoot = document.createElement('div')
    appRoot.id = 'root'
    document.body.append(appRoot)
  }
  let fileConfigured = false
  const configured = options.configured ?? (() => fileConfigured)
  const apiKeyEnv = options.apiKeyEnv === undefined ? 'DEEPSEEK_API_KEY' : options.apiKeyEnv
  const mutate = vi.fn(async (ns: string) => {
    if (ns === 'agent-default-model' && options.refuseDefault) return remoteFail('default write refused')
    return remoteOk(deepSeekNamespace(apiKeyEnv))
  })
  const set = vi.fn((_ref: string, _value: string) => {
    if (options.setFailure !== undefined) return Promise.resolve(remoteFail(options.setFailure))
    fileConfigured = true
    return Promise.resolve(remoteOk(undefined))
  })
  const discoverModels = vi.fn(async (_namespace: string, request: { provider?: string }) => remoteOk(
    request.provider === 'installed' ? [{ id: 'host', name: 'host-test' }, { id: 'codex-cli/test', name: 'Codex · local' }, { id: 'demo', name: 'Demo' }]
      : [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second' }],
  ))
  const face = {
    llm: {
      listProviders: () => {
        if (options.providersFailure !== undefined) return Promise.resolve(remoteFail(options.providersFailure))
        return Promise.resolve(remoteOk(
          options.provider === false || options.providerActive === false
            ? []
            : [{ id: 'deepseek-official', name: 'DeepSeek' }, ...options.cliEnabled ? [{ id: 'codex-cli', name: 'Codex CLI' }] : []],
        ))
      },
      listConfigurableProviders: () => Promise.resolve(remoteOk(
        options.provider === false
          ? []
          : [{
            provider: 'deepseek-official',
            displayName: 'DeepSeek',
            settingsNs: options.providerSettingsNs ?? 'llm-deepseek',
            settingsPath: [],
          }],
      )),
      discoverModels,
    },
    settings: {
      describe: () => Promise.resolve(remoteOk({
        writable: options.settingsWritable ?? true,
        hasDocument: false,
        namespaces: options.settingsNamespace === false ? [] : [deepSeekNamespace(apiKeyEnv), ...options.sharedSetup ? [
          { ...deepSeekNamespace(null), ns: 'seek-cli', value: {
            enabled: options.cliEnabled === true, skipSetup: options.skipped === true,
            ...options.interrupted ? { installation: 'codex-cli/test', preferredModel: 'second' } : {},
          } },
          { ...deepSeekNamespace(null), ns: 'agent-default-model', value: { provider: options.savedModel ? 'codex-cli' : 'deepseek-official', model: options.savedModel ?? 'flash' } },
        ] : []],
      })),
      mutate,
    },
    credentials: {
      describe: () => options.describeFailure === undefined
        ? Promise.resolve(remoteOk({
          DEEPSEEK_API_KEY: {
            configured: configured(),
            ...configured() && options.credential?.source !== undefined
              ? { source: options.credential.source }
              : {},
            writable: options.credential?.writable ?? true,
          },
        }))
        : Promise.resolve(remoteFail(options.describeFailure)),
      set,
    },
  }
  // The page plugin's context, scripted down to the namespaces it reaches.
  const ctx = { remote: { ...face, models: {
    catalog: async () => remoteOk({ groups: [
      { id: 'deepseek-official', models: [{ id: 'flash' }] },
      { id: 'codex-cli', models: [{ id: 'second' }] },
    ] }),
    initializeDefaultModel: async () => ({ ok: true, value: undefined }) } } } as never
  const operations = createModelsOperations(ctx)
  const controller = new ModelsSettingsStore(ctx, settingsSchema, new SettingsDescribeMirror(ctx))
  const openSection = vi.fn()
  const complete = vi.fn()
  const unusedHook = (() => { throw new Error('unused standard hook') }) as never
  const automatic = createSnapshotStore(options.automatic ?? true)
  const props: DeepSeekOnboardingDialogProps = {
    stepId: 'deepseek-official',
    complete,
    openSection,
    renderSlot: (_name, _props, options) => options?.fallback,
    useSessions: unusedHook,
    useSessionStatus,
    usePanelInfo, useSessionRetainInfo: () => undefined, useResource,
    useWorkspaces: unusedHook,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks(), ...themeHooks(),
    controller,
    useModels: bindSnapshotSelector(controller.store),
    useAutomatic: bindSnapshotSelector(automatic),
    operations,
    schema: settingsSchema,
    t: key => en[key],
  }
  return {
    automatic, controller, complete, openSection, props, mutate, set, discoverModels,
    configure: () => { fileConfigured = true },
  }
}

describe('Seek connection chooser', () => {
  it('scans without selecting a model, then persists a confirmed CLI and model without a key', async () => {
    const h = harness({ sharedSetup: true })
    render(<DeepSeekOnboardingDialog {...h.props} />)
    const codex = await screen.findByRole('button', { name: 'Codex · local' })
    expect(screen.getByRole('button', { name: /Demo/ }).hasAttribute('disabled')).toBe(true)
    expect(h.discoverModels).toHaveBeenCalledTimes(1)
    expect(h.discoverModels).toHaveBeenCalledWith('seek-cli', { provider: 'installed' })
    expect(h.mutate).not.toHaveBeenCalled()
    fireEvent.click(codex)
    const select = await screen.findByRole('combobox', { name: en.models })
    expect(screen.getByText('Codex · local')).toBeTruthy()
    expect(screen.queryByText('codex-cli')).toBeNull()
    expect(h.mutate).not.toHaveBeenCalled()
    expect(h.discoverModels).toHaveBeenLastCalledWith('seek-cli', { provider: 'codex-cli/test' })
    fireEvent.change(select, { target: { value: 'second' } })
    fireEvent.click(screen.getByRole('button', { name: en.welcomeContinue }))
    await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
    expect(h.mutate).toHaveBeenNthCalledWith(1, 'seek-cli', [
      { op: 'set', path: ['enabled'], value: true },
      { op: 'set', path: ['installation'], value: 'codex-cli/test' },
      { op: 'set', path: ['preferredModel'], value: 'second' },
      { op: 'set', path: ['skipSetup'], value: false },
    ], 0, { ns: 'agent-default-model', revision: 0 })
    expect(h.mutate).toHaveBeenNthCalledWith(2, 'agent-default-model', [
      { op: 'set', path: ['provider'], value: 'codex-cli' },
      { op: 'set', path: ['model'], value: 'second' },
      { op: 'set', path: ['selected'], value: true },
      { op: 'unset', path: ['reasoningEffort'] },
    ], 0, { ns: 'seek-cli', revision: 0 })
    expect(h.set).not.toHaveBeenCalled()
  })

  it('keeps the chosen model on a refused default write and resumes it after restart', async () => {
    const h = harness({ sharedSetup: true, refuseDefault: true })
    const view = render(<DeepSeekOnboardingDialog {...h.props} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Codex · local' }))
    fireEvent.change(await screen.findByLabelText(en.models), { target: { value: 'second' } })
    fireEvent.click(screen.getByText(en.welcomeContinue))
    expect((await screen.findByRole('alert')).textContent).toBe('default write refused')
    expect(screen.getByLabelText<HTMLSelectElement>(en.models).value).toBe('second')
    expect(h.complete).not.toHaveBeenCalled()
    view.unmount()
    const restarted = harness({ sharedSetup: true, cliEnabled: true, interrupted: true })
    render(<DeepSeekOnboardingDialog {...restarted.props} />)
    expect((await screen.findByLabelText<HTMLSelectElement>(en.models)).value).toBe('second')
    expect(restarted.mutate).not.toHaveBeenCalled()
    expect(restarted.complete).not.toHaveBeenCalled()
  })

  it.each(['success', 'failure'])('ignores late %s after switching away from a connecting installation', async (outcome) => {
    const h = harness({ sharedSetup: true })
    render(<DeepSeekOnboardingDialog {...h.props} />)
    const button = await screen.findByRole('button', { name: 'Codex · local' })
    const delayed = Promise.withResolvers<Awaited<ReturnType<typeof h.discoverModels>>>()
    h.discoverModels.mockImplementationOnce(() => delayed.promise)
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('button', { name: en.rescan }))
    await waitFor(() => { expect(h.discoverModels).toHaveBeenCalledTimes(3) })
    fireEvent.click(button)
    const model = await screen.findByLabelText<HTMLSelectElement>(en.models)
    fireEvent.change(model, { target: { value: 'second' } })
    model.focus()
    await act(async () => {
      if (outcome === 'success') delayed.resolve(remoteOk([{ id: 'stale', name: 'Stale' }]))
      else delayed.reject(new Error('stale diagnostic'))
      await delayed.promise.catch(() => undefined)
    })
    expect(document.activeElement).toBe(model)
    expect(model.value).toBe('second')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(h.mutate).not.toHaveBeenCalled()
  })

  it('requires the exact saved model and offers setup even if the key store is read-only', async () => {
    const h = harness({ sharedSetup: true, cliEnabled: true, savedModel: 'delisted', credential: { writable: false } })
    const view = render(<DeepSeekOnboardingDialog {...h.props} />)
    expect(await screen.findByRole('button', { name: 'Codex · local' })).toBeTruthy()
    expect(h.complete).not.toHaveBeenCalled()
    view.unmount()
    const working = harness({ sharedSetup: true, cliEnabled: true, savedModel: 'second', credential: { writable: false } })
    render(<DeepSeekOnboardingDialog {...working.props} />)
    await waitFor(() => { expect(working.complete).toHaveBeenCalledOnce() })
    expect(working.discoverModels).not.toHaveBeenCalled()
  })

  it('saves Skip alone, then resumes a skipped profile without scanning', async () => {
    const h = harness({ sharedSetup: true })
    const view = render(<DeepSeekOnboardingDialog {...h.props} />)
    fireEvent.click(await screen.findByRole('button', { name: en.setupLater }))
    await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
    expect(h.mutate).toHaveBeenCalledWith('seek-cli', [{ op: 'set', path: ['skipSetup'], value: true }], 0)
    expect(h.set).not.toHaveBeenCalled()
    view.unmount()
    const again = harness({ sharedSetup: true, skipped: true })
    render(<DeepSeekOnboardingDialog {...again.props} />)
    await waitFor(() => { expect(again.complete).toHaveBeenCalledOnce() })
    expect(again.discoverModels).not.toHaveBeenCalled()
  })

  it('keeps a working provider without probing a CLI', async () => {
    const h = harness({ sharedSetup: true, configured: () => true })
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
    expect(h.discoverModels).not.toHaveBeenCalled()
    expect(h.mutate).not.toHaveBeenCalled()
  })
})

describe('DeepSeekOnboardingDialog', () => {
  it('renders when the shell root is absent', async () => {
    const h = harness()
    document.getElementById('root')!.remove()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    expect(await screen.findByRole('dialog', { name: en.onboardingTitle })).toBeTruthy()
  })

  it('loads a credential-only modal, inerts the product, and focuses the key', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    expect(await screen.findByRole('dialog', { name: en.onboardingTitle })).toBeTruthy()
    expect(document.getElementById('root')?.inert).toBe(true)
    expect(screen.getByText(en.onboardingDescription)).toBeTruthy()
    const key = screen.getByLabelText<HTMLInputElement>(en.keyInput)
    await waitFor(() => { expect(document.activeElement).toBe(key) })
    expect(screen.queryByText(en.customized)).toBeNull()
  })

  it('cannot be dismissed implicitly and restores the previous inert state', async () => {
    const h = harness()
    const appRoot = document.getElementById('root')!
    appRoot.inert = true
    const view = render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')

    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(document.querySelector('[class*="mask"]')!)
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(h.complete).not.toHaveBeenCalled()

    view.unmount()
    expect(appRoot.inert).toBe(true)
  })

  it('requires a non-blank key before Save and continue is available', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    const save = screen.getByRole<HTMLButtonElement>('button', { name: en.onboardingSave })
    expect(save.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: '   ' } })
    expect(save.disabled).toBe(true)
    expect(screen.getByText(en.keyRequired)).toBeTruthy()
    expect(h.set).not.toHaveBeenCalled()
  })

  it('keeps the modal open and reports a refused credential write', async () => {
    for (const [options, message] of [
      [{ setFailure: 'credential was rejected' }, 'credential was rejected'],
    ] as const) {
      const h = harness(options)
      const view = render(<DeepSeekOnboardingDialog {...h.props} />)
      await screen.findByRole('dialog')
      fireEvent.change(screen.getByLabelText(en.keyInput), { target: { value: 'sk-live' } })
      fireEvent.click(screen.getByRole('button', { name: en.onboardingSave }))
      expect(await screen.findByText(message)).toBeTruthy()
      expect(screen.getByRole('dialog')).toBeTruthy()
      expect(screen.getByRole<HTMLButtonElement>('button', { name: en.onboardingSave }).disabled).toBe(false)
      expect(h.complete).not.toHaveBeenCalled()
      expect(h.mutate).not.toHaveBeenCalled()
      view.unmount()
    }
  })

  it('allows configure-later dismissal without opening settings', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: en.onboardingLater }))
    expect(h.complete).toHaveBeenCalledOnce()
    expect(h.openSection).not.toHaveBeenCalled()
    expect(h.set).not.toHaveBeenCalled()
    expect(h.mutate).not.toHaveBeenCalled()
  })

  it('does not block the product when DeepSeek setup is unavailable', async () => {
    for (const h of [
      harness({ describeFailure: 'credentials service is absent' }),
      harness({ credential: { writable: false } }),
      harness({ settingsWritable: false }),
      harness({ providersFailure: 'the provider directory is unavailable' }),
      harness({ providerActive: false }),
      harness({ settingsNamespace: false }),
      harness({ apiKeyEnv: null }),
    ]) {
      const view = render(<DeepSeekOnboardingDialog {...h.props} />)
      await act(async () => { await h.controller.load() })
      expect(screen.queryByRole('dialog')).toBeNull()
      await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
      expect(h.openSection).not.toHaveBeenCalled()
      view.unmount()
    }
  })

  it('skips an absent adapter and an already-configured environment credential', async () => {
    for (const h of [
      harness({ provider: false }),
      harness({ providerSettingsNs: '' }),
      harness({ configured: () => true, credential: { source: 'env', writable: false } }),
    ]) {
      const view = render(<DeepSeekOnboardingDialog {...h.props} />)
      await act(async () => { await h.controller.load() })
      expect(screen.queryByRole('dialog')).toBeNull()
      await waitFor(() => { expect(h.complete).toHaveBeenCalledOnce() })
      view.unmount()
    }
  })

  it('closes when an external credential invalidation refreshes the shared join', async () => {
    const h = harness()
    render(<DeepSeekOnboardingDialog {...h.props} />)
    await screen.findByRole('dialog')
    h.configure()
    await act(async () => { await h.controller.load() })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(h.complete).toHaveBeenCalledOnce()
  })
})

it('offers account choice before reusing the existing API key editor', async () => {
  const h = harness()
  h.props.renderSlot = (_name, owner: unknown) => <button onClick={(owner as { useApiKey: () => void }).useApiKey}>Choose API key</button>
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await waitFor(() => { expect(screen.getByRole('button', { name: 'Choose API key' })).toBeTruthy() })
  fireEvent.click(screen.getByRole('button', { name: 'Choose API key' }))
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(h.complete).not.toHaveBeenCalled()
})
it('explicit account-menu setup reuses the editor without another login choice', async () => {
  const h = harness({ configured: () => true })
  h.props.explicit = true
  const choice = vi.fn()
  h.props.renderSlot = (_name, _owner, options) => { choice(); return options?.fallback }
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await waitFor(() => { expect(screen.getByRole('dialog')).toBeTruthy() })
  expect(choice).not.toHaveBeenCalled()
  expect(h.complete).not.toHaveBeenCalled()
})

it('keeps an open step after automatic onboarding turns off', async () => {
  const h = harness()
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await waitFor(() => { expect(screen.getByRole('dialog')).toBeTruthy() })
  act(() => { h.automatic.set(false) })
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(h.complete).not.toHaveBeenCalled()
})

it('completes without loading when automatic onboarding is off at mount', () => {
  const h = harness({ automatic: false })
  const load = vi.spyOn(h.controller, 'load')
  const { container } = render(<DeepSeekOnboardingDialog {...h.props} />)
  expect(container.innerHTML).toBe('')
  expect(h.complete).toHaveBeenCalled()
  expect(load).not.toHaveBeenCalled()
})

it('keeps explicit API key setup available when automatic onboarding is disabled', async () => {
  const h = harness({ automatic: false })
  h.props.explicit = true
  render(<DeepSeekOnboardingDialog {...h.props} />)
  await waitFor(() => { expect(screen.getByRole('dialog')).toBeTruthy() })
  expect(h.complete).not.toHaveBeenCalled()
})
