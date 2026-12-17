/**
 * Installed coding CLI discovery and the opt-in Codex primary model adapter.
 * @module @deepseek-ai/dsh-llm-pi-ai/cli
 */
import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { delimiter, isAbsolute, join, relative, sep } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-agent'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { AdapterRegistrationHandle, GenerateOptions, LlmDiscoveredModel, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SubprocessExecutableNotFoundError } from '@deepseek-ai/dsh-subprocess'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import z from '@deepseek-ai/schemastery'
import { validateControls } from './cli-protocol.ts'
import { CodexThreads } from './cli-thread.ts'
import { runServer, type CodexModel } from './cli-server.ts'

export const name = 'seek-cli'
export const inject = ['llm', 'subprocess']
const provider = 'codex-cli'

/** User connection preferences, deadlines and model capacity for this profile. */
export interface Config {
  enabled: Volatile<boolean>
  /** Host and executable identity confirmed during setup. */
  installation: Volatile<string | undefined>
  /** Last model confirmed for this installation, including an interrupted default write. */
  preferredModel: Volatile<string | undefined>
  skipSetup: Volatile<boolean>
  discoveryTimeoutMs: number
  requestTimeoutMs: number
  /** Idle lifetime between verified tool steps. Zero disables thread reuse. */
  threadIdleMs: number
  graceMs: number
  contextWindow: number
}

const delay = () => z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
export const Config = z.object({
  enabled: z.boolean().default(false).volatile(),
  installation: z.string().volatile(),
  preferredModel: z.string().volatile(),
  skipSetup: z.boolean().default(false).volatile(),
  discoveryTimeoutMs: delay().default(30000),
  requestTimeoutMs: delay().default(600000),
  threadIdleMs: z.number().step(1).min(0).max(MAX_TIMER_DELAY_MS).default(60000),
  graceMs: delay().default(1000),
  contextWindow: z.number().step(1).min(1).default(128000),
})

const registry = [
  ['codex', 'Codex'], ['claude', 'Claude Code'], ['gemini', 'Gemini CLI'], ['opencode', 'OpenCode'],
  ['aider', 'Aider'], ['copilot', 'GitHub Copilot'], ['cursor-agent', 'Cursor'], ['agent', 'Cursor'],
  ['goose', 'Goose'], ['qwen', 'Qwen Code'], ['amp', 'Amp'], ['kilo', 'Kilo Code'], ['pi', 'Pi'],
] as const

