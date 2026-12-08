import { readFileSync } from 'node:fs'
import {
  defineWorkflowLoop,
  workflowModelText as modelText,
  readOnlyTool,
  workflowTool as tool,
  workflowValue as value,
  writeTool,
} from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
import {
  resolveMode,
  loadConfig,
  runRealWrite,
  runRealReview,
  resolveReviewerModel,
  runRealRework,
  fetchMrFeedback,
  buildReworkBrief,
  ensureMrReady,
  closeJiraIssue,
  buildMrDescription,
  submitMergeRequest,
  discoverJiraTasks,
} from './sessions.mjs'

const fixtures = JSON.parse(readFileSync(new URL('./fixtures/tasks.json', import.meta.url)))

/** Scheduled/unattended runs auto-merge; interactive runs gate merge on human approval. */
const isScheduled = (state) => state.input.startsWith('[openmirror-scheduled]')

// ---- Pure gate decision (circuit-breaker rules), exported for unit tests ----
export function decideGate({ task, write, reviewA, reviewB, reworkRounds = 0 }) {
  const reasons = []
  let breaker = null

  if (!task?.agentSafe) {
    return {
      decision: 'reject',
      reason: 'task is not agent-safe; requires a human MR',
      breaker: { kind: 'not-agent-safe', task },
      rework: false,
    }
  }
  if (!write?.commitSha) {
    return { decision: 'reject', reason: 'no write receipt; nothing to review', breaker: { kind: 'no-write' }, rework: false }
  }
  const riskHigh = [reviewA, reviewB].some((r) => r?.risk === 'high')
  const rejected = [reviewA, reviewB].some((r) => r?.verdict === 'reject')
  if (riskHigh) reasons.push('high-risk finding blocks auto-merge')
  if (rejected) reasons.push('at least one reviewer rejected (fail-closed)')
  const proceed = !rejected && !riskHigh
  if (!proceed) breaker = { kind: rejected ? 'review-reject' : 'high-risk', rejectRounds: 1 }
  // A review-reject with actionable feedback is reworkable; a high-risk finding or
  // a task already past its rework budget goes to a human, not back to the writer.
  const MAX_ROUNDS = 3
  const feedback = [...(reviewA?.issues ?? []), ...(reviewA?.fixes ?? []), ...(reviewB?.issues ?? []), ...(reviewB?.fixes ?? [])]
  const canRework = rejected && !riskHigh && feedback.length > 0 && reworkRounds < MAX_ROUNDS
  return {
    decision: proceed ? 'proceed' : canRework ? 'rework' : 'reject',
    reason: proceed ? 'both reviewers passed, no high risk' : canRework ? `reworkable rejection (round ${reworkRounds + 1}/${MAX_ROUNDS})` : reasons.join('; '),
    breaker,
    rework: canRework,
    checks: write.checks,
  }
}

const byId = (id) => fixtures.tasks.find((t) => t.id === id)

/**
 * Fixture catalog first (deterministic tests), then the task object the discover
 * stage already resolved. Real mode discovers tasks on Jira, so a live task has
 * no fixture row — without this every later tool would refuse it as unknown.
 */
export function resolveTask(id, taskRef) {
  const found = byId(id)
  if (found) return found
  if (taskRef?.id === id && taskRef.branch)
    return { ...taskRef, ticket: taskRef.ticket ?? id, agentSafe: taskRef.agentSafe !== false }
  throw new Error('Unknown task id: ' + id)
}

