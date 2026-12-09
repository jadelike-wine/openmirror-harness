import { Banner, Button, MetaText, PageHeader, SettingsInput, Tag } from '@agnes/web-ui'
import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createSourcesController } from './sources-controller.js'

const statusLabels = {
  disconnected: '未连接',
  connected: '已连接',
  expired: '凭证过期',
  error: '连接失败',
  'login-pending': '等待登录',
}
const date = (value) => (value ? new Date(value).toLocaleString('zh-CN') : '尚未检查')
function externalLink(url, title) {
  try {
    const parsed = new URL(url)
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return title
    return h('a', { href: parsed.href, target: '_blank', rel: 'noopener noreferrer' }, title)
  } catch {
    return title
  }
}

function Connection({ source, state, controller }) {
  const [token, setToken] = useState('')
  const id = source.id
  const label = id === 'jira' ? 'Jira' : 'GitLab'
  const active = state.credentialSource === id && state.credentialStatus !== 'closed'
  const ready = active && state.credentialStatus === 'ready'
  const disabled = state.busy || !!state.pending
  useEffect(() => {
    if (!ready) setToken('')
  }, [ready])
  const auth = (action) => {
    setToken('')
    void controller.current?.auth(id, action)
  }
  return h(
    'section',
    { className: 'om-sources-card', 'aria-label': `${label} 连接` },
    h(
      'div',
      { className: 'om-sources-row' },
      h('h2', null, label),
      h(
        Tag,
        { tone: source.status === 'connected' ? 'info' : 'warn' },
        statusLabels[source.status] ?? '未知状态',
      ),
    ),
    h('p', null, source.detail),
    h('p', { className: 'om-sources-muted' }, `检查时间：${date(source.checkedAt)}`),
    id === 'jira'
      ? h(
          'div',
          null,
          h('p', null, '打开本机 Chrome 后由你自行登录 Jira；登录完成后返回此页，点击“完成登录”。'),
          h(
            'div',
            { className: 'om-sources-actions' },
            h(
              Button,
              { disabled: disabled || source.status === 'login-pending', onClick: () => auth('login') },
              '自行登录 Jira',
            ),
            h(
              Button,
              { disabled: disabled || source.status !== 'login-pending', onClick: () => auth('finish') },
              '完成登录',
            ),
            h(
              Button,
              { disabled: disabled || source.status !== 'login-pending', onClick: () => auth('cancel') },
              '取消登录',
            ),
          ),
        )
      : null,
    h(
      'p',
      null,
      id === 'jira'
        ? '也可以使用 Jira Token。先准备安全输入通道，再粘贴凭证。'
        : '使用 GitLab Token 读取任务关联的合并请求和流水线状态。',
    ),
    h(
      'div',
      { className: 'om-sources-actions' },
      h(Button, { disabled, onClick: () => auth('token') }, '准备 Token 输入'),
      h(
        Button,
        { disabled: disabled || source.status === 'disconnected', onClick: () => auth('disconnect') },
        '断开连接',
      ),
    ),
    active
      ? h(
          'div',
          null,
          h(
            'p',
            { role: 'status' },
            state.credentialStatus === 'opening'
              ? '正在建立安全通道…'
              : state.credentialStatus === 'sending'
                ? '凭证已发送，正在验证…'
                : '安全通道就绪，请在 30 秒内输入并发送 Token。',
          ),
          h(
            'label',
            null,
            `${label} Token`,
            h(SettingsInput, {
              type: 'password',
              autoComplete: 'off',
              spellCheck: false,
              value: token,
              disabled: !ready,
              onChange: (event) => setToken(event.target.value),
              'aria-label': `${label} Token`,
            }),
          ),
          h(
            'div',
            { className: 'om-sources-actions' },
            h(
              Button,
              {
                appearance: 'primary',
                disabled: !ready || !token.trim(),
                onClick: () => {
                  const value = token
                  setToken('')
                  controller.current?.sendToken(value)
                },
              },
              '安全连接',
            ),
            h(
              Button,
              {
                onClick: () => {
                  setToken('')
                  controller.current?.closeCredentials()
                },
              },
              '关闭输入',
            ),
          ),
        )
      : null,
  )
}

function OperationNotice({ state, controller }) {
  const receipt = state.receipt
  const approval = receipt?.state === 'approval-required'
  const unknown = receipt?.state === 'unknown'
  const retryable = state.pending && !unknown && receipt?.state !== 'completed' && (approval || state.error)
  let message = state.error
  if (!message && approval) message = '请打开侧栏底部 Approvals，核对原生审批卡并允许一次，再重试原操作。'
  if (!message && unknown) message = '操作结果未知。请核对连接状态；不要重复提交凭证或创建新操作。'
  if (!message && receipt?.state === 'running') message = '连接操作处理中，正在读取原操作回执…'
  if (!message && receipt?.state === 'refused') message = '连接操作被拒绝，请检查插件权限和原生审批结果。'
  if (!message && receipt?.state === 'cancelled') message = '连接操作已取消。'
  if (!message) message = state.notice
  return message
    ? h(
        Banner,
        {
          tone: unknown || state.error ? 'error' : 'info',
          action: retryable
            ? h(
                Button,
                { disabled: state.busy, onClick: () => void controller.current?.retry() },
                '重试原操作',
              )
            : null,
        },
        h('p', null, message),
        state.pending
          ? h('p', { className: 'om-sources-id' }, `操作编号：${state.pending.operationId}`)
          : null,
      )
    : null
}

