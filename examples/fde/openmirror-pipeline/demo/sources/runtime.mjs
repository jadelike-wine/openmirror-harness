import { openJiraLogin } from './login.mjs'
import { fault, readTasks, sourceRequest } from './reader.mjs'

const sourceIds = ['jira', 'gitlab']
const safeCodes = new Set([
  'NOT_CONNECTED',
  'AUTH_REJECTED',
  'CANCELLED',
  'NETWORK_UNAVAILABLE',
  'SOURCE_UNAVAILABLE',
  'INVALID_SOURCE_RESPONSE',
])
export function createSourceRuntime({
  request = sourceRequest,
  login = openJiraLogin,
  assertCurrent = () => {},
  store,
} = {}) {
  const lifetime = new AbortController()
  const credentials = new Map()
  const grants = new Map()
  const statuses = new Map(
    sourceIds.map((id) => [id, { id, status: 'disconnected', detail: '尚未连接', checkedAt: null }]),
  )
  const epochs = { jira: 0, gitlab: 0 }
  let window
  let starting
  let loginEpoch = 0
  let loginCancellation
  const assert = () => {
    if (lifetime.signal.aborted) throw fault('CANCELLED')
    assertCurrent()
  }
  const status = () => structuredClone([...statuses.values()])
  const invalidate = (source) => {
    epochs[source]++
    credentials.delete(source)
    statuses.set(source, { id: source, status: 'disconnected', detail: '尚未连接', checkedAt: null })
  }
  const usable = (value) =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= 16384 && !/[\r\n\0]/.test(value)
  // Persistence is the profile's own metadata store: plaintext JSON, readable by this owner only.
  // It is best effort — a store that refuses the write must not stop a verified connection.
  const storedKey = (source) => `credential:${source}`
  const save = (source, credential) => {
    if (!store) return false
    try {
      store.set(storedKey(source), {
        version: 1,
        source,
        kind: credential.kind,
        value: credential.value,
        savedAt: new Date().toISOString(),
      })
      return true
    } catch {
      return false
    }
  }
  const erase = (source) => {
    try {
      store?.delete(storedKey(source))
    } catch {
      /* a store that refuses deletion must not fail the caller's disconnect */
    }
  }
  /**
   * Reads what this owner saved earlier. Values are re-validated rather than trusted: the store is
   * plaintext on disk, so a hand-edited record is untrusted input. Nothing is verified over the
   * network here — the first snapshot does that and demotes a dead credential to `expired`.
   */
  function restore() {
    if (!store) return
    for (const source of sourceIds) {
      let saved
      try {
        saved = store.get(storedKey(source))
      } catch {
        continue
      }
      if (!saved || typeof saved !== 'object' || saved.version !== 1 || saved.source !== source) continue
      if (!['token', 'cookie'].includes(saved.kind) || !usable(saved.value)) continue
      epochs[source]++
      credentials.set(source, { value: saved.value.trim(), kind: saved.kind })
      statuses.set(source, {
        id: source,
        status: 'connected',
        detail: '已从本机保存的凭据恢复；下次读取时验证',
        checkedAt: typeof saved.savedAt === 'string' ? saved.savedAt : null,
      })
    }
  }
  async function accept(source, value, kind, expectedEpoch = epochs[source], signal = lifetime.signal) {
    assert()
    if (!sourceIds.includes(source) || !usable(value)) throw fault('INVALID_AUTH')
    const credential = { value: value.trim(), kind }
    try {
      await request(
        source,
        source === 'jira' ? '/myself' : '/user',
        credential,
        AbortSignal.any([lifetime.signal, signal]),
      )
    } catch (error) {
      throw fault(safeCodes.has(error?.code) ? error.code : 'SOURCE_UNAVAILABLE')
    }
    assert()
    if (signal.aborted || epochs[source] !== expectedEpoch) throw fault('CANCELLED')
    epochs[source]++
    credentials.set(source, credential)
    statuses.set(source, {
      id: source,
      status: 'connected',
      detail: save(source, credential)
        ? '已验证连接；凭据已保存在本机，重启后自动恢复'
        : '已验证连接；凭据未能保存，服务重启后需要重新连接',
      checkedAt: new Date().toISOString(),
    })
  }
  async function stopLogin() {
    loginEpoch++
    loginCancellation?.abort()
    loginCancellation = undefined
    const pending = starting
    const current = window
    window = undefined
    try {
      await current?.close()
    } catch (error) {
      window = current
      throw error
    }
    await pending?.catch((error) => {
      if (error?.code === 'LOGIN_CLEANUP_UNCONFIRMED') throw error
    })
  }

  async function auth(input) {
    assert()
    const { source, action } = input ?? {}
    if (
      !sourceIds.includes(source) ||
      !['token', 'login', 'finish', 'cancel', 'disconnect'].includes(action) ||
      Object.keys(input).some((key) => !['source', 'action'].includes(key))
    )
      throw fault('INVALID_AUTH')
    if (action === 'token') return { ready: true, source }
    if (action === 'disconnect') {
      invalidate(source)
      erase(source)
      if (source === 'jira') await stopLogin()
      return { state: 'disconnected' }
    }
    if (source !== 'jira') throw fault('INVALID_AUTH')
    if (action === 'cancel') {
      await stopLogin()
      statuses.set(source, {
        ...statuses.get(source),
        status: credentials.has(source) ? 'connected' : 'disconnected',
        detail: '登录已取消',
      })
      return { state: 'cancelled' }
    }
    if (action === 'login') {
      if (window || starting) throw fault('LOGIN_ALREADY_OPEN')
      const epoch = ++loginEpoch
      loginCancellation = new AbortController()
      const signal = AbortSignal.any([lifetime.signal, loginCancellation.signal])
      const pending = (async () => {
        const opened = await login(signal)
        if (loginEpoch !== epoch || signal.aborted) {
          await opened.close()
          throw fault('CANCELLED')
        }
        window = opened
        statuses.set(source, {
          ...statuses.get(source),
          status: 'login-pending',
          detail: '请在专用 Chrome 窗口登录 Jira，再点击完成登录',
        })
        return { state: 'login-pending' }
      })()
      starting = pending
      try {
        return await pending
      } finally {
        if (starting === pending) starting = undefined
      }
    }

    if (!window) throw fault('LOGIN_NOT_OPEN')
    const selected = window
    const epoch = loginEpoch
    const credentialEpoch = epochs.jira
    const cookie = await selected.cookie()
    assert()
    if (epoch !== loginEpoch) throw fault('CANCELLED')
    await accept('jira', cookie, 'cookie', credentialEpoch, loginCancellation?.signal ?? AbortSignal.abort())
    await stopLogin()
    return { state: 'connected' }
  }
  async function snapshot(signal = lifetime.signal) {
    assert()
    const started = { ...epochs }
    const result = await readTasks(
      async (source, path, readSignal) => {
        const selected = credentials.get(source)
        if (!selected) throw fault('NOT_CONNECTED')
        try {
          return await request(source, path, selected, readSignal)
        } catch (error) {
          if (error?.code === 'AUTH_REJECTED' && credentials.get(source) === selected) {
            invalidate(source)
            erase(source)
            statuses.set(source, {
              id: source,
              status: 'expired',
              detail: '登录或 Token 已失效，请重新连接',
              checkedAt: new Date().toISOString(),
            })
          }
          throw fault(safeCodes.has(error?.code) ? error.code : 'SOURCE_UNAVAILABLE')
        }
      },
      AbortSignal.any([lifetime.signal, signal]),
    )
    assert()
    // A concurrent disconnect/reconnect cannot publish results read using an old identity.
    if (
      sourceIds.some((source) => started[source] !== epochs[source] && result.states[source].state === 'ok')
    )
      throw fault('CANCELLED')
    const sources = status().map((source) =>
      result.states[source.id].state === 'error' && source.status === 'connected'
        ? { ...source, status: 'error', detail: result.states[source.id].code }
        : source,
    )
    return {
      mode: 'readonly',
      checkedAt: new Date().toISOString(),
      sources,
      tasks: result.tasks,
      partial: result.partial,
      notices: result.notices,
    }
  }
  async function close() {
    lifetime.abort()
    grants.clear()
    for (const source of sourceIds) invalidate(source)
    await stopLogin()
  }
  restore()
  return {
    status,
    auth,
    token: (source, value) => accept(source, value, 'token'),
    snapshot,
    close,
    authorize(source, grant) {
      assert()
      if (!sourceIds.includes(source) || !grant?.grantId) throw fault('INVALID_AUTH')
      for (const [id, kept] of grants) if (kept.expiresAt <= Date.now()) grants.delete(id)
      if (grants.size >= 64) grants.delete(grants.keys().next().value)
      grants.set(grant.grantId, { source, epoch: epochs[source], expiresAt: grant.expiresAt })
    },
    async connectToken(source, value, control, signal) {
      assert()
      const grant = grants.get(control?.grantId)
      grants.delete(control?.grantId)
      if (
        !grant ||
        grant.source !== source ||
        grant.expiresAt <= Date.now() ||
        grant.epoch !== epochs[source]
      )
        throw fault('AUTH_GRANT_EXPIRED')
      await accept(source, value, 'token', grant.epoch, signal)
    },
  }
}