const tools = [
  tool(
    'openmirror_discover',
    'List or select an agent-safe pipeline task: real mode queries Jira for open B2CBASE issues labelled agent-safe, fixture mode reads the deterministic catalog.',
    Type.Object({ task: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })), readOnly: Type.Optional(Type.Boolean()) }),
    async ({ task }, ctx) => {
      const list = fixtures.tasks.map((t) => ({ id: t.id, title: t.title, source: t.source, agentSafe: t.agentSafe, diffLines: t.diffLines }))
      let jiraNote = ''
      if (resolveMode() === 'real') {
        // Real discovery: Jira open agent-safe tasks. Fixture entries stay merged
        // in so a manually-seeded task id still resolves.
        const cfg = loadConfig()
        const cookie = cfg.jira?.cookieEnv ? process.env[cfg.jira.cookieEnv] : process.env.JIRA_BUGFIX_COOKIE
        const live = await discoverJiraTasks(exec0(ctx), cookie)
        if (!live.skipped) {
          const merged = [...live.tasks.map((t) => ({ id: t.id, title: t.title, source: t.source, agentSafe: t.agentSafe, diffLines: t.diffLines })), ...list]
          if (!task) return { task: null, candidates: merged, selected: 'none (list only)', live: live.tasks.length }
          const hit = live.tasks.find((t) => t.id === task) ?? byId(task)
          if (!hit) throw new Error('Unknown task id: ' + task)
          return { task: { id: hit.id, title: hit.title, branch: hit.branch, ticket: hit.ticket ?? hit.id, source: hit.source, agentSafe: hit.agentSafe, diffLines: hit.diffLines }, candidates: merged, selected: hit.id, live: live.tasks.length }
        }
        // Jira unreachable: fall back to fixture, still runnable — but say why an
        // id that only exists on Jira cannot resolve.
        jiraNote = ' (Jira discovery unavailable: ' + (live.reason ?? 'skipped') + ')'
      }
      if (!task) return { task: null, candidates: list, selected: 'none (list only)' }
      const found = byId(task)
      if (!found) throw new Error('Unknown task id: ' + task + jiraNote)
      return { task: { id: found.id, title: found.title, branch: found.branch, ticket: found.ticket, source: found.source, agentSafe: found.agentSafe, diffLines: found.diffLines }, candidates: list, selected: found.id }
    },
    readOnlyTool,
  ),
  tool(
    'openmirror_write',
    'Produce a write receipt: deterministic fixture, or a real headless Agnes coding session in a worktree when mode=real.',
    Type.Object({ task: Type.String({ minLength: 1, maxLength: 64 }), taskRef: Type.Optional(Type.Any()) }),
    async ({ task, taskRef }, ctx) => {
      const found = resolveTask(task, taskRef)
      if (resolveMode() !== 'real') {
        if (!found.write) return { skipped: true, reason: found.note ?? 'task has no write fixture' }
        return {
          commitSha: found.write.commitSha,
          branch: found.branch,
          files: found.write.files,
          diffLines: found.diffLines ?? 0,
          checks: found.write.checks,
          status: 'fixture',
        }
      }
      // Real path: worktree + headless coding session + commit + checks (sessions.runRealWrite).
      const cfg = loadConfig()
      const exec =
        ctx.exec !== undefined
          ? (argv, options) => ctx.exec(argv, options).then((out) => ({ code: out.code ?? 0, stdout: out.stdout ?? '', stderr: out.stderr ?? '' }))
          : () =>
              Promise.reject(
                new Error(
                  'openmirror real mode needs an exec-capable host (the host-side agh run, or a host profile with exec permission)',
                ),
              )
      return runRealWrite(exec, found, cfg)
    },
    readOnlyTool,
  ),
  tool(
    'openmirror_review',
    'Return a structured review verdict for one reviewer slot: deterministic fixture, or a real read-only headless review session when mode=real.',
    Type.Object({
      task: Type.String({ minLength: 1, maxLength: 64 }),
      taskRef: Type.Optional(Type.Any()),
      slot: Type.Union([Type.Literal('reviewer-a'), Type.Literal('reviewer-b')]),
    }),
    async ({ task, taskRef, slot }, ctx) => {
      const found = resolveTask(task, taskRef)
      if (resolveMode() !== 'real') {
        const verdict = found?.reviews?.[slot]
        if (!verdict) throw new Error('No review fixture for ' + slot + ' on ' + task)
        return { slot, verdict, risk: verdict.risk, issues: verdict.issues, fixes: verdict.fixes }
      }
      // Real path: read-only `agh -p` review session on this slot's model route.
      const cfg = loadConfig()
      const exec =
        ctx.exec !== undefined
          ? (argv, options) => ctx.exec(argv, options).then((out) => ({ code: out.code ?? 0, stdout: out.stdout ?? '', stderr: out.stderr ?? '' }))
          : () =>
              Promise.reject(
                new Error(
                  'openmirror real mode needs an exec-capable host (the host-side agh run, or a host profile with exec permission)',
                ),
              )
      const out = await runRealReview(exec, found, cfg, slot)
      if (out.skipped) {
        return { slot, skipped: true, failed: out.failed ?? false, reason: out.reason, valid: false }
      }
      const verdict = { verdict: out.verdict, risk: out.risk, issues: out.issues, fixes: out.fixes }
      return {
        slot,
        verdict,
        risk: out.risk,
        issues: out.issues,
        fixes: out.fixes,
        residual: out.residual,
        valid: out.valid,
        model: resolveReviewerModel(cfg, slot) ?? 'profile-default',
      }
    },
    readOnlyTool,
  ),
  tool(
    'openmirror_gate',
    'Compute the gate decision and circuit-breaker state from write receipt and both review verdicts.',
    Type.Object({
      task: Type.String({ minLength: 1, maxLength: 64 }),
      taskRef: Type.Optional(Type.Any()),
      write: Type.Object({ commitSha: Type.String(), files: Type.Array(Type.String()), checks: Type.Array(Type.String()), diffLines: Type.Optional(Type.Number()), status: Type.Optional(Type.String()) }),
      reviewA: Type.Object({ verdict: Type.String(), risk: Type.String(), issues: Type.Array(Type.String()), fixes: Type.Array(Type.String()) }),
      reviewB: Type.Object({ verdict: Type.String(), risk: Type.String(), issues: Type.Array(Type.String()), fixes: Type.Array(Type.String()) }),
      reworkRounds: Type.Optional(Type.Integer()),
    }),
    ({ task, taskRef, write, reviewA, reviewB, reworkRounds }) => {
      const gate = decideGate({ task: resolveTask(task, taskRef), write, reviewA, reviewB, reworkRounds })
      return { gate }
    },
    readOnlyTool,
  ),
  tool(
    'openmirror_merge',
    'Record the merge receipt (stands in for MR + bot /approve + merge via GitLab API).',
    Type.Object({ task: Type.String({ minLength: 1, maxLength: 64 }), mrIid: Type.Integer(), taskRef: Type.Optional(Type.Any()) }),
    ({ task, taskRef, mrIid }) => {
      const found = resolveTask(task, taskRef)
      return {
        merged: true,
        mrIid,
        approver: found?.merge?.approver ?? 'openmirror-pipeline-bot',
        branch: found?.branch ?? null,
        auto: true,
      }
    },
    writeTool,
  ),
  tool(
    'openmirror_rework',
    'Send a rejected task back to the writer with reviewer + human MR feedback; produces a reworked commit receipt.',
    Type.Object({
      task: Type.String({ minLength: 1, maxLength: 64 }),
      taskRef: Type.Optional(Type.Any()),
      reviews: Type.Optional(Type.Array(Type.Any())),
      mrIid: Type.Optional(Type.Integer()),
    }),
    async ({ task, taskRef, reviews = [], mrIid }, ctx) => {
      const found = resolveTask(task, taskRef)
      // Human feedback: MR review notes (real mode only; fixture has no live MR).
      const mr = resolveMode() === 'real' ? await fetchMrFeedback(exec0(ctx), found, mrIid) : { feedback: [] }
      const brief = buildReworkBrief({ reviews, mrNotes: mr.feedback ?? [], gate: null })
      if (resolveMode() !== 'real') {
        // Fixture rework: the same write receipt is "re-committed" with reworked status.
        return { brief, mrFeedback: mr.feedback ?? [], receipt: { ...(found.write ?? {}), branch: found.branch, status: 'reworked' } }
      }
      const cfg = loadConfig()
      const exec = exec0(ctx)
      const receipt = await runRealRework(exec, found, cfg, brief)
      return { brief, mrFeedback: mr.feedback ?? [], receipt }
    },
    writeTool,
  ),
  tool(
    'openmirror_mr_ready',
    'Check MR merge-readiness blockers and clear pipeline-owned ones (draft state). Reports blockers for the gate.',
    Type.Object({ task: Type.String({ minLength: 1, maxLength: 64 }), mrIid: Type.Integer(), taskRef: Type.Optional(Type.Any()) }),
    async ({ task, taskRef, mrIid }, ctx) => {
      const found = resolveTask(task, taskRef)
      if (resolveMode() !== 'real') return { ready: true, blockers: [], mr: { iid: mrIid, state: 'opened', draft: false } }
      return ensureMrReady(exec0(ctx), found, mrIid)
    },
    readOnlyTool,
  ),
  tool(
    'openmirror_jira_close',
    'Walk the Jira issue through resolve -> close after the MR merges. Reads live workflow transitions; ids and resolution live in cfg.jira.',
    Type.Object({ task: Type.String({ minLength: 1, maxLength: 64 }), taskRef: Type.Optional(Type.Any()) }),
    async ({ task, taskRef }, ctx) => {
      const found = resolveTask(task, taskRef)
      if (resolveMode() !== 'real') return { closed: true, steps: [{ target: '已解决', action: 'fixture' }, { target: '已关闭', action: 'fixture' }] }
      return closeJiraIssue(exec0(ctx), found.ticket ?? found.id)
    },
    writeTool,
  ),
  tool(
    'openmirror_submit',
    'Push the worktree branch and open a Draft GitLab MR carrying the pipeline evidence; returns the live mrIid. The account cannot merge — the MR is left for the reviewer to approve and merge.',
    Type.Object({
      task: Type.String({ minLength: 1, maxLength: 64 }),
      taskRef: Type.Optional(Type.Any()),
      write: Type.Optional(Type.Any()),
      reviewA: Type.Optional(Type.Any()),
      reviewB: Type.Optional(Type.Any()),
      gate: Type.Optional(Type.Any()),
    }),
    async ({ task, taskRef, write, reviewA, reviewB, gate }, ctx) => {
      const found = resolveTask(task, taskRef)
      const desc = buildMrDescription({ task: found, write, reviewA, reviewB, gate })
      if (resolveMode() !== 'real') {
        return { submitted: true, draft: true, mrIid: 5201, webUrl: 'fixture://mr/5201', desc }
      }
      const cfg = loadConfig()
      const out = await submitMergeRequest(exec0(ctx), found, cfg, desc)
      if (out.skipped) return { submitted: false, skipped: true, failed: out.failed, reason: out.reason, desc }
      return { submitted: true, draft: out.draft, mrIid: out.mrIid, webUrl: out.webUrl, state: out.state, desc }
    },
    writeTool,
  ),
]

