# Real OpenMirror tasks: read-only connections

English | [简体中文](README.zh-CN.md)

The **Real tasks (read-only)** sidebar page is part of the same workbench package as the local demo, with its own backend row and service allowlist. Install and explicitly adopt the package as described in [the workbench setup](../README.md). No model or selected conversation is required.

## Connect yourself

- **Jira:** choose **Sign in to Jira** (自行登录 Jira). A dedicated Chrome window opens on `https://jira.myhexin.com/login.jsp`. Complete the site's login yourself, return to the workbench and choose **Finish login** (完成登录). The backend reads only cookies matching the Jira API URL and verifies them with GET `/rest/api/2/myself`. A closed or cancelled window does not count as login. The dedicated window is closed after successful verification. This login-window adapter currently supports macOS with Google Chrome installed; other environments may use a Jira PAT instead.
- **GitLab:** choose **Prepare Token input** (准备 Token 输入), then enter your existing token in the password field and choose **Connect** (安全连接) within 30 seconds. Use a token restricted to the read API scopes your organization permits. The backend verifies it with GET `/api/v4/user` at `https://gitlab-outer.myhexin.com`. Jira PAT entry is available in the same way.
- If the Host asks for native approval, review the request in **Approvals**, then retry the same operation. Credentials never go in that operation's input: the password value travels in one frame over a native subject-bound, short-lived profile stream. If the grant expires, prepare a new input channel. Unknown operations are not retried as new ones.
- **Disconnect** forgets that source's credential. **Refresh read-only state** fetches the current task/MR/CI facts. A failed source is shown as unavailable, not as an empty successful task list.

A verified credential is saved in this profile's own metadata store so it survives a restart. That store is plaintext JSON on disk, readable by this plugin's owner and by nothing else in the Harness; it is not an OS keychain and it is not encrypted at rest. The input clears immediately after submission and values are never returned to the page, placed in operation journals or included in plugin errors. **Disconnect** deletes the saved record, and so does a credential the source rejects. A restored credential is re-validated by the first read, which demotes a dead one to **expired** instead of showing an empty task list. The temporary login browser has a private newly created profile; this plugin never attaches to an existing browser profile or reads OpenMirror/CUE's credential files. Only the owned login browser process/profile is closed/removed. Human actions inside the login browser belong to the user.

## What the progress means

Jira search reads B2CBASE issues whose summary matches `openmirror`, including non-open statuses. The GitLab source reads recent MRs in project 1382 (OpenMirror), selects `openmirror` titles, `pipe/` branches and MRs matching the returned Jira issue keys, then reads their actual head-pipeline status. The task page labels Jira status, MR state/draft and CI state separately. It never infers task completion from an MR or manufactures a percentage. A Jira-unavailable task can still show a GitLab association with unknown Jira status.

Each source is bounded to three pages of 40 items; at most 24 MR details and the most recent 40 tasks are shown. Bounds or failed CI details are visible as partial-result notices. API responses are bounded to 2 MiB, requests time out and stale identity/cancelled reads are discarded. Task data is untrusted display text. Links stay on the fixed source origins. Source endpoints are fixed, use GET without a body, refuse redirects and use HTTPS. No arbitrary URL, project, method, write endpoint or execution command is accepted from the page.

This page cannot start agents, claim/transition Jira tasks, execute code, push branches, create/approve/merge MRs or trigger CI. The separate **OpenMirror 7×24** page still runs only local fixture demos. Opening the connection page does not connect accounts or execute either workflow.

## Verification

From the repository root under the supported Node toolchain:

```sh
node tools/toolchain/run.mjs exec vitest run --config examples/fde/vitest.config.mjs examples/fde/openmirror-pipeline/test/workflow.test.mjs --maxWorkers=1
node tools/toolchain/run.mjs exec vitest run examples/fde/openmirror-pipeline/demo/sources/client/sources-controller.test.ts --maxWorkers=1
```

Tests use synthetic account data and injected network/login implementations; no real credentials or remote writes. Authenticated live acceptance requires the human's own Jira login/GitLab Token and cannot be claimed from mock tests.

The interaction and fixed source boundaries were informed by OpenMirror CUE's `server/sources.ts`, `server/desk.ts` and human-owned login partition design. This is an independent adapter for the Harness profile service/stream contracts; it does not import CUE implementation code or access CUE's live stores.
