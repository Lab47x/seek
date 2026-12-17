/** Require a live-session checkpoint before the recorded minimal-profile model requests. */
export const name = 'minimal-checkpoint-observer'
export const inject = ['llm', 'sessions', 'sessionPersistence', 'systemPrompt']

/**
 * Supply first-step image context and observe checkpoints without forcing a flush.
 * @param ctx - Plugin context owning the checkpoint and model listeners.
 */
export function apply(ctx) {
  // A checkpoint keeps the user's entire prompt. Supply disposable context
  // so summarizing the first step can still reduce its measured size.
  ctx.systemPrompt.context({
    name: 'fixture:image-inventory',
    order: ctx.systemPrompt.getContextOrder('HARNESS_SOURCE'),
    required: true,
    text: ({ agent }) => agent?.session.requestHeader() === undefined
      ? 'Image inventory: red.png, 1 x 1, RGB, 69 bytes. '.repeat(12)
      : '',
  })
  const checkpointed = new WeakSet()
  ctx.on('session/flush', session => { checkpointed.add(session) })
  ctx.on('llm/stream', async function* (options, next) {
    const session = options.sessionId === undefined ? undefined : ctx.sessions.get(options.sessionId)
    if (session !== undefined) {
      if (!checkpointed.has(session)) throw new Error('sdk-minimal dispatched without a session checkpoint')
      const handle = await ctx.sessionPersistence.open(session.id, 'read')
      try {
        const { events } = await handle.read()
        if (events.length === 0) throw new Error('sdk-minimal dispatched before its history was persisted')
      } finally {
        await handle.close()
      }
    }
    yield* next()
  })
}
