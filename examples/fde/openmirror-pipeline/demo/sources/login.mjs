// Dedicated human-operated login browser; never attach to a user's existing Chrome profile.
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fault, origins } from './reader.mjs'

export async function openJiraLogin(signal) {
  if (process.platform !== 'darwin') throw fault('LOGIN_BROWSER_UNSUPPORTED')
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'agh-jira-login-'))
  const child = spawn(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    [
      `--user-data-dir=${directory}`,
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--new-window',
      `${origins.jira}/login.jsp`,
    ],
    {
      stdio: 'ignore',
      env: Object.fromEntries(
        ['HOME', 'TMPDIR', 'PATH', 'LANG']
          .filter((key) => process.env[key])
          .map((key) => [key, process.env[key]]),
      ),
    },
  )
  let ended = false
  let socket
  let closing
  child.once('exit', () => {
    ended = true
  })
  child.once('error', () => {
    ended = true
  })
  async function close() {
    closing ??= (async () => {
      socket?.close()
      if (!ended) {
        const exited = new Promise((resolve) => child.once('exit', resolve))
        child.kill('SIGTERM')
        await Promise.race([exited, delay(2000)])
        if (!ended) {
          child.kill('SIGKILL')
          await Promise.race([exited, delay(2000)])
        }
      }
      if (!ended) throw fault('LOGIN_CLEANUP_UNCONFIRMED')
      // Never remove a live browser's profile or any profile we did not create.
      if (ended) await rm(directory, { recursive: true, force: true })
    })()
    return closing
  }
  const abort = () => {
    void close().catch(() => {})
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    let endpoint
    const deadline = Date.now() + 15000
    while (Date.now() < deadline && !ended) {
      signal.throwIfAborted()
      try {
        const [port, path] = (await readFile(join(directory, 'DevToolsActivePort'), 'utf8'))
          .trim()
          .split('\n')
        if (/^\d{1,5}$/.test(port) && /^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(path)) {
          endpoint = `ws://127.0.0.1:${port}${path}`
          break
        }
      } catch {
        /* Chrome has not published its private debugging endpoint yet. */
      }
      await delay(100, undefined, { signal })
    }
    if (!endpoint || ended) throw fault('LOGIN_BROWSER_UNAVAILABLE')
    socket = new WebSocket(endpoint)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(fault('LOGIN_BROWSER_UNAVAILABLE')), 5000)
      socket.addEventListener(
        'open',
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true },
      )
      socket.addEventListener(
        'error',
        () => {
          clearTimeout(timer)
          reject(fault('LOGIN_BROWSER_UNAVAILABLE'))
        },
        { once: true },
      )
    })
    let sequence = 0
    const waiting = new Map()
    socket.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data)
        const pending = waiting.get(data.id)
        if (!pending) return
        waiting.delete(data.id)
        clearTimeout(pending.timer)
        if (data.error) pending.reject(fault('LOGIN_BROWSER_UNAVAILABLE'))
        else pending.resolve(data.result)
      } catch {
        /* Protocol diagnostics never include browser content or cookies. */
      }
    })
    socket.addEventListener('close', () => {
      for (const pending of waiting.values()) {
        clearTimeout(pending.timer)
        pending.reject(fault('LOGIN_BROWSER_CLOSED'))
      }
      waiting.clear()
    })
    function call(method, params = {}, sessionId) {
      signal.throwIfAborted()
      if (ended || socket.readyState !== WebSocket.OPEN) return Promise.reject(fault('LOGIN_BROWSER_CLOSED'))
      return new Promise((resolve, reject) => {
        const id = ++sequence
        const timer = setTimeout(() => {
          waiting.delete(id)
          reject(fault('LOGIN_BROWSER_UNAVAILABLE'))
        }, 5000)
        waiting.set(id, { resolve, reject, timer })
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
      })
    }
    return {
      async cookie() {
        const { targetInfos } = await call('Target.getTargets')
        const target = targetInfos.find(
          (entry) =>
            entry.type === 'page' &&
            (() => {
              try {
                return new URL(entry.url).origin === origins.jira
              } catch {
                return false
              }
            })(),
        )
        if (!target) throw fault('LOGIN_NOT_ON_JIRA')
        const { sessionId } = await call('Target.attachToTarget', {
          targetId: target.targetId,
          flatten: true,
        })
        try {
          const { cookies } = await call(
            'Network.getCookies',
            { urls: [`${origins.jira}/rest/api/2/myself`] },
            sessionId,
          )
          return cookies
            .sort((a, b) => b.path.length - a.path.length)
            .map((cookie) => `${cookie.name}=${cookie.value}`)
            .join('; ')
        } finally {
          await call('Target.detachFromTarget', { sessionId }).catch(() => {})
        }
      },
      async close() {
        signal.removeEventListener('abort', abort)
        await close()
      },
    }
  } catch {
    signal.removeEventListener('abort', abort)
    await close()
    throw fault(signal.aborted ? 'CANCELLED' : 'LOGIN_BROWSER_UNAVAILABLE')
  }
}
