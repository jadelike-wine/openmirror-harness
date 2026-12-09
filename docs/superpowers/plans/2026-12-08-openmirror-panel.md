# OpenMirror Panel Implementation Plan

> For agentic workers: use subagent-driven-development for the independent frontend and backend tasks; review against the approved spec before completion. Do not commit or push.

**Goal:** Display and operate the local demo pipeline inside the current Web workbench.

**Architecture:** Add a separately installable `demo/` subpackage with a demo-only backend row and admitted profile page. A managed resource owns deterministic stage execution and persisted state; UI queries snapshots and requests native effects.

**Tech Stack:** JavaScript ESM, Host profileRuntime/services/store, React and public web-ui, Vitest.

- [x] Extract existing `decideGate` into `demo/gate.mjs` with a compatibility re-export from `gate.mjs`, preserving its export and tests. This lets demo code share policy without importing real execution helpers.
- [x] Add `demo/demo-runtime.mjs` with `createDemoRuntime({store, assertCurrent, signal}, options)`. Public methods: `snapshot()`, `control({action,taskId})`, `close()`. Add backend behavior tests to the nearest workflow test: start, pause, resume, completion, refusal, bounded history, recovery, no real-mode input.
- [x] Add `demo/demo-services.mjs` with explicit query/effect schemas and managed resource. Inputs are strict `{}` for snapshot and `{action:'start'|'pause'|'resume', taskId?: DEMO_ID}` for control. Both use profile scope and owner authority. Backend has store/ui/services/managedServices only.
- [x] Add `demo/client/index.js` and descriptor for `pipeline-dashboard`. Render tasks and run history with simulated stage receipts. Use profile query/effect API; no browser-owned facts. Current run states are idle/running/paused/completed/blocked/failed. All controls preserve an operation id until its receipt is terminal. Dispose timers and invalidate pending queries on unmount.
- [x] Update package manifest and bilingual READMEs. Include adopted application sidebar navigation and no interface replacement. Run focused backend, frontend and existing pipeline tests via `node tools/toolchain/run.mjs exec vitest run --config examples/fde/vitest.config.mjs --maxWorkers=1`. Use the existing pinned pnpm JS entry through npm_execpath where Corepack is absent.
- [x] Review full diff. Install/adopt in a separate local home, start serve on a free loopback port, verify browser start/pause/resume/result/refresh. Leave the verified local instance running for the user; report URL and actual runtime. Do not execute the real pipeline.

Validation: Node v26.13.0; existing workflow plus backend controls 36/36, frontend controller 6/6, CSS layer guard 3/3. Full guards initially reported CSS layering (fixed and focused guard now passing) plus existing secrets-scan findings in ignored local GitLab data and unchanged README lines. Real browser verified sidebar, tasks, pause persistence, resume and completed simulated receipt. No commit/push/external connector calls.
