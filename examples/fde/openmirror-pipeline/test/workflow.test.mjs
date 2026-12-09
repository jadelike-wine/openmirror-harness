import assert from 'node:assert/strict'
import { test } from 'vitest'
import { decideGate, main, resolveTask } from '../index.mjs'
import {
  buildRunCommand,
  buildWriteCommands,
  buildReviewCommand,
  parseHeadlessResult,
  parseReviewVerdict,
  changedFiles,
  diffLineCount,
  loadConfig,
  runRealWrite,
  runRealReview,
  buildReworkBrief,
  buildReworkPrompt,
  mrNoteToFeedback,
  runRealRework,
  attributionTrailer,
} from '../sessions.mjs'
import { runWorkflow } from './harness.mjs'

// --- decideGate: pure circuit-breaker rules ---------------------------------

const write = {
  commitSha: 'abc',
  files: ['a.ts'],
  checks: ['typecheck:changed'],
}
const pass = (risk = 'low') => ({ verdict: 'pass', risk, issues: [], fixes: [] })

test('both reviewers pass with low risk -> proceed', () => {
  const r = decideGate({ task: { agentSafe: true }, write, reviewA: pass(), reviewB: pass() })
  assert.equal(r.decision, 'proceed')
  assert.equal(r.breaker, null)
})

test('a reject is reworkable while it has feedback and rounds remain', () => {
  const r = decideGate({
    task: { agentSafe: true },
    write,
    reviewA: pass(),
    reviewB: { verdict: 'reject', risk: 'medium', issues: ['x'], fixes: ['fix x'] },
  })
  assert.equal(r.decision, 'rework')
  assert.equal(r.breaker?.kind, 'review-reject')
})

test('a reject with no actionable feedback fails closed', () => {
  const r = decideGate({
    task: { agentSafe: true },
    write,
    reviewA: pass(),
    reviewB: { verdict: 'reject', risk: 'medium', issues: [], fixes: [] },
  })
  assert.equal(r.decision, 'reject')
  assert.equal(r.rework, false)
})

test('a high-risk finding blocks auto-merge even if verdict is pass', () => {
  const r = decideGate({
    task: { agentSafe: true },
    write,
    reviewA: pass('high'),
    reviewB: pass(),
  })
  assert.equal(r.decision, 'reject')
  assert.equal(r.breaker?.kind, 'high-risk')
})

test('non agent-safe task is rejected before any review', () => {
  const r = decideGate({ task: { agentSafe: false }, write, reviewA: pass(), reviewB: pass() })
  assert.equal(r.decision, 'reject')
  assert.equal(r.breaker?.kind, 'not-agent-safe')
})

test('missing write receipt rejects', () => {
  const r = decideGate({ task: { agentSafe: true }, write: null, reviewA: pass(), reviewB: pass() })
  assert.equal(r.decision, 'reject')
})

// --- full loop, driven through the public loop + tool ports -----------------

test('agent-safe task auto-submits a Draft MR on a scheduled run', async () => {
  const run = await runWorkflow(main, {
    input: '[openmirror-scheduled] Run the openmirror pipeline for task=B2CBASE-DEMO-001',
  })
  assert.equal(run.finished[0], 'completed')
  const data = run.checkpoint.state.data
  assert.equal(data.task.id, 'B2CBASE-DEMO-001')
  assert.equal(data.write.commitSha, 'a1b2c3d')
  assert.equal(data.gate.decision, 'proceed')
  // The account cannot merge — the pipeline submits a Draft MR and stops.
  assert.equal(data.merge.submitted, true)
  assert.equal(data.submit.draft, true)
  assert.ok(data.mrIid != null)
  assert.ok(run.calls.some((c) => c.name === 'openmirror_submit'))
})

test('interactive run gates merge on human approval', async () => {
  const run = await runWorkflow(main, {
    input: 'Run the openmirror pipeline for task=B2CBASE-DEMO-001 and stop before merging so I can approve',
    stopAtQuestion: true,
  })
  const data = run.checkpoint.state.data
  assert.equal(data.gate.decision, 'proceed')
  assert.ok(run.checkpoint.state.waiting, 'run parks at the merge confirmation')
  assert.ok(data.merge == null, 'no merge until the human answers')
})

test('a rejected task does not merge', async () => {
  const run = await runWorkflow(main, {
    input: '[openmirror-scheduled] Run the openmirror pipeline for task=B2CBASE-DEMO-REJECT',
  })
  const data = run.checkpoint.state.data
  assert.equal(data.task.id, 'B2CBASE-DEMO-REJECT')
  assert.equal(data.gate.decision, 'reject')
  assert.equal(data.merge, null)
})

