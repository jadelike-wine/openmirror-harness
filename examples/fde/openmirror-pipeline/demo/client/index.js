import { Banner, Button, MetaText, PageHeader, Tag } from '@agnes/web-ui'
import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createDashboardController } from './controller.js'

const labels = {
  running: '运行中',
  paused: '已暂停',
  completed: '已完成',
  blocked: '已阻断',
  failed: '失败',
  pending: '待执行',
}
const stateLabel = (status) => labels[status] ?? status
const json = (value) => JSON.stringify(value, null, 2)
const time = (value) => new Date(value).toLocaleString('zh-CN')

function Receipt({ state, retry }) {
  const { receipt, error, pending, busy } = state
  const uncertain = receipt?.state === 'unknown'
  const approval = receipt?.state === 'approval-required'
  const retryable = pending && !uncertain && (approval || error)
  let message
  if (error) message = `请求失败：${error}`
  else if (approval)
    message = '请打开侧栏底部的 Approvals（审批），查看原生审批卡并允许一次，然后点击“重试原操作”。'
  else if (uncertain) message = '操作结果未知。请核对后端状态，当前页面不会重新发起操作。'
  else if (receipt?.state === 'refused') message = `操作被拒绝：${receipt.code ?? '后端未提供原因代码'}。`
  else if (receipt?.state === 'cancelled') message = '操作已取消。'
  else if (receipt?.state === 'running') message = '后端正在处理控制请求，正在读取操作回执…'
  if (!message) return null
  return h(
    Banner,
    {
      tone: error || uncertain || receipt?.state === 'refused' ? 'error' : 'warning',
      action: retryable ? h(Button, { onClick: retry, disabled: busy }, '重试原操作') : null,
    },
    h('p', null, message),
    pending ? h('p', { className: 'om-pipeline-id' }, `操作编号：${pending.operationId}`) : null,
  )
}

function RunDetail({ run }) {
  if (!run)
    return h('p', { className: 'om-pipeline-muted' }, '选择一个演示任务，点击“开始演示”查看完整流程。')
  return h(
    'div',
    null,
    h(
      'div',
      { className: 'om-pipeline-row' },
      h('strong', null, stateLabel(run.status)),
      h(MetaText, null, `${run.stageIndex} / ${run.stages.length} 阶段完成`),
    ),
    h('progress', { max: run.stages.length || 1, value: run.stageIndex, 'aria-label': '演示阶段进度' }),
    h('p', { className: 'om-pipeline-muted' }, `更新时间：${time(run.updatedAt)}`),
    h(
      'ol',
      { className: 'om-pipeline-stages' },
      ...run.stages.map((stage, index) =>
        h(
          'li',
          {
            key: stage.id,
            'aria-current': run.status === 'running' && index === run.stageIndex ? 'step' : undefined,
          },
          h(
            'div',
            { className: 'om-pipeline-row' },
            h('strong', null, stage.label),
            h(
              MetaText,
              null,
              index === run.stageIndex && run.status === 'running'
                ? '执行中（模拟）'
                : stateLabel(stage.status),
            ),
          ),
          stage.summary ? h('p', null, stage.summary) : null,
          stage.detail !== null
            ? h('details', null, h('summary', null, '查看演示阶段数据'), h('pre', null, json(stage.detail)))
            : null,
        ),
      ),
    ),
    h('h3', null, '演示结果'),
    run.result === null
      ? h('p', { className: 'om-pipeline-muted' }, '尚无结果。')
      : h(
          'div',
          null,
          h('p', { role: 'status' }, run.result.summary),
          h(
            'p',
            null,
            `安全检查：${run.result.gate?.decision === 'proceed' ? '通过' : '已拦截'} · 外部操作：${run.result.externalOperations ?? 0}`,
          ),
          run.result.reviewA
            ? h(
                'p',
                null,
                `模拟审查 A：${run.result.reviewA.verdict === 'pass' ? '通过' : '拒绝'} · 模拟审查 B：${run.result.reviewB?.verdict === 'pass' ? '通过' : '拒绝'}`,
              )
            : null,
          h('details', null, h('summary', null, '查看完整演示回执'), h('pre', null, json(run.result))),
        ),
  )
}

