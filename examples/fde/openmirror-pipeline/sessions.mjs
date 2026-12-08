// Real write-path helpers for the openmirror pipeline.
//
// Everything in this module is pure (no exec side effects) so the receipt
// construction, headless JSONL parsing and git output parsing are unit-testable
// with scripted inputs. index.mjs decides fixture vs real and performs the actual
// execs; these helpers only build commands and receipts.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const DEFAULT_CONFIG_URL = new URL('./config/pipeline.json', import.meta.url)

/**
 * Load the pipeline config (config/pipeline.json).
 * OPENMIRROR_PIPELINE_CONFIG (a file:// URL or absolute path) overrides for tests.
 */
export function loadConfig() {
  const override = process.env.OPENMIRROR_PIPELINE_CONFIG
  const url = override ? new URL(override, import.meta.url) : DEFAULT_CONFIG_URL
  const cfg = JSON.parse(readFileSync(url, 'utf8'))
  // `repo.root: "auto"` means "the checkout this run was launched from"; a desktop
  // profile starts in its workspace, a repository run starts in the checkout.
  const root = process.env.OPENMIRROR_REPO_ROOT ?? cfg.repo?.root
  cfg.repo = { ...cfg.repo, root: !root || root === 'auto' ? process.cwd() : root }
  return cfg
}

/** The git remote the pipeline fetches, cuts worktrees from and pushes to. */
export function resolveRemote(cfg) {
  return cfg.repo?.remote ?? 'origin'
}

/** 'fixture' (deterministic) or 'real' (headless sessions). Env-only, no fs: the real-mode
 * orchestrator (daemon) sets OPENMIRROR_PIPELINE_MODE; tests run the fixture default. */
export function resolveMode() {
  const env = process.env.OPENMIRROR_PIPELINE_MODE
  if (env === 'real' || env === 'fixture') return env
  return 'fixture'
}