function SourcesPage({ ctx }) {
  const binding = useSyncExternalStore(ctx.availability.subscribe, ctx.availability.getSnapshot)
  const controller = useRef(null)
  const [view, setView] = useState(null)
  useEffect(() => {
    if (binding?.availability !== 'active') return
    const instance = createSourcesController({
      services: ctx.profile.services,
      streams: ctx.profile.streams,
      current: () => ctx.availability.getSnapshot() === binding,
      publish: (state) => setView({ binding, state }),
    })
    controller.current = instance
    void instance.refresh()
    return () => {
      instance.stop()
      if (controller.current === instance) controller.current = null
    }
  }, [ctx, binding])
  if (binding?.availability !== 'active')
    return h(Banner, { tone: 'warning' }, '插件不可用，请检查启用和信任状态。')
  const state = view?.binding === binding ? view.state : { snapshot: null, busy: true }
  const snapshot = state.snapshot
  const sources = snapshot?.sources ?? [
    { id: 'jira', status: 'unknown', detail: '尚未读取连接状态。', checkedAt: null },
    { id: 'gitlab', status: 'unknown', detail: '尚未读取连接状态。', checkedAt: null },
  ]
  return h(
    'main',
    { className: 'om-sources', 'aria-label': '真实任务（只读）' },
    h(PageHeader, {
      title: '真实任务（只读）',
      description: '读取 Jira 任务与关联的 GitLab 合并请求，显示来源返回的实际状态。',
      actions: h(
        Button,
        { disabled: state.busy, onClick: () => void controller.current?.refresh() },
        '刷新真实任务',
      ),
    }),
    h(
      Banner,
      null,
      '此页面只读，不执行任务、不推送代码、不创建或合并 MR。凭据保存在本机配置中（明文，仅当前用户可读），重启后自动恢复；点“断开连接”即删除。',
    ),
    h(OperationNotice, { state, controller }),
    h(
      'div',
      { className: 'om-sources-layout' },
      ...sources.map((source) => h(Connection, { key: source.id, source, state, controller })),
    ),
    h(
      'section',
      { className: 'om-sources-card', 'aria-label': '真实任务列表' },
      h(
        'div',
        { className: 'om-sources-row' },
        h('h2', null, '真实任务'),
        h(MetaText, null, `读取时间：${date(snapshot?.checkedAt)}`),
      ),
      snapshot?.partial ? h(Banner, { tone: 'warning' }, '当前结果不完整，请查看来源状态和提示。') : null,
      ...(snapshot?.notices ?? []).map((notice, index) =>
        h('p', { key: `${index}-${notice}`, role: 'status' }, notice),
      ),
      !snapshot
        ? h('p', { role: 'status' }, state.error ? '读取失败，请刷新重试。' : '正在读取来源状态…')
        : !snapshot.tasks.length
          ? h('p', null, '当前没有可展示的真实任务。请查看连接状态和来源提示。')
          : h(
              'ul',
              { className: 'om-sources-tasks' },
              ...snapshot.tasks.map((task) =>
                h(
                  'li',
                  { key: `${task.source}-${task.id}`, className: 'om-sources-card' },
                  h('h3', null, externalLink(task.url, `${task.id} · ${task.title}`)),
                  h(
                    'p',
                    null,
                    `来源：${task.source === 'jira' ? 'Jira' : 'GitLab'} · Jira 状态：${task.jiraStatus ?? '未提供'} · 经办人：${task.assignee ?? '未提供'}`,
                  ),
                  h('p', { className: 'om-sources-muted' }, `更新时间：${date(task.updatedAt)}`),
                  !task.mrs.length
                    ? h('p', null, '未返回关联的合并请求。')
                    : h(
                        'ul',
                        null,
                        ...task.mrs.map((mr) =>
                          h(
                            'li',
                            { key: `${mr.url}-${mr.iid}` },
                            externalLink(mr.url, `!${mr.iid} ${mr.title}`),
                            h(
                              'p',
                              null,
                              `状态：${mr.state} · ${mr.draft ? '草稿' : '非草稿'} · 流水线：${mr.pipelineStatus ?? '未提供'}`,
                            ),
                          ),
                        ),
                      ),
                ),
              ),
            ),
    ),
  )
}

export function apply(ctx) {
  ctx.homeEntries.register({
    id: 'pipeline-sources',
    icon: 'plugin',
    titleKey: '真实任务（只读）',
    order: 19,
    placement: 'primary',
    component: () => h(SourcesPage, { ctx }),
  })
}
