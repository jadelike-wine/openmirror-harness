import { createDemoRuntime, demoTasks } from './demo-runtime.mjs'

const empty = { type: 'object', properties: {}, additionalProperties: false }
const output = { type: 'object' }
export const demoServices = [
  {
    name: 'openmirror.demo.snapshot',
    scope: 'profile',
    kind: 'query',
    inputSchema: empty,
    outputSchema: output,
    timeoutMs: 5000,
    maxResultBytes: 65536,
  },
  {
    name: 'openmirror.demo.control',
    scope: 'profile',
    kind: 'effect',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { enum: ['start', 'pause', 'resume'] },
        taskId: { enum: demoTasks.map((task) => task.id) },
      },
    },
    outputSchema: output,
    timeoutMs: 5000,
    maxResultBytes: 65536,
    effectPolicy: {
      isDestructive: false,
      isOpenWorld: false,
      replay: 'idempotent',
      requiresApproval: 'never',
      approvalScopes: [],
    },
  },
]

export const demo = {
  inject: ['services', 'profileRuntime'],
  apply(ctx) {
    const runtime = ctx.profileRuntime.register({
      id: 'openmirrordemo',
      configSchema: empty,
      defaultConfig: {},
      async start(init) {
        let execution
        init.onShutdown(async () => {
          execution?.close()
          return { state: 'settled' }
        })
        execution = createDemoRuntime(init)
        init.ready()
        return execution
      },
    })
    for (const definition of demoServices) {
      ctx.services.register({
        ...definition,
        async handler(input, context) {
          const engine = await runtime.get()
          if (context.signal.aborted) throw new Error('Request cancelled')
          return definition.kind === 'query' ? engine.snapshot() : engine.control(input)
        },
      })
    }
  },
}

export { sources } from './sources/services.mjs'