function contains(root: string, file: string): boolean {
  const rel = relative(root, file)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function reconnect(): LlmError {
  return new LlmError('The Codex installation is unavailable or changed. Reconnect it in Settings → Models.', 'NO_ADAPTER')
}

interface Installation {
  readonly id: string
  readonly file: string
}

/** The process owner may select a managed path. Client requests can only select identities from a passive Host scan. */
class InstalledClis {
  private readonly roots: readonly string[]
  private readonly only: string | undefined
  private readonly custom: string | undefined
  private readonly trusted: readonly string[]
  private managed: string | undefined

  constructor(private readonly ctx: Context) {
    const env = launchEnvironmentOf(ctx)
    const inherited = (key: string) => env.getFrom(key, ['process'])?.value
    this.only = inherited('SEEK_CLI_ONLY')
    this.custom = inherited('SEEK_CODEX_PATH')
    const home = homedir()
    this.roots = [
      join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.volta', 'bin'),
      join(home, '.local', 'share', 'vite-plus', 'bin'),
      '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/Applications/Codex.app/Contents/Resources',
    ].filter(isAbsolute)
    this.trusted = [...this.roots, '/opt/homebrew/Cellar', '/opt/homebrew/Caskroom', '/usr/local/Cellar',
      '/usr/local/lib/node_modules', '/opt/homebrew/lib/node_modules', join(home, '.npm-global', 'lib'),
      join(home, '.local', 'share', 'vite-plus'), join(home, '.volta', 'tools')]
  }

  private async candidates(command: string, signal: AbortSignal): Promise<Installation[]> {
    signal.throwIfAborted()
    if (this.only !== undefined && !this.only.split(',').includes(command)) return []
    const project = this.ctx.get('agents')?.currentInitiator()?.session.header.cwd
    const host = process.cwd()
    const excluded = [host, project].filter((root): root is string =>
      root !== undefined && root !== homedir() && root !== sep)
    const roots = await Promise.all(excluded.map(root => realpath(root)))
    const safe = (file: string): boolean => isAbsolute(file) && !file.includes('node_modules' + sep + '.bin')
      && !roots.some(root => contains(root, file))
    const override = command === 'codex' ? this.custom : undefined
    const directories = override === undefined ? this.roots.filter(safe) : [override]
    const found = new Map<string, Installation>()
    for (const directory of directories) {
      if (!safe(directory)) continue
      try {
        const located = await this.ctx.subprocess.resolveExecutable(override ?? command, { PATH: directory }, signal)
        const file = await realpath(located)
        if (!safe(located) || !safe(file) || found.has(file)) continue
        if (override !== undefined) {
          if (file !== await realpath(override)) continue
        } else if (!this.trusted.some(root => contains(root, file))) continue
        const info = await stat(file, { bigint: true })
        if (!info.isFile()) continue
        const identity = [hostname(), file, info.dev, info.ino, info.ctimeNs, info.size].join('\0')
        const digest = createHash('sha256').update(identity).digest('hex')
        const id = command === 'codex' ? provider + '/' + digest : command
        found.set(file, { id, file })
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof SubprocessExecutableNotFoundError || (error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
    signal.throwIfAborted()
    return [...found.values()]
  }

  async scan(signal: AbortSignal): Promise<LlmDiscoveredModel[]> {
    const found: LlmDiscoveredModel[] = [{ id: 'host', name: hostname() }]
    const seen = new Set<string>()
    for (const [command, label] of registry) {
      for (const { file, id } of await this.candidates(command, signal)) {
        if (seen.has(file) || (command !== 'codex' && seen.has(label))) continue
        seen.add(file)
        seen.add(label)
        found.push({ id, name: label + ' · ' + file })
      }
    }
    return found
  }

  async open(signal: AbortSignal, graceMs: number, selection?: string) {
    const candidates = await this.candidates('codex', signal)
    // An explicitly enabled deployment without interactive setup may pin one unambiguous managed installation.
    if (selection === undefined && this.managed === undefined && candidates.length === 1) this.managed = candidates[0]?.id
    const chosen = candidates.find(item => item.id === (selection ?? this.managed))
    if (!chosen) throw reconnect()
    return {
      id: chosen.id, subprocess: this.ctx.subprocess, executable: chosen.file,
      path: this.roots.join(delimiter), signal, graceMs,
    }
  }
}

class CodexAdapter extends LlmAdapter {
  private catalog: { installation: string; models: CodexModel[] } | undefined
  private generation = 0
  private readonly lifetime = new AbortController()
  private readonly discoveries = new Set<Promise<LlmDiscoveredModel[]>>()
  private readonly streams = new Set<AsyncGenerator<StreamChunk>>()

  constructor(
    private readonly installed: InstalledClis,
    private readonly config: Config,
    private readonly threads: CodexThreads,
    private readonly changed: () => void,
  ) { super() }

  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.threads.dispose()
    await Promise.allSettled([...this.discoveries, ...Array.from(this.streams, stream => stream.return(undefined))])
  }

  invalidate(): void {
    this.generation++
    this.threads.clear()
    if (!this.catalog) return
    this.catalog = undefined
    if (!this.lifetime.signal.aborted) this.changed()
  }

  private signal(timeout: number, signal?: AbortSignal): AbortSignal {
    if (this.lifetime.signal.aborted) throw new LlmError('Codex was disconnected.', 'REGISTRATION_DISPOSED')
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeout), ...signal ? [signal] : []])
  }

  async discover(route?: string, signal?: AbortSignal, cached = false) {
    const deadline = this.signal(this.config.discoveryTimeoutMs, signal)
    const pending = this.query(route, deadline, cached)
    this.discoveries.add(pending)
    try {
      return await pending
    } finally {
      this.discoveries.delete(pending)
    }
  }

  private async query(route: string | undefined, deadline: AbortSignal, cached: boolean): Promise<LlmDiscoveredModel[]> {
    if (route === 'installed') {
      const rows = await this.installed.scan(deadline)
      if (this.catalog && !rows.some(row => row.id === this.catalog?.installation)) this.invalidate()
      return rows
    }
    if (!route || !(route === provider || route.startsWith(provider + '/'))) {
      throw new LlmError('This CLI needs a Seek provider adapter.', 'DISCOVERY_UNSUPPORTED')
    }
    const selected = this.config.installation.get()
    const id = route === provider ? selected : route
    const generation = this.generation
    try {
      const connection = await this.installed.open(deadline, this.config.graceMs, id)
      if (cached && this.catalog?.installation === connection.id) return this.catalog.models
      const next = await runServer(connection).next()
      deadline.throwIfAborted()
      if (!next.done) throw new LlmError('Unexpected model response during discovery.', 'INVALID_RESPONSE')
      if (generation !== this.generation) throw reconnect()
      if (selected === connection.id || route === provider) {
        const previous = this.catalog
        this.catalog = { installation: connection.id, models: next.value }
        if (!cached && JSON.stringify(previous) !== JSON.stringify(this.catalog)) this.changed()
      }
      return next.value
    } catch (error) {
      if (this.catalog && generation === this.generation && (id === undefined || id === this.catalog.installation)) this.invalidate()
      throw error
    }
  }

  override providerInfo() {
    return { id: provider, name: 'Codex CLI' }
  }

  override async listModels() {
    const models = await this.discover(provider, undefined, true)
    return models.map(entry => ({ provider, id: entry.id, name: entry.name ?? entry.id }))
  }

  override resolveModel(route: string, model: string) {
    const entry = this.catalog?.models.find(candidate => candidate.id === model)
    return Promise.resolve({
      provider: route, id: model, name: entry?.name ?? model, inputModalities: ['text'] as const,
      context: { contextWindow: entry?.contextWindow ?? this.config.contextWindow },
      ...entry?.reasoning ? { reasoning: entry.reasoning } : {},
      supportsMaxTokens: false as const,
    })
  }

  override async prepareCall(route: string, model: string) {
    const installation = this.config.installation.get()
    return {
      model: await this.resolveModel(route, model),
      stream: (options: GenerateOptions) => this.boundStream(options, installation),
    }
  }

  override stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    return this.boundStream(options, this.config.installation.get())
  }

  private async *boundStream(options: GenerateOptions, selection: string | undefined): AsyncGenerator<StreamChunk> {
    validateControls(options)
    const deadline = this.signal(this.config.requestTimeoutMs, options.signal)
    const stream = this.generate(options, deadline, selection)
    this.streams.add(stream)
    try {
      yield* stream
    } finally {
      this.streams.delete(stream)
    }
  }

  private async *generate(options: GenerateOptions, signal: AbortSignal, selection?: string): AsyncGenerator<StreamChunk> {
    try {
      const connection = await this.installed.open(signal, this.config.graceMs, selection)
      if (selection !== this.config.installation.get() || !this.config.enabled.get()) throw reconnect()
      yield* runServer(connection, options, this.threads)
    } catch (error) {
      if (error instanceof LlmError && (error.code === 'AUTH' || error.code === 'NO_ADAPTER')) this.invalidate()
      throw error
    }
  }
}

/**
 * Register discovery without launching applications. Only an enabled profile advertises the Codex route.
 * @param ctx - Host context with provider and subprocess services.
 * @param config - validated deployment and profile settings.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  let registration: AdapterRegistrationHandle | undefined
  const threads = new CodexThreads(ctx, config.threadIdleMs)
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') threads.clear(session.id)
  })
  const adapter = new CodexAdapter(new InstalledClis(ctx), config, threads, () => { registration?.replace([provider]) })
  ctx.effect(() => () => adapter.dispose(), 'seek-cli: close active connections')
  ctx.llm.registerModelDiscovery(name, (request, signal) => adapter.discover(request.provider, signal))
  let installation = config.installation.get()
  const sync = (): void => {
    if (installation !== config.installation.get()) {
      installation = config.installation.get()
      adapter.invalidate()
    }
    if (config.enabled.get()) registration ??= ctx.llm.registerAdapter([provider], adapter)
    else if (registration) {
      adapter.invalidate()
      registration()
      registration = undefined
    }
  }
  sync()
  ctx.on('loader/volatile-update', sync)
}
