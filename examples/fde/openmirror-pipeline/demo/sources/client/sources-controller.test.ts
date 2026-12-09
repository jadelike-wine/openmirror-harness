import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSourcesController } from './sources-controller.js'

const snapshot = {
  mode: 'readonly',
  checkedAt: '2026-12-08T00:00:00Z',
  sources: [],
  tasks: [],
  partial: false,
  notices: [],
}
const completed = {
  state: 'completed',
  operationId: 'auth-1',
  controlGrant: { expiresAt: Date.now() + 30000 },
}
function setup() {
  vi.useFakeTimers()
  let frame = (_: unknown) => {}
  let disconnected = () => {}
  let active = true
  const channel = {
    send: vi.fn().mockReturnValue('accepted'),
    close: vi.fn(),
    onFrame: vi.fn((fn) => {
      frame = fn
      return vi.fn()
    }),
    onDisconnect: vi.fn((fn) => {
      disconnected = fn
      return vi.fn()
    }),
  }
  const services = {
    query: vi.fn().mockResolvedValue(snapshot),
    effect: vi.fn().mockResolvedValue(completed),
    readOperation: vi.fn(),
  }
  const streams = { open: vi.fn().mockResolvedValue(channel) }
  const publish = vi.fn()
  const controller = createSourcesController({
    services,
    streams,
    current: () => active,
    publish,
    operationId: () => 'auth-1',
  })
  return {
    controller,
    services,
    streams,
    channel,
    publish,
    frame: (value: unknown) => frame(value),
    disconnected: () => disconnected(),
    revoke: () => {
      active = false
    },
  }
}
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('read-only sources credentials lifecycle', () => {
  it('sends credentials exactly once through the granted stream, never through effects or published state', async () => {
    const { controller, services, streams, channel, publish, frame } = setup()
    await controller.auth('gitlab', 'token')
    expect(services.effect).toHaveBeenCalledWith(
      'openmirror.sources.auth',
      { source: 'gitlab', action: 'token' },
      { operationId: 'auth-1' },
    )
    expect(streams.open).toHaveBeenCalledWith(
      'openmirror.sources.credentials',
      { source: 'gitlab' },
      { controlOperationId: 'auth-1', signal: expect.any(AbortSignal) },
    )
    expect(controller.sendToken('synthetic-secret')).toBe(true)
    expect(controller.sendToken('second-secret')).toBe(false)
    expect(channel.send.mock.calls).toEqual([[{ kind: 'token', value: 'synthetic-secret' }]])
    frame({ state: 'connected' })
    await Promise.resolve()
    await Promise.resolve()
    expect(publish.mock.lastCall?.[0]).toMatchObject({
      credentialSource: null,
      credentialStatus: 'closed',
      pending: null,
    })
    expect(JSON.stringify(services.effect.mock.calls)).not.toContain('synthetic-secret')
    expect(JSON.stringify(publish.mock.calls)).not.toContain('synthetic-secret')
    expect(channel.close).toHaveBeenCalledWith('credentials-closed')
    controller.stop()
  })

  it('waits for native approval and retries the same metadata-only operation', async () => {
    const { controller, services, streams } = setup()
    services.effect.mockResolvedValueOnce({ state: 'approval-required', operationId: 'auth-1' })
    await controller.auth('jira', 'token')
    expect(streams.open).not.toHaveBeenCalled()
    expect(controller.sendToken('synthetic')).toBe(false)
    await controller.retry()
    expect(services.effect.mock.calls[1]).toEqual(services.effect.mock.calls[0])
    expect(streams.open).toHaveBeenCalledTimes(1)
    controller.stop()
  })

  it('reads a running operation to completion before opening the credential stream', async () => {
    const { controller, services, streams } = setup()
    services.effect.mockResolvedValueOnce({ state: 'running', operationId: 'auth-1' })
    services.readOperation.mockResolvedValue(completed)
    await controller.auth('jira', 'token')
    expect(streams.open).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(services.readOperation).toHaveBeenCalledWith('openmirror.sources.auth', 'auth-1')
    expect(streams.open).toHaveBeenCalledTimes(1)
    expect(services.effect).toHaveBeenCalledTimes(1)
    controller.stop()
  })

  it.each(['unknown', 'refused', 'cancelled'])(
    'does not open a secret stream for %s receipts',
    async (receipt) => {
      const { controller, services, streams } = setup()
      services.effect.mockResolvedValue({ state: receipt, operationId: 'auth-1' })
      await controller.auth('jira', 'token')
      await controller.retry()
      expect(streams.open).not.toHaveBeenCalled()
      expect(controller.sendToken('synthetic')).toBe(false)
      expect(services.effect).toHaveBeenCalledTimes(1)
      controller.stop()
    },
  )

  it('expires and closes the credential lease without sending any frame', async () => {
    const { controller, streams, channel, publish } = setup()
    await controller.auth('gitlab', 'token')
    await vi.advanceTimersByTimeAsync(30001)
    expect(streams.open.mock.calls[0][2].signal.aborted).toBe(true)
    expect(channel.close).toHaveBeenCalled()
    expect(channel.send).not.toHaveBeenCalled()
    expect(controller.sendToken('late-secret')).toBe(false)
    expect(publish.mock.lastCall?.[0]).toMatchObject({ credentialStatus: 'closed', pending: null })
    controller.stop()
  })

  it('cleans up failed sends and does not publish a transport error containing a secret', async () => {
    const { controller, channel, publish } = setup()
    await controller.auth('gitlab', 'token')
    channel.send.mockImplementation(() => {
      throw new Error('synthetic-secret')
    })
    expect(controller.sendToken('synthetic-secret')).toBe(false)
    expect(publish.mock.lastCall?.[0]).toMatchObject({ credentialStatus: 'closed', pending: null })
    expect(JSON.stringify(publish.mock.calls)).not.toContain('synthetic-secret')
    expect(channel.close).toHaveBeenCalled()
    controller.stop()
  })

  it('shows only safe stream error codes and clears the input lease on disconnect', async () => {
    const { controller, publish, frame, disconnected } = setup()
    await controller.auth('jira', 'token')
    controller.sendToken('synthetic')
    frame({ state: 'error', code: 'unsafe secret text' })
    expect(publish.mock.lastCall?.[0].notice).toContain('CREDENTIALS_FAILED')
    expect(JSON.stringify(publish.mock.calls)).not.toContain('unsafe secret text')
    await controller.auth('jira', 'token')
    disconnected()
    expect(publish.mock.lastCall?.[0]).toMatchObject({ credentialStatus: 'closed', pending: null })
    controller.stop()
  })

  it.each(['unmount', 'revocation'])('ignores late snapshots after %s', async (reason) => {
    const { controller, services, publish, revoke } = setup()
    let finish!: (value: unknown) => void
    services.query.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const read = controller.refresh()
    if (reason === 'unmount') controller.stop()
    else revoke()
    publish.mockClear()
    finish(snapshot)
    await read
    expect(publish).not.toHaveBeenCalled()
    controller.stop()
  })

  it('closes a late credential stream after unmount without sending a token', async () => {
    const { controller, streams, channel } = setup()
    let finish!: (value: unknown) => void
    streams.open.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const start = controller.auth('jira', 'token')
    await Promise.resolve()
    await Promise.resolve()
    controller.stop()
    finish(channel)
    await start
    expect(channel.close).toHaveBeenCalledWith('stale')
    expect(channel.send).not.toHaveBeenCalled()
    expect(streams.open.mock.calls[0][2].signal.aborted).toBe(true)
  })

  it('can retry a failed new operation after an earlier completed login', async () => {
    const { controller, services } = setup()
    await controller.auth('jira', 'login')
    services.effect.mockRejectedValueOnce(new Error('lost response'))
    await controller.auth('jira', 'finish')
    await controller.retry()
    expect(services.effect.mock.calls[2]).toEqual(services.effect.mock.calls[1])
    controller.stop()
  })
})

it('rereads connection state after a concurrent snapshot settles without overlapping queries', async () => {
  const { controller, services, frame } = setup()
  await controller.auth('gitlab', 'token')
  let finish!: (value: unknown) => void
  services.query.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const read = controller.refresh()
  const before = services.query.mock.calls.length
  controller.sendToken('synthetic')
  frame({ state: 'connected' })
  expect(services.query).toHaveBeenCalledTimes(before)
  finish(snapshot)
  await read
  await Promise.resolve()
  expect(services.query).toHaveBeenCalledTimes(before + 1)
  controller.stop()
})