function Dashboard({ ctx }) {
  const binding = useSyncExternalStore(ctx.availability.subscribe, ctx.availability.getSnapshot)
  const controller = useRef(null)
  const [view, setView] = useState(null)
  const [taskId, setTaskId] = useState(null)
  const [historyId, setHistoryId] = useState(null)
  useEffect(() => {
    if (binding?.availability !== 'active') return
    const current = () => ctx.availability.getSnapshot() === binding
    const instance = createDashboardController({
      services: ctx.profile.services,
      current,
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
    return h(Banner, { tone: 'warning' }, '插件当前不可用，请检查插件启用和信任状态。')
  const state = view?.binding === binding ? view.state : { snapshot: null, busy: true }
  const snapshot = state.snapshot
  const tasks = snapshot?.tasks ?? []
  const selectedTask =
    tasks.find((task) => task.id === taskId) ?? tasks.find((task) => task.id.includes('DEMO')) ?? tasks[0]
  const activeRun = snapshot?.runs.find((run) => run.id === snapshot.activeRunId)
  const taskRun = snapshot?.runs.find((run) => run.taskId === selectedTask?.id)
  const run = snapshot?.runs.find((item) => item.id === historyId) ?? activeRun ?? taskRun
  const disabled = state.busy || !!state.pending || !!state.error || !snapshot
  const control = (action) => {
    setHistoryId(null)
    void controller.current?.control(action === 'start' ? { action, taskId: selectedTask.id } : { action })
  }
  return h(
    'main',
    { className: 'om-pipeline', 'aria-label': 'OpenMirror 7×24 本地演示' },
    h(PageHeader, {
      title: 'OpenMirror 7×24',
      description: '选择任务，观察阶段推进，查看演示交付结果。',
      actions: h(
        Button,
        { onClick: () => void controller.current?.refresh(), disabled: state.busy },
        '刷新状态',
      ),
    }),
    h(
      Banner,
      null,
      '本地模拟演示 · 使用固定任务和结果，不调用模型、Jira 或 GitLab。检查、提交与合并均为模拟数据。',
    ),
    h(Receipt, { state, retry: () => void controller.current?.retry() }),
    !snapshot
      ? h('p', { role: 'status' }, state.error ? '快照读取失败，可点击刷新状态重试。' : '正在读取演示任务…')
      : h(
          'div',
          { className: 'om-pipeline-layout' },
          h(
            'section',
            { className: 'om-pipeline-card', 'aria-label': '演示任务' },
            h('h2', null, '演示任务'),
            h(
              'ul',
              { className: 'om-pipeline-tasks' },
              ...tasks.map((task) =>
                h(
                  'li',
                  { key: task.id },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'om-pipeline-task',
                      'aria-pressed': selectedTask?.id === task.id,
                      onClick: () => {
                        setTaskId(task.id)
                        setHistoryId(null)
                      },
                    },
                    h('strong', null, task.title),
                    h('span', { className: 'om-pipeline-id' }, task.id),
                    h(
                      'span',
                      { className: 'om-pipeline-muted' },
                      task.agentSafe ? '可供智能体执行' : '需要人工处理',
                    ),
                  ),
                ),
              ),
            ),
            tasks.length === 0 ? h('p', null, '暂无演示任务。') : null,
          ),
          h(
            'section',
            { className: 'om-pipeline-card', 'aria-label': '当前进度' },
            h(
              'div',
              { className: 'om-pipeline-row' },
              h('h2', null, historyId ? '历史运行详情' : '当前进度'),
              h(Tag, { tone: 'info' }, '模拟'),
            ),
            historyId
              ? h(Button, { onClick: () => setHistoryId(null) }, '返回当前任务')
              : h(
                  'div',
                  { className: 'om-pipeline-actions' },
                  h(
                    Button,
                    {
                      appearance: 'primary',
                      disabled: disabled || !!activeRun || !selectedTask?.agentSafe,
                      onClick: () => control('start'),
                    },
                    '开始演示',
                  ),
                  h(
                    Button,
                    {
                      disabled: disabled || activeRun?.status !== 'running',
                      onClick: () => control('pause'),
                    },
                    '暂停',
                  ),
                  h(
                    Button,
                    {
                      disabled: disabled || activeRun?.status !== 'paused',
                      onClick: () => control('resume'),
                    },
                    '继续',
                  ),
                ),
            h(RunDetail, { run }),
          ),
        ),
    h(
      'section',
      { className: 'om-pipeline-card', 'aria-label': '运行历史' },
      h('h2', null, '运行历史'),
      !snapshot?.runs.length
        ? h('p', { className: 'om-pipeline-muted' }, '还没有演示运行。')
        : h(
            'ul',
            { className: 'om-pipeline-history' },
            ...snapshot.runs.map((item) =>
              h(
                'li',
                { key: item.id },
                h(
                  Button,
                  {
                    appearance: 'link',
                    'aria-pressed': run?.id === item.id,
                    onClick: () => setHistoryId(item.id),
                  },
                  item.taskId,
                ),
                h('span', null, stateLabel(item.status)),
                h('time', { dateTime: item.createdAt }, time(item.createdAt)),
                h('span', { className: 'om-pipeline-id' }, item.id),
              ),
            ),
          ),
    ),
  )
}

export function apply(ctx) {
  ctx.homeEntries.register({
    id: 'pipeline-dashboard',
    icon: 'plugin',
    titleKey: 'OpenMirror 7×24',
    order: 20,
    placement: 'primary',
    component: () => h(Dashboard, { ctx }),
  })
}
