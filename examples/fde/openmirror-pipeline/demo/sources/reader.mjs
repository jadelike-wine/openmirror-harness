// Fixed service boundaries, matching CUE's Jira/GitLab source adapters. No write endpoints.
export const origins = Object.freeze({
  jira: 'https://jira.myhexin.com',
  gitlab: 'https://gitlab-outer.myhexin.com',
})
export const fault = (code) => Object.assign(new Error(code), { code })
const ticketOf = (value) => /\bB2CBASE-\d+\b/i.exec(value)?.[0].toUpperCase()
const text = (value, limit = 300) => (typeof value === 'string' ? value.slice(0, limit) : '')
const safeLink = (value, source) => {
  try {
    const url = new URL(value)
    if (url.hostname === new URL(origins[source]).hostname && url.protocol === 'http:')
      url.protocol = 'https:'
    return url.origin === origins[source] && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

export function sourceUrl(source, path) {
  const allowed =
    source === 'jira'
      ? path === '/myself' || path.startsWith('/search?')
      : source === 'gitlab' &&
        (path === '/user' || /^\/projects\/1382\/merge_requests(?:\?|\/\d+$)/.test(path))
  if (!allowed || path.includes('#') || /%2e|\.\.|\\/i.test(path)) throw fault('READ_ONLY_PATH_REFUSED')
  return `${origins[source]}${source === 'jira' ? '/rest/api/2' : '/api/v4'}${path}`
}

export async function sourceRequest(source, path, credential, signal, send = fetch) {
  const url = sourceUrl(source, path)
  if (!credential?.value) throw fault('NOT_CONNECTED')
  let response
  try {
    response = await send(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      headers: {
        accept: 'application/json',
        ...(source === 'gitlab'
          ? { 'private-token': credential.value }
          : credential.kind === 'cookie'
            ? { cookie: credential.value }
            : { authorization: `Bearer ${credential.value}` }),
      },
    })
  } catch {
    throw fault(signal.aborted ? 'CANCELLED' : 'NETWORK_UNAVAILABLE')
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel()
    throw fault('AUTH_REJECTED')
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw fault('SOURCE_UNAVAILABLE')
  }
  if (response.url && new URL(response.url).origin !== origins[source]) {
    await response.body?.cancel()
    throw fault('READ_ONLY_PATH_REFUSED')
  }
  let body = ''
  try {
    const decoder = new TextDecoder()
    let size = 0
    for await (const bytes of response.body) {
      size += bytes.length
      if (size > 2 * 1024 * 1024) throw fault('RESPONSE_TOO_LARGE')
      body += decoder.decode(bytes, { stream: true })
    }
    body += decoder.decode()
    const secrets = [credential.value, encodeURIComponent(credential.value)]
    if (credential.kind === 'cookie')
      secrets.push(
        ...credential.value
          .split(';')
          .map((part) => part.split('=').slice(1).join('=').trim())
          .filter((value) => value.length >= 4),
      )
    for (const secret of secrets) if (secret) body = body.split(secret).join('[redacted]')
    return JSON.parse(body)
  } catch {
    throw fault(signal.aborted ? 'CANCELLED' : 'INVALID_SOURCE_RESPONSE')
  }
}

export async function readTasks(request, signal) {
  const notices = []
  const states = {}
  const jira = async () => {
    const issues = []
    for (let page = 0; page < 3; page++) {
      signal.throwIfAborted()
      const params = new URLSearchParams({
        jql: 'project = B2CBASE AND summary ~ "openmirror" ORDER BY updated DESC',
        fields: 'summary,status,assignee,updated',
        startAt: String(page * 40),
        maxResults: '40',
      })
      const data = await request('jira', `/search?${params}`, signal)
      if (!Array.isArray(data?.issues) || !Number.isFinite(data.total)) throw fault('INVALID_SOURCE_RESPONSE')
      issues.push(...data.issues)
      if (issues.length >= data.total) break
      if (!data.issues.length || page === 2) notices.push('Jira 仅展示已读取的最近任务，结果未覆盖全部任务。')
    }
    return issues
  }
  const gitlab = async () => {
    const mrs = []
    for (let page = 1; page <= 3; page++) {
      signal.throwIfAborted()
      const data = await request(
        'gitlab',
        `/projects/1382/merge_requests?scope=all&state=all&per_page=40&page=${page}&order_by=updated_at&sort=desc`,
        signal,
      )
      if (!Array.isArray(data)) throw fault('INVALID_SOURCE_RESPONSE')
      mrs.push(...data)
      if (data.length < 40) break
      if (page === 3) notices.push('GitLab 仅展示已读取的最近 MR，结果未覆盖全部 MR。')
    }
    return mrs
  }
  const settled = await Promise.allSettled([jira(), gitlab()])
  signal.throwIfAborted()
  for (const [index, id] of ['jira', 'gitlab'].entries()) {
    const result = settled[index]
    states[id] =
      result.status === 'fulfilled'
        ? { state: 'ok' }
        : { state: 'error', code: result.reason?.code ?? 'SOURCE_UNAVAILABLE' }
  }
  const issues = settled[0].status === 'fulfilled' ? settled[0].value : []
  const mrs = settled[1].status === 'fulfilled' ? settled[1].value : []
  const tasks = new Map()
  for (const issue of issues) {
    if (!/^B2CBASE-\d+$/.test(issue.key ?? '')) continue
    const fields = issue.fields ?? {}
    tasks.set(issue.key, {
      id: issue.key,
      title: text(fields.summary),
      source: 'jira',
      jiraStatus: text(fields.status?.name, 80) || null,
      assignee: text(fields.assignee?.displayName, 100) || null,
      updatedAt: text(fields.updated, 80) || null,
      url: `${origins.jira}/browse/${issue.key}`,
      mrs: [],
    })
  }
  const selected = mrs
    .filter((mr) => {
      const key = ticketOf(`${mr.title} ${mr.source_branch}`)
      return tasks.has(key) || /openmirror/i.test(mr.title ?? '') || /^pipe\//.test(mr.source_branch ?? '')
    })
    .slice(0, 24)
  if (mrs.length && selected.length === 24)
    notices.push('MR 详情本次最多读取 24 条；未读取的历史详情不作为当前进度。')
  // A bounded pool avoids a burst against the source while reading actual pipeline states.
  let next = 0
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      while (next < selected.length) {
        const mr = selected[next++]
        if (!Number.isSafeInteger(mr.iid) || mr.iid < 1) continue
        const id = ticketOf(`${mr.title} ${mr.source_branch}`) ?? `gitlab:!${mr.iid}`
        let pipelineStatus = null
        try {
          const detail = await request('gitlab', `/projects/1382/merge_requests/${mr.iid}`, signal)
          pipelineStatus = text(detail.head_pipeline?.status, 50) || null
        } catch {
          if (signal.aborted) throw fault('CANCELLED')
          notices.push(`MR !${mr.iid} 的 CI 状态读取失败，当前进度未知。`)
        }
        if (!tasks.has(id))
          tasks.set(id, {
            id,
            title: text(mr.title),
            source: 'gitlab',
            jiraStatus: null,
            assignee: null,
            updatedAt: text(mr.updated_at, 80) || null,
            url: safeLink(mr.web_url, 'gitlab'),
            mrs: [],
          })
        const task = tasks.get(id)
        if (task.mrs.length < 4)
          task.mrs.push({
            iid: mr.iid,
            title: text(mr.title),
            state: text(mr.state, 50),
            draft: mr.draft === true || mr.work_in_progress === true,
            pipelineStatus,
            url: safeLink(mr.web_url, 'gitlab'),
          })
      }
    }),
  )
  const result = [...tasks.values()]
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, 40)
  if (tasks.size > result.length) notices.push('面板本次仅展示最近 40 个任务。')
  return {
    tasks: result,
    states,
    notices,
    partial: Object.values(states).some((state) => state.state !== 'ok') || notices.length > 0,
  }
}
