import { createSourceRuntime } from './runtime.mjs'

const empty = { type: 'object', properties: {}, additionalProperties: false }
const inputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['source', 'action'],
  properties: {
    source: { enum: ['jira', 'gitlab'] },
    action: { enum: ['token', 'login', 'finish', 'cancel', 'disconnect'] },
  },
}
export const sourceServices = [
  {
    name: 'openmirror.sources.snapshot',
    scope: 'profile',
    kind: 'query',
    inputSchema: empty,
    outputSchema: { type: 'object' },
    timeoutMs: 30000,
    maxResultBytes: 65536,
  },
  {
    name: 'openmirror.sources.auth',
    scope: 'profile',
    kind: 'effect',
    inputSchema,
    outputSchema: { type: 'object' },
    timeoutMs: 30000,
    maxResultBytes: 4096,
    controlLeaseMs: 30000,
    effectPolicy: {
      isDestructive: false,
      isOpenWorld: false,
      replay: 'never',
      requiresApproval: 'never',
      approvalScopes: [],
    },
  },
]
export const sourceStream = {
  name: 'openmirror.sources.credentials',
  scope: 'profile',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['source'],
    properties: { source: { enum: ['jira', 'gitlab'] } },
  },
  directions: ['inbound', 'outbound'],
  lane: 'control',
  maxFrameBytes: 4096,
  maxBufferedBytes: 32768,
  maxBytesPerSecond: 32768,
  controlService: 'openmirror.sources.auth',
}

export const sources = {
  inject: ['services', 'profileRuntime'],
  apply(ctx) {
    const handle = ctx.profileRuntime.register({
      id: 'openmirrorsources',
      configSchema: empty,
      defaultConfig: {},
      async start(init) {
        const runtime = createSourceRuntime({ assertCurrent: init.assertCurrent, store: init.store })
        init.onShutdown(async () => {
          await runtime.close()
          return { state: 'settled' }
        })
        init.ready()
        return runtime
      },
    })
    for (const definition of sourceServices) {
      ctx.services.register({
        ...definition,
        async handler(input, context) {
          context.signal.throwIfAborted()
          const runtime = await handle.get()
          if (definition.kind === 'query') return runtime.snapshot(context.signal)
          const output = await runtime.auth(input)
          if (input.action === 'token') runtime.authorize(input.source, context.admission?.controlGrant)
          return output
        },
      })
    }
    ctx.profileRuntime.streams.register(sourceStream.name, async (input, context) => {
      const runtime = await handle.get()
      const remaining = Math.min(30000, (context.control?.expiresAt ?? 0) - Date.now())
      if (remaining <= 0) {
        context.stream.close('authorization-expired')
        return
      }
      let received = false
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, context.signal])
      const timer = setTimeout(() => context.stream.close('authorization-expired'), remaining)
      const off = context.stream.onFrame((frame) => {
        if (received) {
          context.stream.close('single-frame-required')
          return
        }
        received = true
        if (
          !frame ||
          typeof frame !== 'object' ||
          frame.kind !== 'token' ||
          typeof frame.value !== 'string' ||
          Object.keys(frame).some((key) => !['kind', 'value'].includes(key))
        ) {
          context.stream.close('invalid-credential-frame')
          return
        }
        // Never put the credential in an effect input, operation receipt, exception or log.
        void runtime.connectToken(input.source, frame.value, context.control, signal).then(
          () => {
            if (!signal.aborted) context.stream.send({ state: 'connected' })
            clearTimeout(timer)
          },
          () => {
            if (!signal.aborted) context.stream.send({ state: 'error', code: 'CONNECTION_FAILED' })
            clearTimeout(timer)
          },
        )
      })
      context.stream.onDisconnect(() => {
        controller.abort()
        clearTimeout(timer)
        off()
      })
    })
  },
}
