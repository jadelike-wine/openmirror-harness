# Openmirror pipeline

English | [简体中文](README.zh-CN.md)

The **7×24 openmirror agent pipeline** as an Agnes workflow-loop plugin — the first,
skeleton-stage implementation of the design in
[`openmirror-pipeline-plan.md`](../../../../openmirror-pipeline-plan.md) at the repo root.

## What this is today (skeleton, deterministic)

A staged loop that turns an `agent-safe` task into a merge receipt:

```
discover -> write -> review-a -> review-b -> gate -> merge -> narrate
```

- **discover** selects an `agent-safe` task from a fixture catalog.
- **write** produces a deterministic write receipt (commit sha, files, checks).
- **review-a / review-b** are two independent read-only verdicts (distinct model slots in the real design).
- **gate** applies the fail-closed rules: a `reject` from either reviewer, any `risk: high`,
  or a non-`agentSafe` task blocks auto-merge and records a circuit-breaker.
- **merge** is auto only on a scheduled run (`[openmirror-scheduled] ...` input);
  an interactive run stops and asks the human to approve.

Everything is fixture-driven so the loop, stage graph, gate table and breakers are
unit-testable with no model calls.

## What changes next (real stages)

Step 1 (done): the `write` stage now has a **real path** — `sessions.runRealWrite` runs
a worktree + `agh -p` headless coding session + commit + configured checks, producing
the same receipt shape the gate/merge stages consume. Verified end-to-end: a live
`agh -p` session created `hello.txt` in a worktree and the orchestrator committed it
(commit `5b51ff4`, receipt `{ commitSha, files: ["hello.txt"], checks, status: "committed" }`).

`agh -p` (print mode) is used instead of `agh run --bundle` because `-p` works without
a composed bundle; `--bundle` stays the option once this plugin is installed as a package.

Switch fixture → real per run:

```sh
OPENMIRROR_PIPELINE_MODE=real agh ...   # or set "mode": "real" in config/pipeline.json
```

Environment overrides (machine-local values stay out of the repo):

```sh
OPENMIRROR_AGH_ENTRY=/Applications/AgnesCode.app/Contents/Resources/agh/agnes.mjs
OPENMIRROR_WRITER_MODEL=<route>/<model>   # e.g. the account added in Settings → Models
AGH_HOME="$HOME/Library/Application Support/AgnesCode/agh"   # desktop-app home
```

Exec-side caveat: `agh -p` blocks forever on an open stdin pipe — spawn it with
stdin ignored (`stdio: ['ignore','pipe','pipe']`) or `< /dev/null`.

Step 2 (done): `review-a` / `review-b` now have **real read-only paths** —
`sessions.runRealReview` computes the worktree diff, runs an `agh -p` session
on each slot's model route (`OPENMIRROR_REVIEWER_A_MODEL` /
`OPENMIRROR_REVIEWER_B_MODEL`, else `sessions.<slot>.model`, else the profile
default), and parses the fixed §4.4 verdict template (`结论/风险/做了什么/问题/
残余风险/验证`) into the gate's `{verdict, risk, issues, fixes}` shape. Parsing
is fail-closed per Appendix C: any conclusion other than 通过 → reject, and a
reject without an actionable item → `valid: false` (missing evidence). A
`sessions.<slot>.tools` allowlist (read/grep/find/ls/shell/…) drops `edit`/`write`
so the reviewer cannot touch files; verified end-to-end — reviewer-a passed the
e2e commit while reviewer-b rejected it, correctly exercising the conflict →
fail-closed rule.

Step 3 (done): the `gate` stage now runs a **rework loop** — a reviewer `reject`
with actionable feedback (or human MR review notes via `fetchMrFeedback`)
sends the task back to the writer; `runRealRework` reuses the worktree, prompts
the writer with the combined `buildReworkBrief`, and re-runs both review slots
before re-deciding the gate. The loop stops at `cfg` rework budget (3 rounds)
or on a non-reworkable rejection (high-risk finding, missing evidence) and
fails closed to a human. `merge` now also calls `openmirror_mr_ready` first:
a **Draft MR is marked ready** (`PUT draft=false`) before merging, and other
blockers (conflicts, not-open) are reported as gate blockers. After a merge,
`openmirror_jira_close` walks the ticket through **resolve → close** via the
live Jira workflow (`cfg.jira.transitions` ids `resolve: '5'`, `close: '701'`,
resolution `完成`; cookie read from the env var named by `cfg.jira.cookieEnv`).

Step 4 (done): the two stub ends are now real.

