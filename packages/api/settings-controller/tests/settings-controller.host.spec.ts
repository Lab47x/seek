/** Remote form operations over real Cordis profile configuration. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { remoteErrorOf, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SettingsController from '../src/index.ts'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import { configurationFixture } from '../../../settings/settings/tests/configuration-fixture.ts'

async function boot() {
  const fixture = await configurationFixture()
  await fixture.ctx.plugin(SettingsController)
  return { ...fixture, controller: fixture.ctx.settingsController }
}

describe('settings Remote', () => {
  it('publishes form operations and the credentials namespace', async () => {
    const { ctx, controller } = await boot()
    expect(controller.typertRemote.namespace).toBe('settings')
    expect(remoteMethods(controller).map(method => method.method)).toEqual([
      'describe', 'update', 'replace', 'mutate', 'openSettingsDocument',
    ])
    expect(ctx.get('credentialsController')).toBeDefined()
  })

  it('publishes the model catalog and login default without a Session controller', async () => {
    const { ctx } = await configurationFixture({ hmr: false })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SettingsController)
    const models = ctx.modelController
    expect(models.typertRemote.namespace).toBe('models')
    expect(remoteMethods(models).map(method => method.method).sort()).toEqual(['catalog', 'initializeDefaultModel'])
    expect(await models.catalog()).toEqual({
      default: ctx.agentDefaultModel.currentSelection(), groups: [], failures: [], routableProviders: [],
    })
  })

  it('redacts every described layer and applies mutations through the consumer', async () => {
    const { controller, ctx } = await boot()
    const describe = controller.describe()
    expect(describe).toMatchObject({ writable: true, hasDocument: true })
    expect(JSON.stringify(describe)).not.toContain('private')
    const model = describe.namespaces.find(row => row.ns === 'default-model')!
    const dependency = describe.namespaces.find(row => row.ns === 'first')!
    await controller.update(dependency.ns, { count: 3 }, dependency.revision)
    await expect(controller.mutate(model.ns, [{ op: 'set', path: ['model'], value: 'wrong' }], model.revision,
      { ns: dependency.ns, revision: dependency.revision })).rejects.toMatchObject({ code: 'settings/conflict' })
    expect(ctx.agentDefaultModel.currentSelection().model).toBe('original')
    const saved = await controller.mutate(model.ns, [{ op: 'set', path: ['model'], value: 'next' }], model.revision)
    expect(saved.value).toEqual({ provider: 'test', model: 'next' })
    expect(ctx.agentDefaultModel.currentSelection().model).toBe('next')
    await expect(controller.update(model.ns, { model: 'stale' }, model.revision)).rejects.toMatchObject({ code: 'settings/conflict' })
    await expect(controller.update('first', { count: 0 }, undefined)).rejects.toMatchObject({ code: 'settings/rejected' })
    await expect(controller.update('', {}, undefined)).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(controller.update('missing', {}, undefined)).rejects.toMatchObject({ code: 'settings/rejected' })
    expect((await controller.replace('default-model', {}, undefined)).value).toEqual({ provider: 'test', model: 'original' })
  })

  it('checks the committed revision and the redacted profile before every credential write', async () => {
    const { ctx, controller } = await boot()
    await ctx.plugin(MemoryCredentials)
    const store = vi.spyOn(ctx.credentials, 'set')
    const saved = await controller.update('default-model', { model: 'saved' }, undefined)
    const guard = { ns: saved.ns, revision: saved.revision, path: ['model'], snapshot: JSON.stringify('saved') }
    const set = (expected: typeof guard) => ctx.credentialsController.set('TEST_KEY', 'fixture', expected)
    await expect(set({ ...guard, revision: -1 })).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(set({ ...guard, snapshot: JSON.stringify('other') })).rejects.toMatchObject({ code: 'settings/conflict' })
    await controller.update(saved.ns, { model: 'replacement' }, saved.revision)
    await expect(set(guard)).rejects.toMatchObject({ code: 'settings/conflict' })
    expect(store).not.toHaveBeenCalled()
  })

  it('holds the editor lock until credential storage settles and releases it after failure', async () => {
    const { ctx, controller } = await boot()
    await ctx.plugin(MemoryCredentials)
    const saved = await controller.update('default-model', { model: 'saved' }, undefined)
    const guard = { ns: saved.ns, revision: saved.revision, path: [], snapshot: JSON.stringify(saved.value) }
    const entered = Promise.withResolvers<undefined>()
    const resume = Promise.withResolvers<undefined>()
    const events: string[] = []
    vi.spyOn(ctx.credentials, 'set').mockImplementationOnce(async () => {
      entered.resolve(undefined)
      await resume.promise
      events.push('store')
      throw new Error('fixture storage unavailable')
    })
    const store = ctx.credentialsController.set('TEST_KEY', 'fixture', guard)
    const failure = expect(store).rejects.toMatchObject({ code: 'credential/rejected' })
    await Promise.race([entered.promise, store])
    const edit = controller.update(saved.ns, { model: 'new' }, saved.revision).then((view) => {
      events.push('edit')
      return view
    })
    resume.resolve(undefined)
    const [, next] = await Promise.all([failure, edit])
    expect(events).toEqual(['store', 'edit'])
    await expect(ctx.credentialsController.set('TEST_KEY', 'fixture', guard)).rejects.toMatchObject({ code: 'settings/conflict' })
    await ctx.credentialsController.set('TEST_KEY', 'fixture', { ...guard, revision: next.revision, snapshot: JSON.stringify(next.value) })
    expect((await ctx.credentialsController.describe(['TEST_KEY']))['TEST_KEY']?.configured).toBe(true)
  })

  it('reports an absent Config form service', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const controller = new SettingsController(ctx)
    expect(() => controller.describe()).toThrow('settings service is absent')
    const failure = await controller.update('missing', {}, undefined).catch((error: unknown) => error)
    expect(remoteErrorOf(failure)?.code).toBe('gateway/internal')
  })

  it('opens the profile patch and contains opener failure and cancellation', async () => {
    const { ctx, profile } = await configurationFixture()
    const openTextFile = vi.fn(async (_path: string, _signal: AbortSignal) => {})
    const controller = new SettingsController(ctx, { openTextFile })
    const abort = new AbortController()
    await controller.openSettingsDocument(abort.signal)
    expect(openTextFile).toHaveBeenCalledWith(profile.patchPath, abort.signal)
    openTextFile.mockRejectedValueOnce(new Error('no editor'))
    await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/internal' })
    abort.abort()
    await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/cancelled' })
  })

  it('does not open a patch cancelled while preparation is pending', async () => {
    const { ctx } = await configurationFixture()
    const prepared = Promise.withResolvers<string>()
    vi.spyOn(ctx.settings, 'prepareDocument').mockReturnValue(prepared.promise)
    const openTextFile = vi.fn(async (_path: string, _signal: AbortSignal) => {})
    const controller = new SettingsController(ctx, { openTextFile })
    const abort = new AbortController()
    const opening = controller.openSettingsDocument(abort.signal)
    abort.abort()
    prepared.resolve('/tmp/cordis.patch.yml')
    await expect(opening).rejects.toMatchObject({ code: 'gateway/cancelled' })
    expect(openTextFile).not.toHaveBeenCalled()
  })

})

it('omits absent optional descriptor fields and contains primitive write failures', async () => {
  const { ctx, controller } = await boot()
  vi.spyOn(ctx.settings, 'describe').mockReturnValue([{ ns: 'first' as never, schema: {}, value: {}, autoGenerate: true, applies: 'live', revision: 0 }])
  expect(controller.describe().namespaces[0]).toEqual({ ns: 'first', schema: {}, value: {}, autoGenerate: true, applies: 'live', revision: 0, secrets: [] })
  vi.spyOn(ctx.settings, 'update').mockRejectedValueOnce('storage unavailable')
  await expect(controller.update('first', {}, undefined)).rejects.toMatchObject({ code: 'settings/rejected' })
})

it('reports a form removed after its write committed', async () => {
  const { ctx, controller } = await boot()
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  vi.spyOn(ctx.settings, 'update').mockImplementation(async () => { entry.parent.remove(entry.options.id) })
  await expect(controller.update('first', {}, undefined)).rejects.toMatchObject({ code: 'gateway/internal' })
})

it('classifies document preparation failures and cancellation during opening', async () => {
  const { ctx } = await configurationFixture({ hmr: false })
  let abort = new AbortController()
  const controller = new SettingsController(ctx, { openTextFile: async () => {
    abort.abort(); throw new Error('opening cancelled')
  } })
  const prepare = vi.spyOn(ctx.settings, 'prepareDocument')
  prepare.mockRejectedValueOnce(new Error('unreadable profile'))
  await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/internal' })
  prepare.mockImplementationOnce(async () => { abort.abort(); throw new Error('preparation cancelled') })
  await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/cancelled' })
  abort = new AbortController()
  await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/cancelled' })
})
