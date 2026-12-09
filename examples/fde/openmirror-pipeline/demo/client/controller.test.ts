import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDashboardController } from './controller.js'

const snapshot = { mode: 'demo', tasks: [], runs: [], activeRunId: null }
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}
function setup() {
  const services = { query: vi.fn().mockResolvedValue(snapshot), effect: vi.fn(), readOperation: vi.fn() }
  const publish = vi.fn()
  let active = true
  const controller = createDashboardController({
    services,
    current: () => active,
    publish,
    operationId: () => 'control-1',
  })
  return {
    services,
    publish,
    controller,
    revoke: () => {
      active = false
    },
  }
}
afterEach(() => vi.useRealTimers())

describe('local dashboard profile-service lifecycle', () => {
  it('retries native approval with identical input/id and rereads authoritative state', async () => {
    const { services, controller, publish } = setup()
    services.effect
      .mockResolvedValueOnce({
        state: 'approval-required',
        operationId: 'control-1',
        decision: { id: 'native' },
      })
      .mockResolvedValueOnce({ state: 'completed', operationId: 'control-1', output: {} })
    await controller.control({ action: 'start', taskId: 'DEMO-1' })
    expect(publish.mock.lastCall?.[0].receipt.state).toBe('approval-required')
    await controller.retry()
    expect(services.effect.mock.calls).toEqual([
      ['openmirror.demo.control', { action: 'start', taskId: 'DEMO-1' }, { operationId: 'control-1' }],
      ['openmirror.demo.control', { action: 'start', taskId: 'DEMO-1' }, { operationId: 'control-1' }],
    ])
    expect(publish.mock.lastCall?.[0]).toMatchObject({
      snapshot,
      pending: null,
      receipt: { state: 'completed' },
    })
    controller.stop()
  })

  it('reads a running receipt to terminal without dispatching a second effect', async () => {
    vi.useFakeTimers()
    const { services, controller, publish } = setup()
    services.effect.mockResolvedValue({ state: 'running', operationId: 'control-1' })
    services.readOperation.mockResolvedValue({ state: 'refused', operationId: 'control-1', code: 'REVOKED' })
    await controller.control({ action: 'pause' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(services.readOperation).toHaveBeenCalledWith('openmirror.demo.control', 'control-1')
    expect(publish.mock.lastCall?.[0]).toMatchObject({
      pending: null,
      receipt: { state: 'refused', code: 'REVOKED' },
    })
    expect(services.effect).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    controller.stop()
  })

  it('preserves an uncertain transport request for retry and refuses to replay unknown outcomes', async () => {
    const { services, controller, publish } = setup()
    services.effect
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValueOnce({ state: 'unknown', operationId: 'control-1' })
    await controller.control({ action: 'resume' })
    expect(publish.mock.lastCall?.[0]).toMatchObject({
      error: 'connection lost',
      pending: { operationId: 'control-1' },
    })
    await controller.control({ action: 'start', taskId: 'DEMO-2' })
    expect(services.effect).toHaveBeenCalledTimes(1)
    await controller.retry()
    await controller.retry()
    await controller.control({ action: 'pause' })
    expect(services.effect).toHaveBeenCalledTimes(2)
    expect(publish.mock.lastCall?.[0].receipt.state).toBe('unknown')
    controller.stop()
  })

  it.each(['unmount', 'revocation'])('ignores stale reads and stops polling on %s', async (reason) => {
    vi.useFakeTimers()
    const { services, controller, publish, revoke } = setup()
    let finish!: (value: unknown) => void
    services.query.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const read = controller.refresh()
    await flush()
    if (reason === 'unmount') controller.stop()
    else revoke()
    publish.mockClear()
    finish({ ...snapshot, runs: [{ status: 'running' }] })
    await read
    expect(publish).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    controller.stop()
  })

  it('does not overlap refresh calls and cancels scheduled reads on teardown', async () => {
    vi.useFakeTimers()
    const { services, controller } = setup()
    services.query.mockResolvedValue({ ...snapshot, runs: [{ status: 'running' }] })
    await controller.refresh()
    let finish!: (value: unknown) => void
    services.query.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const first = controller.refresh()
    const second = controller.refresh()
    await second
    expect(services.query).toHaveBeenCalledTimes(2)
    finish(snapshot)
    await first
    controller.stop()
    await vi.advanceTimersByTimeAsync(3000)
    expect(services.query).toHaveBeenCalledTimes(2)
  })
})
