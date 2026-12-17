/** Shared Web and Desktop model setup, also available from Settings → Models. */
import { type MouseEvent, useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-api-remotes/client'
import { CustomProviderCard } from './CustomProviderCard.tsx'
import { ProviderEditor } from './ProviderEditor.tsx'
import { OnboardingModal } from './OnboardingModal.tsx'
import { PI_AI_ADAPTER_NS, PI_AI_PROFILE_PATH, protocolChoices, providerUsable, reasoningLevelChoices } from './store.ts'
import type { ModelsSettingsState, ModelsSettingsStore } from './store.ts'
import type { ModelsOperations } from './operations.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'
import css from './DeepSeekOnboardingDialog.module.css'

interface ConnectionProps {
  state: ModelsSettingsState
  controller: ModelsSettingsStore
  operations: ModelsOperations
  schema: SettingsSchemaOperations
  t: (key: keyof typeof en) => string
  complete: () => void
  signIn?: () => void
}

type Step = 'choose' | 'catalog' | 'custom' | 'model'
const route = 'codex-cli'
const namespace = 'seek-cli'

interface Choice {
  provider: string
  source: { ns: string; revision: number }
  destination: string
  defaultRevision: number
  installation?: string
  models: readonly LlmDiscoveredModel[]
}

function isCodex(id: string): boolean {
  return id.startsWith(route + '/')
}

/**
 * Collect a connection and save a specific model only after the user confirms the destination.
 * @param props - live settings, existing credential operations and enclosing dialog controls.
 * @returns the setup dialog.
 */
export function ConnectionChooser({ state, controller, operations, schema, t, complete, signIn }: ConnectionProps) {
  const [step, setStep] = useState<Step>('choose')
  const [busy, setBusy] = useState(false)
  const [scanning, setScanning] = useState(true)
  const [error, setError] = useState<string>()
  const [installed, setInstalled] = useState<readonly LlmDiscoveredModel[]>([])
  const [choice, setChoice] = useState<Choice>()
  const [editorBusy, setEditorBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [model, setModel] = useState('')
  const [catalogId, setCatalogId] = useState('')
  const attempt = useRef(0)
  const profile = state.namespaces.get(namespace)
  const defaults = state.namespaces.get('agent-default-model')
  const [openedAt] = useState(defaults?.revision)
  const piAi = state.namespaces.get(PI_AI_ADAPTER_NS)
  const catalog = state.rows.filter(row => row.entry.settingsNs === PI_AI_ADAPTER_NS && !row.entry.declared)
  const savedProviders = state.rows.filter(row => row.entry.settingsNs === PI_AI_ADAPTER_NS
    && row.entry.declared && providerUsable(row))
  const [resume] = useState(() => {
    if (!signIn || !profile || !defaults || schema.getPath(profile.value, ['enabled']) !== true) return
    const installation = schema.getPath(profile.value, ['installation'])
    const preferred = schema.getPath(profile.value, ['preferredModel'])
    const listed = state.rows.find(row => row.entry.provider === route)?.listedModels
    if (typeof installation !== 'string' || typeof preferred !== 'string' || !listed?.includes(preferred)) return
    return {
      installation, preferred, source: { ns: namespace, revision: profile.revision },
      defaultRevision: defaults.revision, models: listed.map(id => ({ id })),
    }
  })
  const selected = catalog.find(row => row.entry.provider === catalogId) ?? catalog[0]
  const navigate = useCallback((next: Step) => {
    ++attempt.current
    setStep(next)
    setError(undefined)
    setScanning(false)
    setBusy(false)
    setEditorBusy(false)
    setChoice(undefined)
  }, [])
  const scan = useCallback(async (initial = false) => {
    const id = ++attempt.current
    setScanning(true)
    setBusy(false)
    setError(undefined)
    try {
      const found = await operations.discoverModels(namespace, { provider: 'installed' })
      if (attempt.current !== id) return
      if (found.kind === 'refused') { setError(found.message); return }
      setInstalled(found.models)
      if (initial && resume) {
        const current = found.models.find(item => item.id === resume.installation)
        if (current) {
          setChoice({ ...resume, provider: route, destination: current.name ?? route })
          setModel(resume.preferred)
          setStep('model')
        }
      }
    } catch (_failed) {
      if (attempt.current === id) setError(t('connectionUnavailable'))
    } finally {
      if (attempt.current === id) setScanning(false)
    }
  }, [operations, resume, t])

  useEffect(() => {
    void scan(true)
    return () => { ++attempt.current }
  }, [scan])

  const showModels = useCallback(async (
    provider: string, source: Choice['source'], destination: string, installation?: string,
  ): Promise<void> => {
    const id = ++attempt.current
    setScanning(false)
    setBusy(true)
    setError(undefined)
    try {
      if (openedAt === undefined) { setError(t('readOnly')); return }
      const found = installation
        ? await operations.discoverModels(namespace, { provider: installation })
        : await controller.modelsFor(provider)
      if (attempt.current !== id) return
      if (found.kind === 'refused') { setError(found.message); return }
      const first = found.models[0]
      if (!first) { setError(t('connectionUnavailable')); return }
      setChoice({ provider, source, destination, defaultRevision: openedAt, models: found.models,
        ...installation ? { installation } : {} })
      const preferred = installation && profile && schema.getPath(profile.value, ['installation']) === installation
        ? schema.getPath(profile.value, ['preferredModel']) : undefined
      setModel(found.models.find(item => item.id === preferred)?.id ?? first.id)
      setStep('model')
    } catch (_failed) {
      if (attempt.current === id) setError(t('connectionUnavailable'))
    } finally {
      if (attempt.current === id) setBusy(false)
    }
  }, [controller, operations, t, openedAt, profile, schema])

  const save = useCallback(async (skip: boolean): Promise<void> => {
    if (!profile || !defaults) { setError(t('readOnly')); return }
    const id = ++attempt.current
    setSaving(true)
    setError(undefined)
    try {
      if (skip) {
        const skipped = await operations.writeSettings(namespace, [
          { op: 'set', path: ['skipSetup'], value: true },
        ], profile.revision)
        if (id !== attempt.current) return
        if (skipped.kind !== 'written') { setError(skipped.message); return }
        complete()
        return
      }
      if (!choice || !choice.models.some(entry => entry.id === model)) return
      let source = choice.source
      if (choice.defaultRevision !== defaults.revision) { setError(t('conflict')); return }
      const { installation, provider, defaultRevision } = choice
      if (installation) {
        const written = await operations.writeSettings(namespace, [
          { op: 'set', path: ['enabled'], value: true },
          { op: 'set', path: ['installation'], value: installation },
          { op: 'set', path: ['preferredModel'], value: model },
          { op: 'set', path: ['skipSetup'], value: false },
        ], source.revision, { ns: defaults.ns, revision: defaultRevision })
        if (id !== attempt.current) return
        if (written.kind !== 'written') { setError(written.message); return }
        source = { ns: namespace, revision: written.view.revision }
        setChoice({ ...choice, source })
      }
      const saved = await operations.writeSettings(defaults.ns, [
        { op: 'set', path: ['provider'], value: provider },
        { op: 'set', path: ['model'], value: model },
        { op: 'set', path: ['selected'], value: true },
        { op: 'unset', path: ['reasoningEffort'] },
      ], defaultRevision, source)
      if (id !== attempt.current) return
      if (saved.kind !== 'written') { setError(saved.message); return }
      await controller.load()
      if (id === attempt.current) complete()
    } catch (_failed) {
      if (attempt.current === id) setError(t('conflict'))
    } finally {
      if (id === attempt.current) setSaving(false)
    }
  }, [controller, operations, profile, defaults, complete, t, choice, model])

  const back = useCallback((): void => { navigate('choose') }, [navigate])
  const chooseCustom = useCallback((provider: string, revision: number, endpoint: string) => {
    void showModels(provider, { ns: PI_AI_ADAPTER_NS, revision }, endpoint)
  }, [showModels])
  const chooseCli = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const cli = installed.find(item => item.id === event.currentTarget.value)
    if (profile && cli) void showModels(route, { ns: namespace, revision: profile.revision }, cli.name ?? route, cli.id)
  }, [profile, installed, showModels])
  const chooseStored = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const entry = state.rows.find(row => row.entry.provider === event.currentTarget.value)?.entry
    if (!piAi || !entry) return
    const endpoint = schema.getPath(piAi.value, [...entry.settingsPath, 'baseURL'])
    chooseCustom(entry.provider, piAi.revision, typeof endpoint === 'string' ? endpoint : entry.displayName)
  }, [chooseCustom, piAi, schema, state.rows])
  const chooseCatalog = useCallback((revision: number, endpoint?: string) => {
    if (selected) chooseCustom(selected.entry.provider, revision, endpoint ?? selected.entry.displayName)
  }, [chooseCustom, selected])
  const onScan = useCallback(() => { void scan() }, [scan])
  const openCatalog = useCallback(() => { navigate('catalog') }, [navigate])
  const openCustom = useCallback(() => { navigate('custom') }, [navigate])
  const onContinue = useCallback(() => { void save(false) }, [save])
  const close = useCallback(() => {
    ++attempt.current
    if (signIn) void save(true)
    else complete()
  }, [complete, signIn, save])
  const host = installed.find(item => item.id === 'host')
  const applications = installed.filter(item => item.id !== 'host')
  const titles = { custom: 'addCustom', catalog: 'addCatalog', choose: 'connectModel', model: 'connectModel' } as const
  const title = t(titles[step])
  return (
    <OnboardingModal title={title} focusTitle>
      <div className={css.options}>
        {step === 'choose' && <>
          <p className={css.description}>{t('connectionPrivacy')}</p>
          <div className={css.controls}>
            <span className={css.description}>{t('installedClis')}{host?.name && ' · ' + host.name}</span>
            <Button variant="outline" disabled={saving || scanning} onClick={onScan}>{t('rescan')}</Button>
          </div>
          {applications.map(cli => <Button
            key={cli.id} variant={isCodex(cli.id) ? 'primary' : 'outline'} disabled={saving || !isCodex(cli.id)}
            value={cli.id} onClick={chooseCli}
          >
            {cli.name ?? cli.id}{isCodex(cli.id) ? null : ' · ' + t('adapterRequired')}
          </Button>)}
          {!scanning && !applications.length && <p className={css.description}>{t('noCli')}</p>}
          {busy && <p role="status" className={css.description}>{t('connecting')}</p>}
          {signIn && <Button variant="outline" disabled={saving} onClick={signIn}>{t('deepSeekAccount')} / {t('keyInput')}</Button>}
          {piAi && savedProviders.map(({ entry }) => <Button key={entry.provider} variant="outline" disabled={saving}
            value={entry.provider} onClick={chooseStored}
          >{entry.displayName}</Button>)}
          {piAi && catalog.length > 0 && <Button variant="outline" disabled={saving} onClick={openCatalog}>{t('addCatalog')}</Button>}
          {piAi && <Button variant="outline" disabled={saving} onClick={openCustom}>{t('addCustom')}</Button>}
          <Button variant="outline" disabled={saving} onClick={close}>
            {t(signIn ? 'setupLater' : 'cancel')}
          </Button>
        </>}
        {step === 'catalog' && selected && piAi && <>
          <select
            className={`${styles['input']} ${styles['selectInput']}`} aria-label={t('provider')} value={selected.entry.provider} disabled={editorBusy}
            onChange={(event) => { navigate('catalog'); setCatalogId(event.target.value) }}
          >
            {catalog.map(row => <option key={row.entry.provider} value={row.entry.provider}>{row.entry.displayName}</option>)}
          </select>
          <ProviderEditor
            key={selected.entry.provider} provider={selected.entry.provider} displayName={selected.entry.displayName}
            settingsPath={selected.entry.settingsPath} namespace={piAi} hideTitle schema={schema} operations={operations}
            {...selected.entry.defaultBaseURL ? { defaultBaseURL: selected.entry.defaultBaseURL } : {}}
            {...selected.entry.nativeAuth ? { nativeAuth: selected.entry.nativeAuth } : {}}
            {...selected.credentialChecks ? { credentialChecks: selected.credentialChecks } : {}}
            t={t} readOnly={!state.writable} onBusyChange={setEditorBusy}
            onClose={back}
            onApplied={chooseCatalog}
          />
        </>}
        {step === 'custom' && piAi && <CustomProviderCard
          taken={[route, ...state.rows.map(row => row.entry.provider)]} revision={piAi.revision}
          protocols={protocolChoices(piAi, PI_AI_PROFILE_PATH, schema)}
          reasoningLevels={reasoningLevelChoices(piAi, PI_AI_PROFILE_PATH, schema)}
          operations={operations} t={t} readOnly={!state.writable} onClose={back} onCreated={chooseCustom} onBusyChange={setEditorBusy}
        />}
        {busy && step !== 'choose' && <p role="status" className={css.description}>{t('connecting')}</p>}
        {step === 'model' && choice && <>
          <p className={css.description}>{choice.destination}</p>
          <select className={`${styles['input']} ${styles['selectInput']}`} aria-label={t('models')} value={model} autoFocus disabled={saving} onChange={(event) => { setModel(event.target.value) }}>
            {choice.models.map(item => <option key={item.id} value={item.id}>{item.name ?? item.id}</option>)}
          </select>
          <div className={css.controls}>
            <Button variant="outline" disabled={saving} onClick={back}>{t('cancel')}</Button>
            <Button variant="primary" disabled={saving} onClick={onContinue}>{t('welcomeContinue')}</Button>
          </div>
        </>}
        {error && <p role="alert" className={styles.notice}>{error}</p>}
      </div>
    </OnboardingModal>
  )
}
