const snapshotService = 'openmirror.demo.snapshot'
const controlService = 'openmirror.demo.control'
const terminal = new Set(['completed', 'refused', 'cancelled', 'unknown'])

// The profile bridge has no AbortSignal argument. Cancel publication and future reads on teardown;
// an admitted effect belongs to the backend and must never be cancelled by closing this page.
export function createDashboardController({
  services,
  current,
  publish,
  operationId = () => crypto.randomUUID(),
}) {
  let live = true
  let busy = false
  let timer
  let pending = null
  let value = { snapshot: null, receipt: null, error: null, busy: false, pending: null }
  const valid = () => live && current()
  const update = (patch) => {
    if (!valid()) return
    value = { ...value, ...patch, pending }
    publish(value)
  }
  const schedule = () => {
    clearTimeout(timer)
    if (!valid() || value.error) return
    if (value.receipt?.state === 'running' || value.snapshot?.runs.some((run) => run.status === 'running')) {
      timer = setTimeout(() => void refresh(), 1000)
    }
  }
  const readSnapshot = async () => {
    const snapshot = await services.query(snapshotService, {})
    if (!valid()) return
    if (snapshot?.mode !== 'demo' || !Array.isArray(snapshot.tasks) || !Array.isArray(snapshot.runs)) {
      throw new Error('后端未返回有效的本地演示快照。')
    }
    update({ snapshot })
  }
  const accept = (receipt) => {
    if (
      !receipt ||
      receipt.operationId !== pending?.operationId ||
      !['approval-required', 'running', ...terminal].includes(receipt.state)
    ) {
      throw new Error('无法识别操作回执；保留原操作编号，请重试核对。')
    }
    if (terminal.has(receipt.state) && receipt.state !== 'unknown') pending = null
    update({ receipt })
  }
  async function work(action) {
    if (!valid() || busy) return
    busy = true
    clearTimeout(timer)
    update({ busy: true, error: null })
    try {
      await action()
    } catch (error) {
      update({ error: error instanceof Error ? error.message : String(error) })
    } finally {
      busy = false
      update({ busy: false })
      schedule()
    }
  }
  async function refresh() {
    await work(async () => {
      if (pending && value.receipt?.state === 'running') {
        const receipt = await services.readOperation(controlService, pending.operationId)
        if (!valid()) return
        accept(receipt)
      }
      if (valid()) await readSnapshot()
    })
  }
  return {
    refresh,
    control(input) {
      if (!valid() || busy || pending) return Promise.resolve()
      pending = { input: { ...input }, operationId: operationId() }
      return work(async () => {
        const receipt = await services.effect(controlService, pending.input, {
          operationId: pending.operationId,
        })
        if (!valid()) return
        accept(receipt)
        await readSnapshot()
      })
    },
    retry() {
      if (!pending || value.receipt?.state === 'unknown') return Promise.resolve()
      return work(async () => {
        const receipt = await services.effect(controlService, pending.input, {
          operationId: pending.operationId,
        })
        if (!valid()) return
        accept(receipt)
        await readSnapshot()
      })
    },
    stop() {
      live = false
      clearTimeout(timer)
    },
  }
}