/** Host exec bridge shared by the real write/rework/review paths. */
function exec0(ctx) {
  return ctx.exec !== undefined
    ? (argv, options) => ctx.exec(argv, options).then((out) => ({ code: out.code ?? 0, stdout: out.stdout ?? '', stderr: out.stderr ?? '' }))
    : () =>
        Promise.reject(
          new Error('openmirror real mode needs an exec-capable host (the host-side agh run, or a host profile with exec permission)'),
        )
}

const stages = [
  {
    name: 'discover',
    async run(ctx, state, signal) {
      const m = /\b(B2CBASE-[A-Za-z0-9-]+)\b/.exec(state.input ?? '')
      const task = m?.[1]
      const out = value(await ctx.tools.execute({ name: 'openmirror_discover', args: { task } }, signal))
      return { task: out.task, candidates: out.candidates, selected: out.selected }
    },
  },
  {
    name: 'write',
    async run(ctx, state, signal) {
      if (!state.data.task) return { write: null, note: 'no task selected; gate will reject' }
      const receipt = value(
        await ctx.tools.execute({ name: 'openmirror_write', args: { task: state.data.task.id, taskRef: state.data.task } }, signal),
      )
      if (receipt.skipped) return { write: null, note: receipt.reason }
      return { write: receipt }
    },
  },
  {
    name: 'review-a',
    async run(ctx, state, signal) {
      if (!state.data.write) return { reviewA: null, note: 'no write receipt to review' }
      const v = value(
        await ctx.tools.execute(
          { name: 'openmirror_review', args: { task: state.data.task.id, taskRef: state.data.task, slot: 'reviewer-a' } },
          signal,
        ),
      )
      // skipped/invalid reviewer round -> missing evidence, gate fails closed
      if (v.skipped || v.valid === false) return { reviewA: null, note: v.reason ?? 'invalid review output (fail-closed)' }
      return { reviewA: v.verdict, reviewA_detail: v }
    },
  },
  {
    name: 'review-b',
    async run(ctx, state, signal) {
      if (!state.data.write) return { reviewB: null, note: 'no write receipt to review' }
      const v = value(
        await ctx.tools.execute(
          { name: 'openmirror_review', args: { task: state.data.task.id, taskRef: state.data.task, slot: 'reviewer-b' } },
          signal,
        ),
      )
      if (v.skipped || v.valid === false) return { reviewB: null, note: v.reason ?? 'invalid review output (fail-closed)' }
      return { reviewB: v.verdict, reviewB_detail: v }
    },
  },
  {
    name: 'gate',
    async run(ctx, state, signal) {
      // Evidence complete? run the gate + rework loop: while the gate returns a
      // 'rework' decision, send the task back to the writer with the reviewer +
      // human MR feedback, re-review, and re-decide — up to the rework budget.
      const MAX_ROUNDS = 3
      let write = state.data.write
      let reviewA = state.data.reviewA
      let reviewB = state.data.reviewB
      let rounds = state.data.reworkRounds ?? 0

      for (;;) {
        if (!(write && reviewA && reviewB)) {
          const agentSafe = state.data.task?.agentSafe !== false
          const gate = agentSafe
            ? { decision: 'reject', reason: 'incomplete evidence: missing write receipt or a review verdict', breaker: { kind: 'incomplete-evidence' }, checks: [], rework: false }
            : { decision: 'reject', reason: 'task is not agent-safe; requires a human MR', breaker: { kind: 'not-agent-safe' }, checks: [], rework: false }
          return { gate, write, reviewA, reviewB, reworkRounds: rounds }
        }
        const out = value(
          await ctx.tools.execute(
            { name: 'openmirror_gate', args: { task: state.data.task.id, taskRef: state.data.task, write, reviewA, reviewB, reworkRounds: rounds } },
            signal,
          ),
        )
        const gate = out.gate
        if (gate.decision !== 'rework') return { gate, write, reviewA, reviewB, reworkRounds: rounds }

        // Reworkable rejection: collect reviewer + human MR feedback, run the writer again.
        const rw = value(
          await ctx.tools.execute(
            { name: 'openmirror_rework', args: { task: state.data.task.id, taskRef: state.data.task, reviews: [reviewA, reviewB], mrIid: state.data.submit?.mrIid ?? state.data.mrIid } },
            signal,
          ),
        )
        rounds += 1
        if (rw.receipt?.skipped || !rw.receipt?.commitSha) {
          return { gate: { decision: 'reject', reason: 'rework produced no commit: ' + (rw.receipt?.reason ?? 'no commit'), breaker: { kind: 'rework-failed', rounds }, rework: false }, write, reviewA, reviewB, reworkRounds: rounds, reworkBrief: rw.brief }
        }
        write = rw.receipt
        // Re-review the reworked commit on both slots before re-deciding (sequential —
        // the tool executor doesn't guarantee concurrent receipts).
        const a = value(
          await ctx.tools.execute({ name: 'openmirror_review', args: { task: state.data.task.id, taskRef: state.data.task, slot: 'reviewer-a' } }, signal),
        )
        const b = value(
          await ctx.tools.execute({ name: 'openmirror_review', args: { task: state.data.task.id, taskRef: state.data.task, slot: 'reviewer-b' } }, signal),
        )
        reviewA = a?.verdict ?? null
        reviewB = b?.verdict ?? null
        if (!(reviewA && reviewB)) {
          return { gate: { decision: 'reject', reason: 're-review after rework returned no valid verdict', breaker: { kind: 'incomplete-evidence', rounds }, rework: false }, write, reviewA, reviewB, reworkRounds: rounds, reworkBrief: rw.brief }
        }
      }
    },
  },
  {
    name: 'merge',
    confirm: (state) =>
      isScheduled(state) || state.data.gate?.decision !== 'proceed'
        ? undefined
        : 'Both reviewers passed. Submit ' + state.data.task?.id + ' as a Draft MR for review now?',
    async run(ctx, state, signal) {
      if (state.data.gate?.decision !== 'proceed') {
        return { merge: null, note: 'gate rejected; not merging' }
      }
      if (!isScheduled(state)) {
        return { merge: null, note: 'awaiting human approval (interactive gate)' }
      }
      // The account cannot merge — push the branch + open a Draft MR and hand it
      // to the reviewer (the liujinyang approve/merge flow). Jira closes only
      // after the reviewer merges, so this stage does NOT close the ticket.
      const out = value(
        await ctx.tools.execute(
          {
            name: 'openmirror_submit',
            args: {
              task: state.data.task.id,
              taskRef: state.data.task,
              write: state.data.write,
              reviewA: state.data.reviewA,
              reviewB: state.data.reviewB,
              gate: state.data.gate,
            },
          },
          signal,
        ),
      )
      if (!out.submitted) {
        return { merge: null, submit: out, note: 'MR submit failed: ' + (out.reason ?? 'not submitted') }
      }
      return { merge: { submitted: true, draft: out.draft }, submit: out, mrIid: out.mrIid, note: 'Draft MR opened; awaiting reviewer approve/merge' }
    },
  },
  {
    name: 'narrate',
    async run(ctx, state, signal) {
      const summary = await modelText(
        ctx,
        'Summarize this openmirror pipeline run: task, write, dual review verdicts, gate decision and merge outcome. Keep it under 5 lines.',
        {
          task: state.data.task,
          write: state.data.write,
          reviewA: state.data.reviewA,
          reviewB: state.data.reviewB,
          gate: state.data.gate,
          merge: state.data.merge,
        },
        signal,
      )
      return { summary }
    },
  },
]

export const { main, factory, createFactory, policy } = defineWorkflowLoop({
  id: 'openmirror.pipeline',
  version: '5.0.0',
  confirm: 'surface',
  deliverables: {
    directory: 'openmirror-pipeline-output',
  },
  skills: [
    {
      name: 'openmirror-pipeline',
      description: 'Playbook for the openmirror 7x24 pipeline skeleton',
      body: readFileSync(new URL('./skills/pipeline/SKILL.md', import.meta.url), 'utf8'),
    },
  ],
  name: 'openmirror-pipeline',
  tools,
  stages,
})
