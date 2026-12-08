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
