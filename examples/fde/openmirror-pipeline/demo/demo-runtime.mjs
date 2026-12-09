// Deliberately has no dependency on sessions.mjs, process execution or network connectors.

import { decideGate } from './gate.mjs'
import fixture from './tasks.json' with { type: 'json' }

export const demoTasks = fixture.tasks.filter((task) => task.id.startsWith('B2CBASE-DEMO-'))
const KEY = 'demo-dashboard-v1'
const stageNames = [
  ['discover', '发现任务'],
  ['write', '模拟编写'],
  ['review-a', '模拟审查 A'],
  ['review-b', '模拟审查 B'],
  ['gate', '安全检查'],
  ['report', '本地结果'],
]
const initial = () => ({ version: 1, activeRunId: null, runs: [] })

export function createDemoRuntime(init, { automatic = true, intervalMs = 2500 } = {}) {
  let closed = false
  let timer
  let fault
  const assert = () => {
    if (closed || init.signal?.aborted) throw new Error('demo runtime closed')
    init.assertCurrent()
    if (fault) throw fault
  }
  const read = () => structuredClone(init.store.get(KEY) ?? initial())
  const update = (change) => {
    assert()
    return init.store.transaction(() => {
      const state = read()
      change(state)
      init.store.set(KEY, state)
      return state
    })
  }
  // Recovery never automatically replays work after a worker or machine restart.
  update((state) => {
    const run = state.runs.find((item) => item.id === state.activeRunId)
    if (run?.status === 'running') {
      run.status = 'paused'
      run.updatedAt = new Date().toISOString()
      run.recovery = '服务重启，运行已暂停；点击继续可从原阶段恢复。'
    }
  })
  const clear = () => {
    clearTimeout(timer)
    timer = undefined
  }
  const arm = () => {
    clear()
    if (!automatic || closed || read().runs[0]?.status !== 'running') return
    timer = setTimeout(() => {
      try {
        step()
        arm()
      } catch (error) {
        fault = error
        clear()
      }
    }, intervalMs)
  }
  function step() {
    assert()
    // A paused run is a stable snapshot, including timestamps and stage receipts.
    if (read().runs[0]?.status !== 'running') return
    update((state) => {
      const run = state.runs[0]
      const task = demoTasks.find((item) => item.id === run.taskId)
      const stage = run.stages[run.stageIndex]
      let detail = null
      if (stage.id === 'discover')
        detail = { taskId: task.id, source: 'local-fixture', agentSafe: task.agentSafe }
      if (stage.id === 'write') detail = task.write ?? { files: [], checks: [] }
      if (stage.id === 'review-a') detail = task.reviews?.['reviewer-a'] ?? null
      if (stage.id === 'review-b') detail = task.reviews?.['reviewer-b'] ?? null
      if (stage.id === 'gate') {
        detail = decideGate({
          task,
          write: task.write,
          reviewA: task.reviews?.['reviewer-a'],
          reviewB: task.reviews?.['reviewer-b'],
          reworkRounds: 3,
        })
        if (detail.decision !== 'proceed') {
          run.status = 'blocked'
          stage.status = 'blocked'
          run.result = {
            mode: 'demo',
            externalOperations: 0,
            gate: detail,
            summary: '本地演示已拦截；没有进行外部操作。',
          }
          state.activeRunId = null
        }
      }
      if (stage.id === 'report') {
        run.status = 'completed'
        run.result = {
          mode: 'demo',
          externalOperations: 0,
          summary: '本地演示完成；审查与检查均为模拟回执，未连接 Jira、推送代码或创建 MR。',
          write: task.write,
          reviewA: task.reviews['reviewer-a'],
          reviewB: task.reviews['reviewer-b'],
          gate: run.stages.find((item) => item.id === 'gate').detail,
        }
        detail = run.result
        state.activeRunId = null
      }
      stage.status = stage.status === 'blocked' ? 'blocked' : 'completed'
      stage.summary = stage.status === 'blocked' ? '未通过安全检查' : `${stage.label}完成（本地演示）`
      stage.detail = structuredClone(detail)
      if (stage.status === 'completed') run.stageIndex++
      run.updatedAt = new Date().toISOString()
    })
  }
  function snapshot() {
    assert()
    const state = read()
    return {
      mode: 'demo',
      tasks: demoTasks.map(({ id, title, agentSafe }) => ({ id, title, agentSafe })),
      activeRunId: state.activeRunId,
      runs: state.runs,
    }
  }
  function control(input) {
    assert()
    if (
      !input ||
      Object.keys(input).some((key) => !['action', 'taskId'].includes(key)) ||
      !['start', 'pause', 'resume'].includes(input.action)
    )
      throw new Error('Invalid demo control')
    if (input.action !== 'start' && input.taskId !== undefined) throw new Error('Invalid demo control')
    update((state) => {
      const active = state.runs.find((run) => run.id === state.activeRunId)
      if (input.action === 'start') {
        if (active) throw new Error('An active run already exists')
        if (!demoTasks.some((task) => task.id === input.taskId))
          throw new Error('Only a local demo task is allowed')
        const now = new Date().toISOString()
        const run = {
          id: crypto.randomUUID(),
          taskId: input.taskId,
          status: 'running',
          stageIndex: 0,
          createdAt: now,
          updatedAt: now,
          result: null,
          stages: stageNames.map(([id, label]) => ({
            id,
            label,
            status: 'pending',
            summary: '',
            detail: null,
          })),
        }
        state.runs = [run, ...state.runs].slice(0, 10)
        state.activeRunId = run.id
      } else {
        const required = input.action === 'pause' ? 'running' : 'paused'
        if (active?.status !== required) throw new Error(`No ${required} run to ${input.action}`)
        active.status = input.action === 'pause' ? 'paused' : 'running'
        active.updatedAt = new Date().toISOString()
      }
    })
    arm()
    return snapshot()
  }
  function close() {
    clear()
    closed = true
    init.signal?.removeEventListener('abort', close)
  }
  init.signal?.addEventListener('abort', close, { once: true })
  return { snapshot, control, step, close }
}
