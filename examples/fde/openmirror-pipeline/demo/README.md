# OpenMirror 7×24 local demo dashboard

English | [简体中文](README.zh-CN.md)

A separately installable Web page for the pipeline's local fixtures. It shares the gate rules with the command-line pipeline, but contains no live connector, model call, command execution, Jira update, git push or MR creation. Its demo backend row grants only UI, owner state and declared profile/managed services. The package also includes a separately scoped read-only source row. Environment variables cannot select real mode.

From a built checkout, with Node 26 selected (or the pinned mise runtime), use a separate absolute home:

```sh
export AGH_HOME="$HOME/.agh-harness-dev"
node agnes.mjs serve
```

In a second terminal, export the same AGH_HOME and install from the repository root:

```sh
node agnes.mjs plugins add ./examples/fde/openmirror-pipeline/demo
node agnes.mjs app preview @openmirror/pipeline-demo --json
node agnes.mjs app adopt @openmirror/pipeline-demo --yes
```

Review the install capabilities and application preview before adoption. The application adds a sidebar page without replacing standard interface roles or selecting an agent. Installation/trust and application adoption are separate operations. It occupies the profile's application selection; use a dedicated home to preserve existing applications.

Reload Web and open **OpenMirror 7×24** in the sidebar. No conversation or model account is required. Choose a task and click **Start demo** (开始演示), **Pause** (暂停) or **Continue** (继续). If the native admission returns an approval request, review it in the host **Approvals** view, then retry the original operation. Terminal unknown receipts are never replayed as new operations.

The backend advances six local stages every 2.5 seconds even when the page is closed. Pause freezes the next stage; continue resumes it. At most one run is active, and the last ten runs are retained in the owner store across browser refreshes. A service restart restores active work as paused and requires Continue. The success fixture produces a simulated local receipt; rejected/high-risk/unsafe fixtures stop at the gate. Commit hashes, files, checks and review text are fixture data, not evidence of actual engineering work. The demo runs one selected task at a time; it does not schedule recurring real work.

To remove the page, restore the official interface in Settings → Application, then disable `@openmirror/pipeline-demo`. Do not clear an application's selection in a different home. Backend unload drains its timer; saved history remains.

Tests from the repository root, with `npm_execpath` set to an existing pinned pnpm JS entry if Corepack is absent:

```sh
node tools/toolchain/run.mjs exec vitest run --config examples/fde/vitest.config.mjs examples/fde/openmirror-pipeline/test/workflow.test.mjs --maxWorkers=1
node tools/toolchain/run.mjs exec vitest run examples/fde/openmirror-pipeline/demo/client/controller.test.ts --maxWorkers=1
```

## Real tasks and user login

The separate [real-task page](sources/README.md) lets users sign into Jira and enter a GitLab Token to read actual task/MR/CI state. It has no execution controls. Demo stage receipts remain synthetic; credentials for the source page are saved in the profile's own plaintext metadata store and survive a restart until you disconnect.