- `openmirror_discover` queries Jira for open B2CBASE issues labelled
  `agent-safe` (`cfg.jira.taskLabel`) in real mode — each issue becomes a
  same-shape task (id/ticket/title/branch/agentSafe). Fixture entries stay
  merged so a manually-seeded task still resolves; an unreachable Jira falls
  back to the deterministic catalog.
- `openmirror_submit` replaces the `openmirror_merge` stub: it pushes the
  worktree branch and opens a **Draft MR** carrying the pipeline evidence
  (`buildMrDescription`: dual-review verdicts, gate, checks, the Codex/gpt-6.1-sol
  trailer), and stores the live `mrIid` in state. The account cannot merge —
  the pipeline stops at the MR and the human reviewer approves + merges it
  (the liujinyang flow). `openmirror_jira_close` therefore only runs after a
  human merge, not inside the automated stage.

What the pipeline intentionally does NOT do: call the GitLab merge or approve
APIs, or pick a model/account — those stay out of the automated path and in
the reviewer's hands for this pilot.

Model endpoints/keys are chosen in **Settings → Models** (Agnes built-in accounts), never
hardcoded in the plugin or config. `config/pipeline.json` holds repo root, worktrees dir,
default branch, writer-session limits and the check list; leave `sessions.writer.model` empty
to use whatever account/model the profile's default route points at. See the plan's §4.

## Install and run

Install from source path (teaching style, per the FDE README):

```sh
agh plugins add ./examples/fde/openmirror-pipeline
```

Run the loop:

```sh
agh --new --agent @agnes-fde/openmirror-pipeline --openmirror-pipeline \
    -p "Run the openmirror pipeline for task=B2CBASE-DEMO-001 and stop before merging so I can approve."
```

Scheduled/unattended (auto-merge):

```sh
agh --new --agent @agnes-fde/openmirror-pipeline --openmirror-pipeline \
    -p "[openmirror-scheduled] Run the openmirror pipeline for task=B2CBASE-DEMO-001."
```

### Run it from the repository (no `agh plugins add`)

`agh plugins add` / `agh package inspect` can fail with `E_PACKAGE_STATE` for *every* source
package, the bundled examples included. That is the instance's package subsystem, not this
plugin, so `run-pipeline.mjs` drives the loop without the installer:

```sh
node --import tsx examples/fde/openmirror-pipeline/run-pipeline.mjs \
    --task B2CBASE-DEMO-001 --scheduled
```

The driver mounts `main`, gives it a real exec port and steps the workflow to idle: every stage,
gate rule and rework round is the plugin's own. `resolve-externals.mjs` supplies the modules the
Host normally provides — delete it once the package installs into a profile again, and the same
loop runs scheduled by the daemon.

| flag | meaning |
| --- | --- |
| `--task <id>` | task id; a Jira key in real mode |
| `--scheduled` | unattended: submit the Draft MR (default is interactive) |
| `--interactive` | stop at the merge confirmation |
| `--real` / `--fixture` | `OPENMIRROR_PIPELINE_MODE` (default `fixture`) |
| `--yes` | approve tool-policy `ask` decisions (an unattended run approves them itself) |
| `--json` | print the run record instead of a summary |

Exit codes: `0` gate passed and the Draft MR is open, `1` refused or unfinished, `2` parked on
the human approval. A run writes `openmirror-pipeline-output/<run>/<n>-report.md` plus `run.json`
under the launch directory.

Real mode also needs `OPENMIRROR_AGH_ENTRY` (a desktop install is not on PATH), a Jira cookie in
`JIRA_BUGFIX_COOKIE`, `glab` auth, and `repo.root` pointing at a checkout with `origin/<defaultBranch>`.

## Tests

From the repo root:

```sh
pnpm exec vitest run --config examples/fde/vitest.config.mjs --maxWorkers=1
```

The `openmirror-pipeline` test file runs under that config's `examples/fde/*/test/workflow.test.mjs` glob.
Individual run:

```sh
pnpm exec vitest run examples/fde/openmirror-pipeline/test/workflow.test.mjs --maxWorkers=1
```

## Trust and verification

- Backend plugins are trusted in-process code; capability declarations support review and policy,
  not arbitrary-code isolation.
- This skeleton uses only `tools` and the public `defineWorkflowLoop`; no sibling imports.
- Merge is a write tool and is gated: read-only for scheduled runs, human-confirmed for interactive runs.

## Visual local demo

[Install the separate local-only dashboard](demo/README.md) to see tasks, progress, results and start/pause/resume inside Web. The demo has no live connectors and does not create recurring real tasks.