test('a high-risk task does not merge', async () => {
  const run = await runWorkflow(main, {
    input: '[openmirror-scheduled] Run the openmirror pipeline for task=B2CBASE-DEMO-HIGH',
  })
  const data = run.checkpoint.state.data
  assert.equal(data.gate.decision, 'reject')
  assert.equal(data.merge, null)
})

test('a non agent-safe task is rejected at the gate', async () => {
  const run = await runWorkflow(main, {
    input: '[openmirror-scheduled] Run the openmirror pipeline for task=B2CBASE-DEMO-NOSAFE',
  })
  const data = run.checkpoint.state.data
  assert.equal(data.gate.decision, 'reject')
  assert.equal(data.gate.breaker?.kind, 'not-agent-safe')
  assert.equal(data.merge, null)
})

// --- task resolution: fixture row first, then a task discovered on Jira ------

test('resolveTask falls back to the task the discover stage resolved', () => {
  // fixture rows stay authoritative, so the deterministic tests keep their task
  assert.equal(resolveTask('B2CBASE-DEMO-001', { id: 'B2CBASE-DEMO-001', branch: 'ignored' }).write.commitSha, 'a1b2c3d')
  // real mode discovers on Jira: that task has no fixture row
  const live = { id: 'B2CBASE-LIVE-9', title: 'live', branch: 'pipe/B2CBASE-LIVE-9', source: 'jira', agentSafe: true, diffLines: 4 }
  const resolved = resolveTask('B2CBASE-LIVE-9', live)
  assert.equal(resolved.branch, 'pipe/B2CBASE-LIVE-9')
  assert.equal(resolved.ticket, 'B2CBASE-LIVE-9')
  assert.equal(resolved.agentSafe, true)
  // a task object for another id is never a substitute, and neither is a missing one
  assert.throws(() => resolveTask('B2CBASE-LIVE-9', { ...live, id: 'other' }), /Unknown task id/)
  assert.throws(() => resolveTask('B2CBASE-LIVE-9'), /Unknown task id/)
  // a discovered task that is not agent-safe keeps the flag the gate reads
  assert.equal(resolveTask('B2CBASE-LIVE-9', { ...live, agentSafe: false }).agentSafe, false)
})

test('loadConfig reads the shipped config from the package root', () => {
  const shipped = loadConfig()
  assert.equal(shipped.repo.defaultBranch, 'master-main')
  assert.ok(Array.isArray(shipped.checks) && shipped.checks.length > 0)
  // `repo.root: "auto"` means the checkout the run was launched from
  assert.equal(shipped.repo.root, process.cwd())
  process.env.OPENMIRROR_REPO_ROOT = '/tmp/om'
  try {
    assert.equal(loadConfig().repo.root, '/tmp/om')
  } finally {
    delete process.env.OPENMIRROR_REPO_ROOT
  }
})

test('buildWriteCommands uses the configured remote, not a hardcoded origin', () => {
  const gitlab = buildWriteCommands({ ...cfg, repo: { ...cfg.repo, remote: 'gitlab' } }, task)
  assert.deepEqual(gitlab.fetch, ['git', '-C', '/tmp/om', 'fetch', 'gitlab', 'master-main'])
  assert.equal(gitlab.worktreeAdd.at(-1), 'gitlab/master-main')
  assert.equal(gitlab.diff.at(-1), 'gitlab/master-main')
  // a plain checkout keeps origin
  assert.deepEqual(buildWriteCommands(cfg, task).fetch.slice(3), ['fetch', 'origin', 'master-main'])
})

// --- real write path: pure logic, scripted exec, no native agh binary -------

const cfg = {
  repo: { root: '/tmp/om', worktreesDir: '.wt', defaultBranch: 'master-main' },
  sessions: { node: 'node', agnesEntry: 'agh', writer: {} },
  checks: [{ argv0: 'typecheck', argv: ['pnpm', 'typecheck'] }],
}
const task = {
  id: 'B2CBASE-REAL-001',
  ticket: 'B2CBASE-REAL-001',
  title: 'real task',
  source: 'issues',
  branch: 'pipe/B2CBASE-REAL-001',
  agentSafe: true,
  diffLines: 9,
}

test('buildRunCommand emits agh -p argv; leaves model unset without a route', () => {
  const argv = buildRunCommand(cfg, task)
  assert.deepEqual(argv.slice(0, 2), ['node', 'agh'])
  assert.ok(argv.includes('-p'))
  assert.deepEqual(argv.slice(argv.indexOf('--mode'), argv.indexOf('--mode') + 2), ['--mode', 'json'])
  assert.equal(argv[argv.indexOf('--cwd') + 1], '/tmp/om/.wt/pipe_B2CBASE-REAL-001')
  // no model in config and no env override -> the flag is omitted entirely
  assert.ok(!argv.includes('--model'))
  assert.match(argv[argv.indexOf('-p') + 1], /B2CBASE-REAL-001: real task/)
  // the writer is told to sign commits with the pipeline attribution trailer
  assert.match(argv[argv.indexOf('-p') + 1], /Agent: Codex, Model: gpt-6\.1-sol/)
})

