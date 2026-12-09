# OpenMirror 7×24 local demo workbench

Approved by the user on 2026-12-08. Add a profile-scoped plugin page to the existing workbench, with tasks, persistent run history, stage receipts and start/pause/resume. Adopt only in a dedicated local home. Keep the existing command-line real pipeline unchanged.

Backend owns execution, state and control. A current-profile managed resource advances deterministic fixture stages without an open browser. Start/pause/resume use declared native profile effects; snapshot uses a query. Persist state in the owner store. Restart recovers active runs as paused; unload drains timers. Keep one active run and bounded history. Reuse the pipeline gate rules. Every displayed commit/check/review is labeled simulated.

The demo backend imports no real execution helpers, launches no child processes and grants no network/exec capability. Only DEMO fixture task IDs are admitted. No request or environment variable can select real mode. Terminal stages produce a local receipt, never Jira, git pushes or MRs. No model account is needed.

The profile page is reachable from the sidebar and uses existing React and web-ui exports. It shows a task list, current run stage timeline, outcomes and recent runs. Control errors preserve last readable state. Queries refresh only while the page is mounted, with stale results invalidated on unload/revocation; backend timers own progress. Pausing freezes the next stage. Start cannot duplicate an active run; resume cannot re-run completed stages.

Acceptance: native plugin install/adoption; browser visibility; start then pause freezes progress; resume reaches successful result; rejected/high-risk fixtures fail closed; refresh retains history; restart pauses active work; disabling cleans up; real configuration cannot cause external operations.
