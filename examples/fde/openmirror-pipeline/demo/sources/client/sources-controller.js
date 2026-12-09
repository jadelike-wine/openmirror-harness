const snapshotService = 'openmirror.sources.snapshot'
const authService = 'openmirror.sources.auth'
const streamName = 'openmirror.sources.credentials'
const states = new Set(['approval-required', 'running', 'completed', 'refused', 'cancelled', 'unknown'])
const safeCode = (code) =>
  typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'CREDENTIALS_FAILED'

// Secrets never enter this controller's published state or profile-service inputs.
export function createSourcesController({
  services,
  streams,
  current,
  publish,
  operationId = () => crypto.randomUUID(),
}) {
  let live = true
  let busy = false
  let refreshAfterWork = false
  let pending = null
  let timer
  let leaseTimer
  let connection
  let channel
  let unsubscribe = []
  let sent = false
  let state = {
    snapshot: null,
    busy: false,
    error: null,
    receipt: null,
    pending: null,
    credentialSource: null,
    credentialStatus: 'closed',
    notice: null,
  }
  const valid = () => live && current()
  const update = (patch) => {
    if (!valid()) return
    state = { ...state, ...patch, pending }
    publish(state)
  }
  const closeChannel = (reason) => {
    clearTimeout(leaseTimer)
    const previous = channel
    channel = undefined
    for (const off of unsubscribe) off()
    unsubscribe = []
    connection?.abort()
    connection = undefined
    previous?.close(reason)
    sent = false
  }
  const closeCredentials = (message = null) => {
    closeChannel('credentials-closed')
    if (pending?.input.action === 'token') pending = null
    update({ credentialSource: null, credentialStatus: 'closed', notice: message })
  }
  const readSnapshot = async () => {
    const snapshot = await services.query(snapshotService, {})
    if (!valid()) return
    if (snapshot?.mode !== 'readonly' || !Array.isArray(snapshot.sources) || !Array.isArray(snapshot.tasks))
      throw new Error('INVALID_SNAPSHOT')
    update({ snapshot })
  }
  async function work(action) {
    if (!valid() || busy) return
    busy = true
    clearTimeout(timer)
    update({ busy: true, error: null })
    try {
      await action()
    } catch {
      update({ error: '请求未完成，请刷新状态或重试原操作。' })
    } finally {
      busy = false
      update({ busy: false })
      if (valid() && refreshAfterWork) {
        refreshAfterWork = false
        void refresh()
      } else if (valid() && !state.error && state.receipt?.state === 'running')
        timer = setTimeout(() => void refresh(), 1000)
    }
  }
  async function openCredentials(receipt) {
    if (channel || connection || !valid()) return
    const source = pending.input.source
    connection = new AbortController()
    const opening = connection
    update({ credentialSource: source, credentialStatus: 'opening', notice: null })
    leaseTimer = setTimeout(
      () => closeCredentials('凭证通道已过期，请重新准备 Token 输入。'),
      Math.max(0, Math.min(30000, (receipt.controlGrant?.expiresAt ?? Date.now() + 30000) - Date.now())),
    )
    try {
      const opened = await streams.open(
        streamName,
        { source },
        { controlOperationId: receipt.operationId, signal: opening.signal },
      )
      if (!valid() || opening.signal.aborted || connection !== opening) {
        opened.close('stale')
        return
      }
      channel = opened
      unsubscribe.push(
        opened.onFrame((frame) => {
          if (!valid() || channel !== opened || !sent) return
          if (frame?.state === 'connected') {
            closeCredentials('已连接，凭据已保存在本机配置中。')
            if (busy) refreshAfterWork = true
            else void refresh()
          } else if (frame?.state === 'error') {
            const code = safeCode(frame.code)
            closeCredentials(`连接失败：${code}。请重新准备 Token 输入。`)
          }
        }),
      )
      unsubscribe.push(
        opened.onDisconnect(() => {
          if (channel === opened) closeCredentials('凭证通道已关闭，请重新准备 Token 输入。')
        }),
      )
      update({ credentialStatus: 'ready' })
    } catch {
      if (valid() && connection === opening) closeCredentials('无法建立凭证通道，请重新准备 Token 输入。')
    }
  }
  async function accept(receipt) {
    if (!receipt || receipt.operationId !== pending?.operationId || !states.has(receipt.state))
      throw new Error('INVALID_RECEIPT')
    const token = pending.input.action === 'token'
    if (['refused', 'cancelled'].includes(receipt.state) || (receipt.state === 'completed' && !token))
      pending = null
    update({ receipt })
    if (receipt.state === 'completed' && token) await openCredentials(receipt)
    if (valid()) await readSnapshot()
  }
  async function refresh() {
    return work(async () => {
      if (pending && state.receipt?.state === 'running') {
        const receipt = await services.readOperation(authService, pending.operationId)
        if (!valid()) return
        await accept(receipt)
      } else await readSnapshot()
    })
  }
  return {
    refresh,
    auth(source, action) {
      if (!valid() || busy || pending) return Promise.resolve()
      if (
        !['jira', 'gitlab'].includes(source) ||
        !['token', 'login', 'finish', 'cancel', 'disconnect'].includes(action)
      )
        return Promise.resolve()
      pending = { input: { source, action }, operationId: operationId() }
      update({ receipt: null, notice: null })
      return work(async () => {
        const receipt = await services.effect(authService, pending.input, {
          operationId: pending.operationId,
        })
        if (valid()) await accept(receipt)
      })
    },
    retry() {
      if (!pending || ['unknown', 'completed'].includes(state.receipt?.state)) return Promise.resolve()
      return work(async () => {
        const receipt = await services.effect(authService, pending.input, {
          operationId: pending.operationId,
        })
        if (valid()) await accept(receipt)
      })
    },
    sendToken(value) {
      if (
        !valid() ||
        !channel ||
        sent ||
        state.credentialStatus !== 'ready' ||
        typeof value !== 'string' ||
        !value.trim()
      )
        return false
      sent = true
      update({ credentialStatus: 'sending' })
      try {
        if (channel.send({ kind: 'token', value }) !== 'accepted') {
          closeCredentials('凭证未发送，请重新准备 Token 输入。')
          return false
        }
        return true
      } catch {
        closeCredentials('凭证未发送，请重新准备 Token 输入。')
        return false
      }
    },
    closeCredentials,
    stop() {
      live = false
      clearTimeout(timer)
      closeChannel('unmounted')
    },
  }
}