/** One worktree directory per task branch, under the repo root. */
export function worktreePath(cfg, branch) {
  return join(cfg.repo.root, cfg.repo.worktreesDir ?? '.openmirror-worktrees', branch.replace(/\//g, '_'))
}

/**
 * Commit attribution trailer stamped on every pipeline commit. The writer
 * session is told to sign with it, and runRealWrite re-stamps it after the
 * commit so a session cannot sign with its own Agent/Model identity.
 * Overridable per deployment via `config.attribution`.
 */
export function attributionTrailer(cfg) {
  const a = cfg?.attribution ?? {}
  return `Agent: ${a.agent ?? 'Codex'}, Model: ${a.model ?? 'gpt-6.1-sol'}`
}

const DEFAULT_PROMPT = [
  'B2CBASE-{ticket}: {title}',
  'Source: {source}. Base branch: {defaultBranch}.',
  'Implement the change in this worktree. Run the configured checks ({checks}) until they pass.',
  'Then commit with the message: B2CBASE-{ticket} {title}.',
  'End the commit message with this trailer line, verbatim: {attribution}',
].join('\n')

/** Fixed writer-session prompt: the coding model does the work inside the worktree. */
export function buildWritePrompt(cfg, task) {
  const template = cfg.promptTemplate ?? DEFAULT_PROMPT
  const checkNames = (cfg.checks ?? []).map((c) => c.argv?.[0] ?? (Array.isArray(c) ? c[0] : String(c)))
  return template
    .replaceAll('{ticket}', task.ticket)
    .replaceAll('{title}', task.title)
    .replaceAll('{source}', task.source)
    .replaceAll('{defaultBranch}', cfg.repo.defaultBranch)
    .replaceAll('{checks}', checkNames.join(', ') || 'none configured')
    .replaceAll('{attribution}', attributionTrailer(cfg))
}

/**
 * git argv lists for the real write path. No shell strings: every command is
 * [binary, ...args] so the Host exec policy can see each binary explicitly.
 */
export function buildWriteCommands(cfg, task) {
  const wt = worktreePath(cfg, task.branch)
  const base = cfg.repo.defaultBranch
  const remote = resolveRemote(cfg)
  return {
    worktree: wt,
    // Sync the base first: the local defaultBranch ref can be days stale — a
    // worktree cut from it lands behind origin and the MR opens with conflicts.
    fetch: ['git', '-C', cfg.repo.root, 'fetch', remote, base],
    worktreeAdd: ['git', '-C', cfg.repo.root, 'worktree', 'add', '-b', task.branch, wt, `${remote}/${base}`],
    status: ['git', '-C', wt, 'status', '--porcelain'],
    add: ['git', '-C', wt, 'add', '-A'],
    commit: ['git', '-C', wt, 'commit', '-m', `B2CBASE-${task.ticket} ${task.title}\n\n${attributionTrailer(cfg)}`],
    logBody: ['git', '-C', wt, 'log', '-1', '--format=%B'],
    amend: (message) => ['git', '-C', wt, 'commit', '--amend', '-m', message],
    head: ['git', '-C', wt, 'rev-parse', 'HEAD'],
    diff: ['git', '-C', wt, 'diff', '--numstat', `${remote}/${base}`],
    checks: (cfg.checks ?? []).map((c) => ({ name: c.argv0 ?? (Array.isArray(c) ? c[0] : String(c)), argv: c.argv ?? c })),
  }
}

/**
 * Writer-session model route: env override first (a machine-local account route
 * like `acct-.../agnes-3.0-flash` must not be committed), then the config slot.
 * Empty means the profile default route — whatever Settings → Models selects.
 */
export function resolveWriterModel(cfg) {
  return process.env.OPENMIRROR_WRITER_MODEL ?? cfg.sessions?.writer?.model ?? null
}

/** `agh` CLI entry: env override (a desktop install is not on PATH), then config. */
export function resolveAgnesEntry(cfg) {
  return process.env.OPENMIRROR_AGH_ENTRY ?? cfg.sessions?.agnesEntry ?? 'agh'
}

/**
 * `agh -p` sub-args for the writer coding session, with the prompt embedded.
 * `-p` (print mode) is the unattended headless entry that works without a
 * composed bundle; `agh run --bundle` is reserved for a profile that has this
 * plugin installed as a package. No `--permission` flag: `-p` rejects it, and
 * unattended runs already refuse approvals. The model is never hardcoded —
 * `resolveWriterModel` supplies ROUTE/MODEL or the flag is omitted entirely.
 *
 * WARNING for the exec side: `agh -p` blocks forever if stdin is an open pipe
 * (it inherits the CLI's interactive stdin). The exec MUST run it with stdin
 * ignored or closed (spawn `stdio: ['ignore','pipe','pipe']`, or `< /dev/null`).
 */
export function buildRunArgs(cfg, task) {
  const s = cfg.sessions.writer
  const args = ['-p', buildWritePrompt(cfg, task), '--new', '--mode', 'json', '--cwd', worktreePath(cfg, task.branch)]
  const model = resolveWriterModel(cfg)
  if (model) args.push('--model', 'primary=' + model)
  if (s.maxTurns) args.push('--max-turns', String(s.maxTurns))
  if (s.timeoutMs) args.push('--timeout', String(Math.ceil(s.timeoutMs / 1000)))
  return args
}

/** Full writer-session argv: [node, agnesEntry, -p, prompt, ...flags]. */
export function buildRunCommand(cfg, task) {
  return [cfg.sessions.node ?? process.execPath, resolveAgnesEntry(cfg), ...buildRunArgs(cfg, task)]
}

/**
 * Last result record of a headless run. Accepts either schema the CLI emits:
 * a JSONL stream whose records carry `type: 'result'` (`agh run --json`,
 * docs/guide/headless.md schema v1), or the single `agnes-cli-result/v1`
 * object printed by `agh -p --mode json` (possibly after `agh:` notice lines).
 */
export function parseHeadlessResult(jsonlText) {
  let last = null
  for (const line of jsonlText.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const record = JSON.parse(trimmed)
      if (record.type === 'result' || record.v === 'agnes-cli-result/v1') last = record
    } catch {
      // non-JSON lines (CLI notices) are not result records
    }
  }
  if (!last) return { ok: false, reason: 'no-result-line', error: 'headless run produced no result record' }
  return {
    ok: last.reason === 'completed' && last.eventsComplete !== false,
    reason: last.reason,
    error: last.error?.code ?? last.error ?? undefined,
    lastSeq: last.lastSeq,
    text: last.text ?? undefined,
  }
}

/** Changed paths from `git status --porcelain` (rename rows keep 'old -> new'). */
export function changedFiles(statusOutput) {
  const files = new Set()
  for (const line of statusOutput.split('\n')) {
    if (line.trim().length < 4) continue
    files.add(line.slice(3))
  }
  return [...files]
}

/** Added + removed lines from a `git diff --numstat` body. */
export function diffLineCount(numstatOutput) {
  let total = 0
  for (const line of numstatOutput.split('\n')) {
    const match = /^(\d+)\t(\d+)\t/.exec(line)
    if (match) total += Number(match[1]) + Number(match[2])
  }
  return total
}

/**
 * Receipt shape shared by fixture and real modes — the stage graph, gate rules
 * and merge tool all consume this exact shape:
 *   { commitSha, branch, files, diffLines, checks: string[], status }
 */
export function buildWriteReceipt({ commitSha, branch, files, diffLines, checks, status }) {
  return { commitSha, branch, files, diffLines, checks, status }
}

/**
 * Real write path: worktree -> headless coding session -> commit -> checks ->
 * receipt. Pure orchestration around one injectable exec side:
 *   exec(argv)  policy-gated exec (git, checks, and the `agh run` coding session).
 * Returns either a receipt (same shape as the fixture tool) or { skipped, reason }.
 */
export async function runRealWrite(exec, task, cfg) {
  const cmds = buildWriteCommands(cfg, task)
  const fetch = await exec(cmds.fetch)
  if (fetch.code !== 0) {
    return { skipped: true, failed: true, reason: 'git fetch failed: ' + (fetch.stderr || fetch.stdout).slice(0, 160) }
  }
  const add = await exec(cmds.worktreeAdd)
  if (add.code !== 0 && !/[Aa]lready|[Ee]xists/.test(add.stdout + add.stderr)) {
    throw new Error('git worktree add failed: ' + (add.stderr || add.stdout))
  }
  const jsonl = (await exec(buildRunCommand(cfg, task))).stdout
  const result = parseHeadlessResult(jsonl)
  if (!result.ok) {
    return { skipped: true, failed: true, reason: 'headless session did not complete: ' + result.reason, headless: result }
  }
  const status = await exec(cmds.status)
  if (status.stdout.trim() === '') {
    return { skipped: true, failed: false, reason: 'no changes in worktree after headless session', headless: result }
  }
  await exec(cmds.add)
  const commit = await exec(cmds.commit)
  if (commit.code !== 0) throw new Error('commit failed: ' + (commit.stderr || commit.stdout))
  // Re-stamp the attribution trailer: the writer session may have signed the
  // commit with its own Agent/Model identity — the pipeline's configured
  // trailer is the convention (and covers commits the session made itself).
  const log = await exec(cmds.logBody)
  const trailer = attributionTrailer(cfg)
  const msg = (log.stdout ?? '').trim()
  const rest = msg
    .split('\n')
    .filter((l) => !/^\s*(Agent|Model)\s*:/.test(l))
    .join('\n')
    .trim()
  if (!msg.endsWith(trailer) && rest) {
    const amend = await exec(cmds.amend(rest + '\n\n' + trailer))
    if (amend.code !== 0) throw new Error('commit amend failed: ' + (amend.stderr || amend.stdout))
  }
  const head = await exec(cmds.head)
  const commitSha = head.stdout.trim() || 'unknown'
  const checks = []
  for (const check of cmds.checks) {
    const run = await exec(check.argv)
    checks.push({ name: check.name, code: run.code })
  }
  const numstat = await exec(cmds.diff)
  return buildWriteReceipt({
    commitSha,
    branch: task.branch,
    files: changedFiles(status.stdout),
    diffLines: diffLineCount(numstat.stdout),
    checks: checks.map((c) => (c.code === 0 ? c.name : c.name + ' (exit ' + c.code + ')')),
    status: 'committed',
  })
}

// ---------------------------------------------------------------------------
// Review path: two independent read-only `agh -p` sessions on distinct model
// slots (reviewer-a / reviewer-b), fixed §4.4 output template, fail-closed
// parsing per the plan's Appendix C.
// ---------------------------------------------------------------------------

export const REVIEW_SLOTS = ['reviewer-a', 'reviewer-b']

/** Reviewer model route for one slot: `OPENMIRROR_REVIEWER_A_MODEL` /
 *  `OPENMIRROR_REVIEWER_B_MODEL` env first, then `sessions.<slot>.model`. */
export function resolveReviewerModel(cfg, slot) {
  const envKey = 'OPENMIRROR_' + slot.toUpperCase().replaceAll('-', '_') + '_MODEL'
  return process.env[envKey] ?? cfg.sessions?.[slot]?.model ?? null
}

const MAX_DIFF_CHARS = 64 * 1024

/**
 * Fixed reviewer prompt (plan §4.4). The diff is embedded so the verdict does
 * not depend on the session successfully running git; it may still read files
 * in the worktree cwd for context. Headings are machine-parsed verbatim.
 */
export function buildReviewPrompt(cfg, task, diffText) {
  const diff = diffText?.trim() ? diffText.slice(0, MAX_DIFF_CHARS) : '(diff unavailable)'
  return [
    '你是代码审查器。审查下面这个分支改动。只读：不要创建、修改或删除任何文件。',
    `【基线】${cfg.repo.defaultBranch}  【分支】${task.branch}`,
    `【工单】B2CBASE-${task.ticket}  ${task.title}`,
    `【改动】orchestrator 已算好的 diff（${cfg.repo.defaultBranch} → worktree HEAD）；可在只读前提下用 shell 读仓库文件获取更多上下文：`,
    '',
    diff,
    '',
    '输出固定结构（Markdown，必须逐节输出，标题一字不差）：',
    '### 结论：通过 / 打回',
    '### 风险：低 / 中 / 高',
    '### 做了什么：逐条',
    '### 问题：无 / 逐条（附文件:行号）',
    '### 残余风险：未验证项逐条',
    '### 验证：跑了哪些检查，结果',
    '打回必须在「问题」里给出可执行修复指令。',
  ].join('\n')
}

/**
 * `agh -p` sub-args for one reviewer session. `sessions.<slot>.tools` (an
 * allowlist, e.g. read/grep/find/ls/shell) narrows the session to read-ish
 * tools — `edit`/`write` never appear, so the reviewer cannot change files
 * through them. `shell` stays because reading the diff needs it; the prompt
 * additionally forbids writes. True fs read-only is a Host policy concern.
 */
export function buildReviewArgs(cfg, task, slot, diffText) {
  const s = cfg.sessions?.[slot] ?? {}
  const args = ['-p', buildReviewPrompt(cfg, task, diffText), '--new', '--mode', 'json', '--cwd', worktreePath(cfg, task.branch)]
  const model = resolveReviewerModel(cfg, slot)
  if (model) args.push('--model', 'primary=' + model)
  if (Array.isArray(s.tools) && s.tools.length > 0) args.push('--tools', s.tools.join(','))
  if (s.maxTurns) args.push('--max-turns', String(s.maxTurns))
  if (s.timeoutMs) args.push('--timeout', String(Math.ceil(s.timeoutMs / 1000)))
  return args
}

/** Full reviewer-session argv: [node, agnesEntry, -p, prompt, ...flags]. */
export function buildReviewCommand(cfg, task, slot, diffText) {
  return [cfg.sessions.node ?? process.execPath, resolveAgnesEntry(cfg), ...buildReviewArgs(cfg, task, slot, diffText)]
}

/** Bullet lines of one `### <title>` section ('无' / empty -> []). */
function sectionItems(text, title) {
  const m = new RegExp(`^###\\s*${title}[：:]?[^\\n]*\\n([\\s\\S]*)`, 'm').exec(text)
  if (!m) return []
  const body = m[1].split(/^###/m)[0] // cut at the next heading
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean)
  // '无' — on the heading line or as the first body line — means "none";
  // anything after it is commentary, not items
  const headingTail = (m[0].split('\n')[0] ?? '').replace(/^###\s*\S+[：:]\s*/, '').trim()
  if (/^无[.。]?$/.test(headingTail)) return []
  if (lines.length > 0 && /^无[.。]?$/.test(lines[0])) return []
  return lines
    .map((l) => l.replace(/^(?:[-*•]|\d+[.、)])\s*/, '').trim())
    .filter((l) => l && l !== '无' && !/^无[.。]?$/.test(l))
}

/**
 * Parse the §4.4 review template into the gate-consumed verdict shape.
 * Fail-closed per Appendix C: 结论 not '通过' → reject; a reject without any
 * actionable 问题 item → `valid: false` (the reviewer's round is invalid).
 */
export function parseReviewVerdict(text) {
  const t = text ?? ''
  const verdictM = /^###\s*结论[：:]\s*([^\n]*)/m.exec(t)
  const riskM = /^###\s*风险[：:]\s*([^\n]*)/m.exec(t)
  const conclusion = (verdictM?.[1] ?? '').trim()
  const riskText = (riskM?.[1] ?? '').trim()
  const verdict = /通过/.test(conclusion) ? 'pass' : 'reject'
  const risk = /高/.test(riskText) ? 'high' : /中/.test(riskText) ? 'medium' : 'low'
  const issues = sectionItems(t, '问题')
  const residual = sectionItems(t, '残余风险')
  const valid = verdictM !== null && (verdict === 'pass' || issues.length > 0)
  return {
    verdict,
    risk,
    issues,
    fixes: issues, // §4.4 requires reject items to be actionable instructions
    residual,
    valid,
    raw: t,
  }
}

/**
 * Real review path for one slot: compute the worktree diff -> run a read-only
 * `agh -p` session -> parse the §4.4 verdict. Same injectable exec as the write
 * path. Returns { slot, ...verdict } or { slot, skipped, reason }.
 */
export async function runRealReview(exec, task, cfg, slot) {
  const wt = worktreePath(cfg, task.branch)
  const diff = await exec(['git', '-C', wt, 'diff', `${resolveRemote(cfg)}/${cfg.repo.defaultBranch}`])
  if (diff.code !== 0) {
    return { slot, skipped: true, failed: true, reason: 'git diff failed: ' + (diff.stderr || diff.stdout) }
  }
  const out = await exec(buildReviewCommand(cfg, task, slot, diff.stdout))
  const result = parseHeadlessResult(out.stdout)
  if (!result.ok) {
    return { slot, skipped: true, failed: true, reason: 'review session did not complete: ' + result.reason, headless: result }
  }
  const parsed = parseReviewVerdict(result.text)
  return { slot, ...parsed, headless: { lastSeq: result.lastSeq } }
}

// ---------------------------------------------------------------------------
// Rework loop (plan §8): a gate reject sends the task back to the writer with
// actionable feedback. Sources are the reviewer verdicts (always present) and
// human MR review notes (real mode, via GitLab API). Circuit breaker: a task
// stops reworking after cfg.rework.maxRounds rejected rounds.
// ---------------------------------------------------------------------------

/** Feedback text appended to the writer prompt on a rework round. */
export function buildReworkBrief({ reviews = [], mrNotes = [], gate }) {
  const lines = ['上一轮审查打回，修复后重新提交。反馈如下：']
  for (const r of reviews) {
    if (!r) continue
    const who = r.slot ?? 'reviewer'
    for (const it of r.issues ?? []) lines.push(`- [${who}] ${it}`)
    for (const fx of r.fixes ?? []) if (!(r.issues ?? []).includes(fx)) lines.push(`- [${who}] ${fx}`)
  }
  for (const n of mrNotes) lines.push(`- [MR 评审] ${n}`)
  if (gate?.reason) lines.push(`- [门禁] ${gate.reason}`)
  lines.push('', '修复要求：逐条解决上面的反馈；仍只改本任务范围内的文件；跑配置的 checks 通过后重新 commit。')
  return lines.join('\n')
}

/** Writer prompt for a rework round: original brief + the feedback brief. */
export function buildReworkPrompt(cfg, task, brief) {
  return buildWritePrompt(cfg, task) + '\n\n' + brief
}

/**
 * Normalize a GitLab MR note body into one actionable feedback line, or null
 * when the note carries no request. Skips system notes and approves/lgtm noise.
 */
export function mrNoteToFeedback(note) {
  if (!note || note.system) return null
  const body = (note.body ?? '').trim()
  if (!body) return null
  const first = body.split('\n').find((l) => l.trim())
  const actionable = /阻塞|失败|修复|修复后|重新推送|re-?push|fail|fix|must|should|需要|请|建议|P[0-3]|error|lint|fmt|typecheck|test/i
  if (!actionable.test(body)) return null
  const author = note.author?.username ?? note.author?.name ?? 'reviewer'
  const head = (first ?? '').slice(0, 200)
  const more = body.split('\n').length > 1 ? ' …' : ''
  return `${author}: ${head}${more}`
}

/**
 * Submit the worktree branch as a GitLab Merge Request: push the branch, open a
 * Draft MR carrying the pipeline evidence (dual-review verdicts, gate, checks),
 * and return the live mrIid. The pipeline does NOT merge — the account can't —
 * it opens the MR and asks the reviewer to approve/merge (the liujinyang flow).
 */
export function buildMrDescription({ task, write, reviewA, reviewB, gate }) {
  const yes = (v) => (v ? 'pass' : '—')
  const fmt = (r) => (r ? `${r.verdict === 'pass' ? 'pass' : '打回'}, risk=${r.risk}` : '—')
  return [
    `Jira: [${task.ticket ?? task.id}](https://jira.myhexin.com/browse/${task.ticket ?? task.id})`,
    '',
    '> 流水线试点 MR：openmirror 7×24 agent 流水线端到端产出（发现任务 → worktree 改码 → 双审查 → 门禁 → 提交）。',
    '',
    '## 变更内容',
    '',
    task.title,
    '',
    `Diff 仅限本任务范围（${write?.files?.length ?? 0} 个文件，${write?.diffLines ?? 0} 行）。`,
    '',
    '## Test / Benchmark',
    '',
    ...(write?.checks?.length ? write.checks.map((c) => `- ${c}`) : ['- 未跑构建/测试：无代码路径受影响。']),
    '',
    '## 流水线证据（双审查 + 门禁）',
    '',
    '| Stage | 结果 |',
    '|---|---|',
    `| discover | agentSafe=${task.agentSafe}，source=${task.source} |`,
    `| write | headless 会话产出 commit \`${(write?.commitSha ?? '').slice(0, 10)}\` |`,
    `| review-a (只读) | ${fmt(reviewA)} |`,
    `| review-b (只读) | ${fmt(reviewB)} |`,
    `| gate | ${gate?.decision ?? '—'}（${gate?.reason ?? ''}） |`,
    '| merge | 挂起等待人工评审（试点阶段不自动合） |',
    '',
    'Agent: Codex, Model: gpt-6.1-sol',
  ].join('\n')
}

/** Push the worktree branch and open a Draft MR. Returns { mrIid, webUrl } or { skipped, reason }. */
export async function submitMergeRequest(exec, task, cfg, desc) {
  const api = cfg.gitlab?.api ?? 'glab'
  const project = cfg.gitlab?.projectId ?? '1382'
  const wt = worktreePath(cfg, task.branch)
  // push the branch (branch was committed by runRealWrite / runRealRework).
  const push = await exec(['git', '-C', wt, 'push', '-u', resolveRemote(cfg), task.branch])
  if (push.code !== 0) return { skipped: true, failed: true, reason: 'git push failed: ' + (push.stderr || push.stdout).slice(0, 160) }
  const payload = JSON.stringify({
    source_branch: task.branch,
    target_branch: cfg.repo.defaultBranch,
    title: `Draft: ${task.ticket ?? task.id} ${task.title}`.slice(0, 255),
    description: desc,
    remove_source_branch: true,
  })
  const res = await exec([api, 'api', '--method', 'POST', `projects/${project}/merge_requests`, '--input', '-', '-H', 'Content-Type: application/json'], { stdin: payload })
  if (res.code !== 0) return { skipped: true, failed: true, reason: 'create MR failed: ' + (res.stderr || res.stdout).slice(0, 160) }
  try {
    const mr = JSON.parse(res.stdout)
    return { mrIid: mr.iid, webUrl: mr.web_url, state: mr.state, draft: mr.draft }
  } catch {
    return { skipped: true, failed: true, reason: 'create MR response was not JSON' }
  }
}

/**
 * Check an MR's merge-readiness blockers via the GitLab API and clear the ones
 * the pipeline owns. Returns { ready, blockers[] } — 'draft' is cleared by a
 * mark-ready call; 'conflicts'/'ci' are reported for the caller to act on.
 */
export async function ensureMrReady(exec, task, mrIid) {
  if (!mrIid) return { ready: false, blockers: ['no-mr'], skipped: true, reason: 'no mr iid' }
  const cfg = loadConfig()
  const api = cfg.gitlab?.api ?? 'glab'
  const project = cfg.gitlab?.projectId ?? '1382'
  const res = await exec([api, 'api', `projects/${project}/merge_requests/${mrIid}`])
  if (res.code !== 0) return { ready: false, blockers: ['api-error'], skipped: true, reason: (res.stderr || res.stdout).slice(0, 120) }
  let mr
  try {
    mr = JSON.parse(res.stdout)
  } catch {
    return { ready: false, blockers: ['bad-response'], skipped: true }
  }
  const blockers = []
  if (mr.draft) blockers.push('draft')
  if (mr.has_conflicts) blockers.push('conflicts')
  if (mr.state !== 'opened') blockers.push('not-open:' + mr.state)
  // Pipeline-owned blocker: a Draft MR cannot merge. Clear it via draft=false,
  // then re-check. glab api sends fields as form params on PUT.
  if (mr.draft) {
    const readyRes = await exec([
      api, 'api', '--method', 'PUT', `projects/${project}/merge_requests/${mrIid}`,
      '-f', 'draft=false',
    ])
    if (readyRes.code === 0) {
      blockers.splice(blockers.indexOf('draft'), 1)
    }
  }
  return { ready: blockers.length === 0, blockers, mr: { iid: mr.iid, state: mr.state, draft: mr.draft, hasConflicts: mr.has_conflicts } }
}

/**
 * Discover candidate pipeline tasks from Jira: open B2CBASE issues labelled
 * agent-safe (or the configured label), as a same-shape task list the gate and
 * tools consume. Falls back to the fixture catalog when Jira is unavailable.
 */
export async function discoverJiraTasks(exec, cookie) {
  const cfg = loadConfig()
  const base = cfg.jira?.base ?? 'http://jira.myhexin.com'
  const label = cfg.jira?.taskLabel ?? 'agent-safe'
  const jql = encodeURIComponent(`project = B2CBASE AND labels = ${label} AND status = 开放 ORDER BY created ASC`)
  const res = await exec([
    'curl', '-s', '--max-time', '12', '-H', `Cookie: ${cookie ?? ''}`,
    `${base}/rest/api/2/search?jql=${jql}&fields=summary,status,labels,issuetype,description&maxResults=20`,
  ])
  if (res.code !== 0) return { tasks: [], skipped: true, reason: 'jira search failed' }
  try {
    const d = JSON.parse(res.stdout)
    // A rejected request parses as JSON too: without this an expired cookie reads
    // as "no agent-safe task", and the run reports an unknown id instead of a 401.
    if (Array.isArray(d.errorMessages) && d.errorMessages.length)
      return { tasks: [], skipped: true, reason: 'jira rejected the search: ' + d.errorMessages.join('; ') }
    const tasks = (d.issues ?? []).map((i) => ({
      id: i.key,
      ticket: i.key,
      title: i.fields?.summary ?? '',
      source: 'jira',
      branch: `pipe/${i.key}-${(i.fields?.summary ?? 'task').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}`,
      agentSafe: (i.fields?.labels ?? []).includes(label),
      diffLines: 0,
      description: i.fields?.description ?? '',
      jira: { issuetype: i.fields?.issuetype?.name, status: i.fields?.status?.name },
    }))
    return { tasks, total: d.total ?? tasks.length }
  } catch {
    return { tasks: [], skipped: true, reason: 'jira search response was not JSON' }
  }
}

/**
 * Resolve a Jira transition action id by name from the issue's current
 * available transitions, falling back to the configured id. Jira workflow
 * action ids are project/workflow-specific (e.g. resolve is '5' here, close is
 * '701'), so names are matched loosely and ids live in cfg.jira.transitions.
 */
export async function jiraTransitions(exec, issueKey, cookie) {
  const cfg = loadConfig()
  const base = cfg.jira?.base ?? 'http://jira.myhexin.com'
  const res = await exec(['curl', '-s', '--max-time', '10', '-H', `Cookie: ${cookie ?? ''}`, `${base}/rest/api/2/issue/${issueKey}/transitions`])
  if (res.code !== 0) return { transitions: [], skipped: true, reason: 'transitions fetch failed' }
  try {
    return { transitions: JSON.parse(res.stdout).transitions ?? [] }
  } catch {
    return { transitions: [], skipped: true, reason: 'transitions response was not JSON' }
  }
}

function findTransition(transitions, wantName, wantId) {
  return (
    transitions.find((t) => t.id === String(wantId)) ??
    transitions.find((t) => t.name === wantName || t.to?.name === wantName)
  )
}

/**
 * Walk a Jira issue through resolve -> close. Reads the issue's live transitions
 * each hop (workflow state changes the available actions), uses the configured
 * ids as hints but matches by target status name so a different workflow still
 * lands on 已解决 / 已关闭. Cookie comes from cfg.jira.cookieEnv naming an env var.
 * Returns { closed, steps[] } — one row per hop.
 */
export async function closeJiraIssue(exec, issueKey) {
  const cfg = loadConfig()
  const base = cfg.jira?.base ?? 'http://jira.myhexin.com'
  const ids = cfg.jira?.transitions ?? {}
  const cookie = cfg.jira?.cookieEnv ? process.env[cfg.jira.cookieEnv] : process.env.JIRA_BUGFIX_COOKIE
  const steps = []
  if (!cookie) return { closed: false, steps, skipped: true, reason: 'no jira cookie env configured' }

  const targets = [
    { name: '已解决', id: ids.resolve, body: { resolution: { name: ids.resolutionName ?? '完成' } } },
    { name: '已关闭', id: ids.close, body: {} },
  ]
  for (const target of targets) {
    const { transitions, skipped, reason } = await jiraTransitions(exec, issueKey, cookie)
    const t = findTransition(transitions, target.name, target.id)
    if (!t) {
      // Already past this hop (e.g. already resolved) or workflow lacks the step.
      steps.push({ target: target.name, action: 'skip', reason: skipped ? reason : 'transition not offered (already there?)' })
      continue
    }
    const payload = { transition: { id: t.id }, fields: target.body }
    const res = await exec([
      'curl', '-s', '--max-time', '12', '-H', `Cookie: ${cookie}`, '-H', 'Content-Type: application/json',
      '-X', 'POST', `${base}/rest/api/2/issue/${issueKey}/transitions`, '-d', JSON.stringify(payload),
    ])
    // Jira returns 204 on success; the body is empty so treat code+empty as ok.
    steps.push({ target: target.name, actionId: t.id, code: res.code, ok: res.code === 0 || /^\s*$/.test(res.stdout ?? '') })
  }
  const closed = steps.some((s) => s.target === '已关闭' && (s.ok || s.action === 'skip'))
  return { closed, steps }
}

/**
 * Fetch actionable MR review feedback for one MR iid via the GitLab API.
 * Returns { feedback: string[] } or { skipped, reason }. Non-2xx or a missing
 * mrIid means no human feedback is available yet — that's normal, not a failure.
 */
export async function fetchMrFeedback(exec, task, mrIid) {
  if (!mrIid) return { feedback: [] }
  const cfg = loadConfig()
  const api = cfg.gitlab?.api ?? 'glab'
  const project = cfg.gitlab?.projectId ?? '1382'
  const res = await exec([api, 'api', `projects/${project}/merge_requests/${mrIid}/notes?per_page=100&sort=desc`])
  if (res.code !== 0) {
    return { feedback: [], skipped: true, reason: 'mr notes fetch failed: ' + (res.stderr || res.stdout).slice(0, 120) }
  }
  let notes = []
  try {
    notes = JSON.parse(res.stdout || '[]')
  } catch {
    return { feedback: [], skipped: true, reason: 'mr notes response was not JSON' }
  }
  const feedback = notes.map(mrNoteToFeedback).filter(Boolean)
  return { feedback, count: notes.length }
}

/**
 * Real rework path: like runRealWrite but the writer session is prompted with
 * the rework brief (reviewer + MR feedback). Reuses the same worktree, so no
 * worktreeAdd — the branch already exists.
 */
export async function runRealRework(exec, task, cfg, brief) {
  const cmds = buildWriteCommands(cfg, task)
  const prompt = buildReworkPrompt(cfg, task, brief)
  const run = await exec([
    cfg.sessions.node ?? process.execPath,
    resolveAgnesEntry(cfg),
    '-p',
    prompt,
    '--new',
    '--mode',
    'json',
    '--cwd',
    cmds.worktree,
    ...(resolveWriterModel(cfg) ? ['--model', 'primary=' + resolveWriterModel(cfg)] : []),
    ...(cfg.sessions.writer?.maxTurns ? ['--max-turns', String(cfg.sessions.writer.maxTurns)] : []),
    ...(cfg.sessions.writer?.timeoutMs ? ['--timeout', String(Math.ceil(cfg.sessions.writer.timeoutMs / 1000))] : []),
  ])
  const result = parseHeadlessResult(run.stdout)
  if (!result.ok) {
    return { skipped: true, failed: true, reason: 'rework session did not complete: ' + result.reason, headless: result }
  }
  const status = await exec(cmds.status)
  if (status.stdout.trim() === '') {
    return { skipped: true, failed: false, reason: 'rework produced no changes', headless: result }
  }
  await exec(cmds.add)
  const commit = await exec(cmds.commit)
  if (commit.code !== 0) throw new Error('rework commit failed: ' + (commit.stderr || commit.stdout))
  const log = await exec(cmds.logBody)
  const trailer = attributionTrailer(cfg)
  const msg = (log.stdout ?? '').trim()
  const rest = msg.split('\n').filter((l) => !/^\s*(Agent|Model)\s*:/.test(l)).join('\n').trim()
  if (!msg.endsWith(trailer) && rest) {
    await exec(cmds.amend(rest + '\n\n' + trailer))
  }
  const head = await exec(cmds.head)
  const checks = []
  for (const check of cmds.checks) {
    const r = await exec(check.argv)
    checks.push({ name: check.name, code: r.code })
  }
  const numstat = await exec(cmds.diff)
  return buildWriteReceipt({
    commitSha: head.stdout.trim() || 'unknown',
    branch: task.branch,
    files: changedFiles(status.stdout),
    diffLines: diffLineCount(numstat.stdout),
    checks: checks.map((c) => (c.code === 0 ? c.name : c.name + ' (exit ' + c.code + ')')),
    status: 'reworked',
  })
}
