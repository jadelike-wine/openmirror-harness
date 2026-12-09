# OpenMirror read-only sources implementation plan

Goal: add a Jira/GitLab login page and actual task/progress reads without any automation execution.
Architecture: a distinct source backend row and current-profile managed resource, fixed-origin GET client, ephemeral secrets, authenticated credential stream, native control effects and a read-only profile page. Preserve existing demo code and history.

- [x] Implement `demo/sources/reader.mjs`: fixed API endpoints, bounded pages and payloads, source normalization, actual Jira/MR/CI states, partial/error semantics. Tests in the nearest pipeline workflow test, synthetic requests only.
- [x] Implement `demo/sources/runtime.mjs` and `login.mjs`: in-memory connections, source control grants, dedicated human Chrome login, stale/cancelled login invalidation and process cleanup. Never send secrets in effect inputs.
- [x] Implement `demo/sources/services.mjs`: snapshot query, metadata-only auth effects, native subject-bound credential stream. Update explicit static manifest declarations and client allowlists.
- [x] Add `demo/client/sources.js` and controller tests: login/Token UI, source state, real-task list, actual MR/CI progress, no execution controls, no key echo; independent availability lifecycle and stale-read protection.
- [x] Add bilingual setup/privacy/limits docs. Run only affected tests/format checks through the repository toolchain (Node v26.13.0 supported locally), inspect final diff, install/adopt in the dedicated local home and show the read-only connection page. No commits, pushes or external writes; do not enter user credentials for them.

Validation (Node v26.13.0, pnpm10.34.5): 41 workflow/backend tests, 14 source-controller tests and 3 CSS-layer checks passed. Browser verified independent source page, disconnected states, native GitLab credential stream ready and close, Jira dedicated browser launch and cancel; no real credential was entered and no authenticated task list was claimed. Full repository guards retain the previously recorded unrelated secret-scan findings; no full-suite rerun was launched.