test('buildRunCommand takes the writer model route from the env override', () => {
  const cfgWithModel = { ...cfg, sessions: { ...cfg.sessions, writer: { model: 'route-x/model-y' } } }
  const argv = buildRunCommand(cfgWithModel, task)
  assert.deepEqual(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 2), ['--model', 'primary=route-x/model-y'])
})

test('parseHeadlessResult reads the last result record (JSONL stream)', () => {
  const jsonl = [
    JSON.stringify({ type: 'start', runId: 'r1' }),
    JSON.stringify({ type: 'event', seq: 1 }),
    JSON.stringify({ type: 'result', reason: 'completed', eventsComplete: true, lastSeq: 42 }),
  ].join('\n')
  const r = parseHeadlessResult(jsonl)
  assert.equal(r.ok, true)
  assert.equal(r.reason, 'completed')
  assert.equal(r.lastSeq, 42)
})

test('parseHeadlessResult reads an agnes-cli-result/v1 object after notice lines', () => {
  const out = [
    'Session: agnes:local:local-dev:cli:workspace:abc',
    'agh: notice session_activity',
    JSON.stringify({ v: 'agnes-cli-result/v1', sessionId: 's', reason: 'completed', exitCode: 0, lastSeq: 56, text: 'done' }),
  ].join('\n')
  const r = parseHeadlessResult(out)
  assert.equal(r.ok, true)
  assert.equal(r.reason, 'completed')
  assert.equal(r.lastSeq, 56)
})

test('parseHeadlessResult flags a failed or missing result', () => {
  assert.equal(parseHeadlessResult(JSON.stringify({ type: 'result', reason: 'error' })).ok, false)
  const cliErr = parseHeadlessResult(JSON.stringify({ v: 'agnes-cli-result/v1', reason: 'error', error: { code: 'TRANSPORT' } }))
  assert.equal(cliErr.ok, false)
  assert.equal(cliErr.error, 'TRANSPORT')
  const missing = parseHeadlessResult('{"type":"event","seq":1}\n')
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'no-result-line')
})

test('changedFiles and diffLineCount parse git output', () => {
  assert.deepEqual(changedFiles(' M a.ts\n?? b.ts\nR  old -> new\n'), ['a.ts', 'b.ts', 'old -> new'])
  assert.equal(diffLineCount('3\t2\ta.ts\n10\t0\tb.ts\n'), 15)
})

test('runRealWrite assembles a receipt from a scripted exec', async () => {
  const jsonl = JSON.stringify({ type: 'result', reason: 'completed', eventsComplete: true, lastSeq: 7 })
  const exec = async (argv) => {
    const bin = argv[0]
    if (bin === 'git') {
      // argv shape: [git, -C, <root>, <cmd>, ...] so the subcommand is argv[3]
      const cmd = argv[3]
      if (cmd === 'status') return { code: 0, stdout: ' M a.ts\n?? b.ts\n', stderr: '' }
      if (cmd === 'rev-parse') return { code: 0, stdout: 'deadbeef\n', stderr: '' }
      if (cmd === 'diff') return { code: 0, stdout: '3\t2\ta.ts\n', stderr: '' }
      if (cmd === 'worktree') return { code: 0, stdout: 'Prepared worktree', stderr: '' }
      if (cmd === 'add') return { code: 0, stdout: '', stderr: '' }
      if (cmd === 'commit') return { code: 0, stdout: '[branch 1 commit]', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
    if (bin === 'pnpm') return { code: 0, stdout: 'ok', stderr: '' }
    // node -> agh run (the headless coding session)
    return { code: 0, stdout: jsonl, stderr: '' }
  }
  const receipt = await runRealWrite(exec, task, cfg)
  assert.equal(receipt.status, 'committed')
  assert.equal(receipt.commitSha, 'deadbeef')
  assert.deepEqual(receipt.files, ['a.ts', 'b.ts'])
  assert.equal(receipt.diffLines, 5)
  assert.deepEqual(receipt.checks, ['typecheck'])
  assert.equal(receipt.branch, task.branch)
})

test('runRealWrite reports a failed headless session without committing', async () => {
  const exec = async (argv) => {
    const bin = argv[0]
    if (bin === 'node') return { code: 1, stdout: JSON.stringify({ type: 'result', reason: 'budget' }), stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const out = await runRealWrite(exec, task, cfg)
  assert.equal(out.skipped, true)
  assert.equal(out.failed, true)
  assert.match(out.reason, /did not complete/)
})

test('runRealWrite runs configured checks and marks failures in the receipt', async () => {
  const jsonl = JSON.stringify({ type: 'result', reason: 'completed', eventsComplete: true })
  const exec = async (argv) => {
    const bin = argv[0]
    if (bin === 'node') return { code: 0, stdout: jsonl, stderr: '' }
    if (bin === 'git') {
      // argv shape: [git, -C, <root>, <cmd>, ...] so the subcommand is argv[3]
      const cmd = argv[3]
      if (cmd === 'status') return { code: 0, stdout: ' M a.ts\n', stderr: '' }
      if (cmd === 'rev-parse') return { code: 0, stdout: 'abc\n', stderr: '' }
      if (cmd === 'diff') return { code: 0, stdout: '1\t0\ta.ts\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
    if (bin === 'pnpm') return { code: 2, stdout: '', stderr: 'typecheck failed' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const receipt = await runRealWrite(exec, task, cfg)
  assert.equal(receipt.status, 'committed')
  assert.deepEqual(receipt.checks, ['typecheck (exit 2)'])
})

// --- real review path: fixed-template sessions, scripted exec ---------------

const reviewCfg = {
  repo: { root: '/tmp/om', worktreesDir: '.wt', defaultBranch: 'master-main' },
  sessions: {
    node: 'node',
    agnesEntry: 'agh',
    'reviewer-a': { model: 'route-a/model-a', tools: ['read', 'grep', 'shell'], maxTurns: 80, timeoutMs: 900000 },
    'reviewer-b': { tools: ['read', 'grep', 'shell'] },
  },
}

const PASS_REVIEW = [
  '### 结论：通过',
  '### 风险：低',
  '### 做了什么：新增 hello.txt',
  '### 问题：无',
  '### 残余风险：未跑完整测试',
  '### 验证：git diff 人工核对',
].join('\n')

test('buildReviewCommand emits agh -p argv with slot model and tool allowlist', () => {
  const argv = buildReviewCommand(reviewCfg, task, 'reviewer-a', 'diff --git a/hello.txt')
  assert.deepEqual(argv.slice(0, 2), ['node', 'agh'])
  assert.equal(argv[argv.indexOf('--model') + 1], 'primary=route-a/model-a')
  assert.equal(argv[argv.indexOf('--tools') + 1], 'read,grep,shell')
  assert.equal(argv[argv.indexOf('--cwd') + 1], '/tmp/om/.wt/pipe_B2CBASE-REAL-001')
  assert.match(argv[argv.indexOf('-p') + 1], /你是代码审查器/)
  assert.match(argv[argv.indexOf('-p') + 1], /### 结论：通过 \/ 打回/)
  // slot without a model -> flag omitted (profile default route)
  assert.ok(!buildReviewCommand(reviewCfg, task, 'reviewer-b', '').includes('--model'))
})

test('parseReviewVerdict maps a pass template to the gate shape', () => {
  const v = parseReviewVerdict(PASS_REVIEW)
  assert.equal(v.verdict, 'pass')
  assert.equal(v.risk, 'low')
  assert.deepEqual(v.issues, [])
  assert.equal(v.valid, true)
})

test('parseReviewVerdict is fail-closed on missing/odd conclusions and reject without actions', () => {
  const gibberish = parseReviewVerdict('some free-form answer with no headings')
  assert.equal(gibberish.verdict, 'reject')
  assert.equal(gibberish.valid, false)
  const emptyReject = parseReviewVerdict('### 结论：打回\n### 风险：中\n### 问题：无\n')
  assert.equal(emptyReject.verdict, 'reject')
  assert.equal(emptyReject.valid, false) // reject needs >=1 actionable item (Appendix C)
  const reject = parseReviewVerdict('### 结论：打回\n### 风险：高\n### 问题：\n- hello.txt 行尾多了空格 (hello.txt:1)\n- 补回归测试\n')
  assert.equal(reject.risk, 'high')
  assert.equal(reject.valid, true)
  assert.equal(reject.issues.length, 2)
  assert.deepEqual(reject.fixes, reject.issues)
})

test('runRealReview diffs, runs the session and parses its verdict text', async () => {
  const resultRecord = JSON.stringify({ v: 'agnes-cli-result/v1', reason: 'completed', lastSeq: 9, text: PASS_REVIEW })
  const seen = []
  const exec = async (argv) => {
    seen.push(argv[0].split('/').pop())
    if (argv[0] === 'git') {
      // [git, -C, wt, diff, master-main]
      if (argv[3] === 'diff') return { code: 0, stdout: 'diff --git a/hello.txt b/hello.txt\n+hello\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
    return { code: 0, stdout: resultRecord, stderr: '' }
  }
  const out = await runRealReview(exec, task, reviewCfg, 'reviewer-a')
  assert.equal(out.slot, 'reviewer-a')
  assert.equal(out.verdict, 'pass')
  assert.equal(out.valid, true)
  assert.deepEqual(seen.slice(0, 2), ['git', 'node'])
})

test('runRealReview skips when the session does not complete', async () => {
  const exec = async (argv) => {
    if (argv[0] === 'git') return { code: 0, stdout: 'diff', stderr: '' }
    return { code: 1, stdout: JSON.stringify({ v: 'agnes-cli-result/v1', reason: 'error', error: { code: 'TRANSPORT' } }), stderr: '' }
  }
  const out = await runRealReview(exec, task, reviewCfg, 'reviewer-b')
  assert.equal(out.skipped, true)
  assert.equal(out.failed, true)
  assert.match(out.reason, /did not complete/)
})

// --- rework loop: reviewer + MR feedback -> writer rework -------------------

test('buildReworkBrief combines reviewer and MR feedback', () => {
  const brief = buildReworkBrief({
    reviews: [
      { slot: 'reviewer-a', issues: ['缺少边界用例'], fixes: ['加 null 输入测试'] },
      { slot: 'reviewer-b', issues: [], fixes: [] },
    ],
    mrNotes: ['liujinyang: fmt:check failed, run pnpm run fmt'],
    gate: { reason: 'reworkable rejection' },
  })
  assert.match(brief, /reviewer-a.*缺少边界用例/s)
  assert.match(brief, /liujinyang.*fmt:check/s)
  assert.match(brief, /reworkable rejection/)
})

test('mrNoteToFeedback keeps actionable notes, skips system and noise', () => {
  assert.equal(mrNoteToFeedback({ system: true, body: 'approved' }), null)
  assert.equal(mrNoteToFeedback({ body: 'LGTM' }), null)
  const f = mrNoteToFeedback({ author: { username: 'liujinyang' }, body: 'fmt:check failed, run pnpm run fmt\n\ndetails here' })
  assert.match(f, /liujinyang: fmt:check failed/)
  assert.match(f, /…/)
})

test('runRealRework commits with attribution trailer and reworked status', async () => {
  const jsonl = JSON.stringify({ type: 'result', reason: 'completed', eventsComplete: true })
  const exec = async (argv) => {
    if (argv[0] === 'git') {
      const cmd = argv[3]
      if (cmd === 'status') return { code: 0, stdout: ' M a.ts\n', stderr: '' }
      if (cmd === 'rev-parse') return { code: 0, stdout: 'cafe123\n', stderr: '' }
      if (cmd === 'log') return { code: 0, stdout: 'fix stuff\n\nAgent: Wrong, Model: other\n', stderr: '' }
      if (cmd === 'diff') return { code: 0, stdout: '1\t0\ta.ts\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
    return { code: 0, stdout: jsonl, stderr: '' }
  }
  const receipt = await runRealRework(exec, task, cfg, 'fix the feedback')
  assert.equal(receipt.status, 'reworked')
  assert.equal(receipt.commitSha, 'cafe123')
})

test('decideGate returns rework on a feedback-bearing rejection within budget', () => {
  const rej = { verdict: 'reject', risk: 'low', issues: ['missing test'], fixes: ['add test'] }
  const g = decideGate({ task: { agentSafe: true }, write, reviewA: pass(), reviewB: rej, reworkRounds: 0 })
  assert.equal(g.decision, 'rework')
  assert.equal(g.rework, true)
  // at budget: same rejection is a terminal reject
  const g2 = decideGate({ task: { agentSafe: true }, write, reviewA: pass(), reviewB: rej, reworkRounds: 3 })
  assert.equal(g2.decision, 'reject')
  // high-risk finding is never reworkable
  const g3 = decideGate({ task: { agentSafe: true }, write, reviewA: pass('high'), reviewB: rej })
  assert.equal(g3.decision, 'reject')
})

test('attribution trailer is fixed to the Codex/gpt-6.1-sol convention', () => {
  assert.equal(attributionTrailer({}), 'Agent: Codex, Model: gpt-6.1-sol')
  assert.equal(attributionTrailer({ attribution: { agent: 'X', model: 'Y' } }), 'Agent: X, Model: Y')
})

// Dashboard execution is intentionally isolated from sessions.mjs and all live connectors.
import { createDemoRuntime } from '../demo/demo-runtime.mjs'

function demoStore() {
  const data = new Map()
  return {
    get: (key) => structuredClone(data.get(key)),
    set: (key, value) => data.set(key, structuredClone(value)),
    transaction: (work) => work(),
  }
}

test('dashboard start/pause/resume persists progress and produces only a simulated receipt', () => {
  const store = demoStore()
  const runtime = createDemoRuntime({ store, assertCurrent() {} }, { automatic: false })
  const taskId = 'B2CBASE-DEMO-001'
  runtime.control({ action: 'start', taskId })
  assert.throws(() => runtime.control({ action: 'start', taskId }), /active run/)
  runtime.step()
  runtime.control({ action: 'pause' })
  const paused = runtime.snapshot()
  runtime.step()
  assert.deepEqual(runtime.snapshot(), paused)
  runtime.close()
  const restored = createDemoRuntime({ store, assertCurrent() {} }, { automatic: false })
  assert.equal(restored.snapshot().runs[0].status, 'paused')
  restored.control({ action: 'resume' })
  for (let i = 0; i < 10; i++) restored.step()
  const done = restored.snapshot().runs[0]
  assert.equal(done.status, 'completed')
  assert.equal(done.result.mode, 'demo')
  assert.equal(done.result.externalOperations, 0)
  assert.equal(done.result.gate.decision, 'proceed')
  assert.equal(done.stages.filter((stage) => stage.status === 'completed').length, done.stages.length)
  restored.close()
})

test('dashboard rejects live tasks and mode selectors, fails closed on unsafe fixtures and recovers running work as paused', () => {
  const store = demoStore()
  let runtime = createDemoRuntime({ store, assertCurrent() {} }, { automatic: false })
  assert.throws(() => runtime.control({ action: 'start', taskId: 'B2CBASE-3758' }), /demo task/)
  assert.throws(
    () => runtime.control({ action: 'start', taskId: 'B2CBASE-DEMO-001', mode: 'real' }),
    /control/,
  )
  runtime.control({ action: 'start', taskId: 'B2CBASE-DEMO-HIGH' })
  runtime.step()
  runtime.close()
  runtime = createDemoRuntime({ store, assertCurrent() {} }, { automatic: false })
  assert.equal(runtime.snapshot().runs[0].status, 'paused')
  runtime.control({ action: 'resume' })
  for (let i = 0; i < 10; i++) runtime.step()
  assert.equal(runtime.snapshot().runs[0].status, 'blocked')
  assert.equal(runtime.snapshot().runs[0].result.gate.decision, 'reject')
  assert.equal(
    runtime.snapshot().runs[0].stageIndex,
    runtime.snapshot().runs[0].stages.filter((stage) => stage.status === 'completed').length,
  )
  assert.throws(() => runtime.control({ action: 'resume' }), /paused/)
  for (const taskId of ['B2CBASE-DEMO-REJECT', 'B2CBASE-DEMO-NOSAFE']) {
    runtime.control({ action: 'start', taskId })
    for (let i = 0; i < 10; i++) runtime.step()
    assert.equal(runtime.snapshot().runs[0].status, 'blocked')
  }
  for (let i = 0; i < 12; i++) {
    runtime.control({ action: 'start', taskId: 'B2CBASE-DEMO-001' })
    for (let j = 0; j < 10; j++) runtime.step()
  }
  assert.equal(runtime.snapshot().runs.length, 10)
  runtime.close()
  assert.throws(() => runtime.control({ action: 'start', taskId: 'B2CBASE-DEMO-001' }), /closed/)
})

import { vi } from 'vitest'
import { demoServices } from '../demo/demo-services.mjs'
import demoManifest from '../demo/package.json' with { type: 'json' }

test('dashboard progresses without a client and stops on pause, revocation and unload without live capabilities', () => {
  vi.useFakeTimers()
  const signal = new AbortController()
  const store = demoStore()
  const runtime = createDemoRuntime({ store, signal: signal.signal, assertCurrent() {} }, { intervalMs: 100 })
  try {
    runtime.control({ action: 'start', taskId: 'B2CBASE-DEMO-001' })
    vi.advanceTimersByTime(200)
    assert.equal(runtime.snapshot().runs[0].stageIndex, 2)
    runtime.control({ action: 'pause' })
    const paused = runtime.snapshot()
    vi.advanceTimersByTime(1000)
    assert.deepEqual(runtime.snapshot(), paused)
    runtime.control({ action: 'resume' })
    vi.advanceTimersByTime(100)
    assert.equal(runtime.snapshot().runs[0].stageIndex, 3)
    signal.abort()
    const saved = store.get('demo-dashboard-v1')
    vi.advanceTimersByTime(1000)
    assert.deepEqual(store.get('demo-dashboard-v1'), saved)
    assert.throws(() => runtime.snapshot(), /closed/)
    const caps = demoManifest.agnes.plugins[0].capabilities
    for (const forbidden of ['exec', 'network', 'model', 'filesystem'])
      assert.equal(caps[forbidden], undefined)
    for (const service of demoServices)
      assert.deepEqual(
        caps.services.find((entry) => entry.name === service.name),
        service,
      )
  } finally {
    runtime.close()
    vi.useRealTimers()
  }
})

import { createSourceRuntime } from '../demo/sources/runtime.mjs'
import { readTasks } from '../demo/sources/reader.mjs'

test('real sources use only fixed GET reads, join actual Jira/MR/CI facts and never fabricate progress', async () => {
  const calls = []
  const request = async (source, path) => {
    calls.push([source, path])
    if (source === 'jira') return { issues: [{ key: 'B2CBASE-123', fields: { summary: 'openmirror-test', status: { name: '开发中' }, updated: '2026-12-08T01:00:00Z', assignee: { displayName: 'Synthetic' } } }], total: 1 }
    if (path.includes('/merge_requests/')) return { head_pipeline: { status: 'running' } }
    return [{ iid: 9, title: 'openmirror-B2CBASE-123 test', source_branch: 'pipe/B2CBASE-123', state: 'opened', draft: true, web_url: 'http://gitlab-outer.myhexin.com/10jqka/aigc/open-mirror-app/-/merge_requests/9' }]
  }
  const result = await readTasks(request, new AbortController().signal)
  assert.equal(result.tasks[0].jiraStatus, '开发中')
  assert.equal(result.tasks[0].mrs[0].pipelineStatus, 'running')
  assert.equal(result.tasks[0].mrs[0].draft, true)
  assert.equal(result.tasks[0].percent, undefined)
  assert.ok(calls.every(([source, path]) => (source === 'jira' && path.startsWith('/search?')) || (source === 'gitlab' && path.startsWith('/projects/1382/merge_requests'))))
})

test('source auth keeps secrets out of snapshots, refuses unsupported commands, preserves an existing connection on failed replacement and cancels stale logins', async () => {
  let done
  let closed = 0
  const secret = 'synthetic-only-test-token'
  const runtime = createSourceRuntime({
    request: async (_source, path, credential) => {
      if (credential.value !== secret) throw Object.assign(new Error('never expose credential values'), { code: 'AUTH_REJECTED' })
      if (path === '/user') return { username: 'synthetic' }
      if (path === '/myself') return { displayName: 'synthetic' }
      return []
    },
    login: async () => ({ cookie: () => new Promise((resolve) => { done = resolve }), close: async () => { closed++ } }),
  })
  await runtime.token('gitlab', secret)
  assert.equal(runtime.status().find((source) => source.id === 'gitlab').status, 'connected')
  await assert.rejects(runtime.token('gitlab', 'bad'), /AUTH_REJECTED/)
  assert.equal(runtime.status().find((source) => source.id === 'gitlab').status, 'connected')
  assert.ok(!JSON.stringify(runtime.status()).includes(secret))
  await assert.rejects(runtime.auth({ source: 'gitlab', action: 'push' }), /INVALID_AUTH/)
  await runtime.auth({ source: 'jira', action: 'login' })
  const finish = runtime.auth({ source: 'jira', action: 'finish' })
  await runtime.auth({ source: 'jira', action: 'cancel' })
  done(secret)
  await assert.rejects(finish, /CANCELLED/)
  assert.equal(runtime.status().find((source) => source.id === 'jira').status, 'disconnected')
  await runtime.close()
  assert.ok(closed > 0)
  assert.ok(!JSON.stringify(runtime.status()).includes(secret))
})

import { sourceRequest, sourceUrl } from '../demo/sources/reader.mjs'

test('source transport refuses write paths and redirects, bounds reads and redacts reflected credentials', async () => {
  for (const [source, path] of [['jira', '/issue/B2CBASE-1/transitions'], ['gitlab', '/projects/1382/merge_requests/1/merge'], ['gitlab', '/projects/1382/merge_requests/../variables']]) assert.throws(() => sourceUrl(source, path), /READ_ONLY_PATH_REFUSED/)
  const token = 'synthetic-readonly-key'
  const signal = new AbortController().signal
  const value = await sourceRequest('gitlab', '/user', { kind: 'token', value: token }, signal, async (_url, options) => {
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    assert.equal(options.body, undefined)
    return new Response(JSON.stringify({ username: 'test', echoed: token }), { status: 200 })
  })
  assert.equal(value.echoed, '[redacted]')
  await assert.rejects(sourceRequest('gitlab', '/user', { value: token }, signal, async () => new Response(token, { status: 401 })), /AUTH_REJECTED/)
})

test('cancel during Jira session verification prevents late credentials from becoming connected', async () => {
  let verify
  let checking
  const reached = new Promise((resolve) => { checking = resolve })
  const runtime = createSourceRuntime({
    request: async () => { checking(); return new Promise((resolve) => { verify = resolve }) },
    login: async () => ({ cookie: async () => 'synthetic-jira-session', close: async () => {} }),
  })
  await runtime.auth({ source: 'jira', action: 'login' })
  const finish = runtime.auth({ source: 'jira', action: 'finish' })
  await reached
  await runtime.auth({ source: 'jira', action: 'cancel' })
  verify({ displayName: 'synthetic' })
  await assert.rejects(finish, /CANCELLED/)
  assert.equal(runtime.status()[0].status, 'disconnected')
  await runtime.close()
})

test('cancelling a starting login waits for its owned browser cleanup before reporting completion', async () => {
  let open
  let cleanup
  let stopped = false
  const runtime = createSourceRuntime({ login: async (signal) => {
    await new Promise((resolve) => { open = resolve })
    assert.equal(signal.aborted, true)
    return { cookie: async () => '', close: async () => { await new Promise((resolve) => { cleanup = resolve }); stopped = true } }
  } })
  const login = runtime.auth({ source: 'jira', action: 'login' })
  const observed = assert.rejects(login, /CANCELLED/)
  let cancelled = false
  const cancel = runtime.auth({ source: 'jira', action: 'cancel' }).then(() => { cancelled = true })
  open()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(cancelled, false)
  assert.equal(stopped, false)
  cleanup()
  await Promise.all([observed, cancel])
  assert.equal(stopped, true)
  assert.equal(runtime.status()[0].status, 'disconnected')
  await runtime.close()
  const failed = createSourceRuntime({ login: async (signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('LOGIN_CLEANUP_UNCONFIRMED'), { code: 'LOGIN_CLEANUP_UNCONFIRMED' })), { once: true })
  }) })
  const starting = failed.auth({ source: 'jira', action: 'login' })
  const rejected = assert.rejects(starting, /LOGIN_CLEANUP_UNCONFIRMED/)
  await assert.rejects(failed.auth({ source: 'jira', action: 'cancel' }), /LOGIN_CLEANUP_UNCONFIRMED/)
  await rejected
})

test('a verified credential is saved locally, survives a restart, and is dropped when it dies or the user disconnects', async () => {
  const rows = new Map()
  const store = {
    get: (key) => rows.get(key),
    set: (key, value) => rows.set(key, structuredClone(value)),
    delete: (key) => rows.delete(key),
    scan: () => ({ rows: [] }),
    transaction: (work) => work(),
  }
  const secret = ['synthetic', 'persisted', 'token'].join('-')
  const accepting = async (_source, path, credential) => {
    if (credential.value !== secret) throw Object.assign(new Error('rejected'), { code: 'AUTH_REJECTED' })
    return path === '/user' ? { username: 'synthetic' } : []
  }
  const first = createSourceRuntime({ store, request: accepting })
  await first.token('gitlab', secret)
  assert.equal(rows.get('credential:gitlab').value, secret)
  assert.ok(!JSON.stringify(first.status()).includes(secret))
  // Shutdown keeps the saved record; only disconnect or a rejected credential deletes it.
  await first.close()
  assert.equal(rows.get('credential:gitlab').value, secret)

  const second = createSourceRuntime({ store, request: accepting })
  const restored = second.status().find((source) => source.id === 'gitlab')
  assert.equal(restored.status, 'connected')
  assert.match(restored.detail, /恢复/)
  const snapshot = await second.snapshot()
  assert.deepEqual(snapshot.tasks, [])
  assert.equal(second.status().find((source) => source.id === 'gitlab').status, 'connected')
  await second.close()

  const dead = createSourceRuntime({
    store,
    request: async () => {
      throw Object.assign(new Error('rejected'), { code: 'AUTH_REJECTED' })
    },
  })
  assert.equal(dead.status().find((source) => source.id === 'gitlab').status, 'connected')
  const failed = await dead.snapshot()
  assert.equal(dead.status().find((source) => source.id === 'gitlab').status, 'expired')
  assert.equal(rows.has('credential:gitlab'), false)
  assert.equal(failed.partial, true)
  await dead.close()

  const third = createSourceRuntime({ store, request: accepting })
  await third.token('gitlab', secret)
  await third.auth({ source: 'gitlab', action: 'disconnect' })
  assert.equal(rows.has('credential:gitlab'), false)
  await third.close()

  // A hand-edited record is untrusted input: an unusable value restores nothing.
  rows.set('credential:jira', { version: 1, source: 'jira', kind: 'token', value: 'has\nnewline' })
  const tampered = createSourceRuntime({ store, request: accepting })
  assert.equal(tampered.status().find((source) => source.id === 'jira').status, 'disconnected')
  await tampered.close()
})
