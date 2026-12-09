# Openmirror 流水线

[English](README.md) | 简体中文

**7×24 openmirror agent 流水线**，实现为 Agnes workflow-loop 插件——根目录设计文档
[`openmirror-pipeline-plan.md`](../../../../openmirror-pipeline-plan.md) 的
第一阶段（骨架）落地。

## 现在是什么（骨架，确定性）

把 `agent-safe` 任务变成合并回执的分阶段 loop：

```
discover -> write -> review-a -> review-b -> gate -> merge -> narrate
```

- **discover** 从 fixture 目录选一个 `agent-safe` 任务。
- **write** 产出确定性的写码回执（commit sha、文件、检查项）。
- **review-a / review-b** 两个独立只读审查结论（真实设计里是不同模型槽位）。
- **gate** 应用 fail-closed 规则：任一审查 `reject`、任一 `risk: high`、或任务非
  `agent-safe`，都阻断自动合并并记录熔断器。
- **merge** 只在定时运行（输入带 `[openmirror-scheduled]`）时自动合并；交互运行会停下
  让人工确认。

全部 fixture 驱动，因此 loop、stage 图、gate 表与熔断器都可在无模型调用的情况下单元测试。

## 下一步要改的（真实 stage）

第 1 步（已完成）：`write` stage 已有 **真实路径** —— `sessions.runRealWrite` 依次跑
worktree + `agh -p` headless 编码会话 + 提交 + 配置的检查项，产出与 gate/merge stage
消费的回执同形状。已端到端验证：真实 `agh -p` 会话在 worktree 里创建 `hello.txt`，
编排器完成提交（commit `5b51ff4`，回执 `{ commitSha, files: ["hello.txt"], checks, status: "committed" }`）。

用 `agh -p`（print 模式）而非 `agh run --bundle`：`-p` 无需安装组合 bundle；
等本插件作为 package 装进 profile 后仍可切回 `--bundle`。

按运行切换 fixture / real：

```sh
OPENMIRROR_PIPELINE_MODE=real agh ...   # 或在 config/pipeline.json 里设 "mode": "real"
```

环境变量覆盖（本机专属值不入库）：

```sh
OPENMIRROR_AGH_ENTRY=/Applications/AgnesCode.app/Contents/Resources/agh/agnes.mjs
OPENMIRROR_WRITER_MODEL=<route>/<model>   # 例如 Settings → Models 里添加的账号
AGH_HOME="$HOME/Library/Application Support/AgnesCode/agh"   # 桌面应用 home
```

exec 侧注意：`agh -p` 遇到未关闭的 stdin 管道会一直阻塞——spawn 时必须
`stdio: ['ignore','pipe','pipe']` 或 `< /dev/null`。

第 2 步（已完成）：`review-a` / `review-b` 已有 **真实只读路径** ——
`sessions.runRealReview` 先算 worktree diff，再在各槽位的模型路由上跑 `agh -p`
会话（`OPENMIRROR_REVIEWER_A_MODEL` / `OPENMIRROR_REVIEWER_B_MODEL`，其次
`sessions.<slot>.model`，否则 profile 默认路由），并按 §4.4 固定模板
（结论/风险/做了什么/问题/残余风险/验证）解析出 gate 消费的
`{verdict, risk, issues, fixes}`。解析按附录 C fail-closed：结论非「通过」→
打回；打回但无可执行条目 → `valid: false`（证据不全）。`sessions.<slot>.tools`
白名单（read/grep/find/ls/shell/…）去掉 `edit`/`write`，审查器无法经工具改文件。
已端到端验证：reviewer-a 对 e2e 提交判通过、reviewer-b 判打回，冲突 →
fail-closed 规则真实生效。

待接入（后续步骤，stage 图不变）：

- `openmirror_merge` → GitLab MR + 另一个 bot 账号的 `/approve` + merge
- `openmirror_discover` → GitLab issues / 门禁债台账 / 失败 CI（当前列确定性目录以保证测试可复现）

模型端点 / key 全在 **Settings → Models**（Agnes 内置账号）里选，绝不写死在插件或配置里。
`config/pipeline.json` 存仓库根、worktrees 目录、默认分支、writer 会话上限与检查项；
`sessions.writer.model` 留空则用 profile 默认路由指向的账号/模型。详见设计文档 §4。

## 安装与运行

从源码路径安装（教学风格，参考 FDE README）：

```sh
agh plugins add ./examples/fde/openmirror-pipeline
```

跑 loop：

```sh
agh --new --agent @agnes-fde/openmirror-pipeline --openmirror-pipeline \
    -p "Run the openmirror pipeline for task=B2CBASE-DEMO-001 and stop before merging so I can approve."
```

定时 / 无人值守（自动合并）：

```sh
agh --new --agent @agnes-fde/openmirror-pipeline --openmirror-pipeline \
    -p "[openmirror-scheduled] Run the openmirror pipeline for task=B2CBASE-DEMO-001."
```

### 直接从仓库跑（不依赖 `agh plugins add`）

`agh plugins add` / `agh package inspect` 可能对**所有**源码包（含官方示例）都报
`E_PACKAGE_STATE`。那是实例的包管理子系统问题，不是本插件的问题，所以 `run-pipeline.mjs`
绕过安装器直接驱动 loop：

```sh
node --import tsx examples/fde/openmirror-pipeline/run-pipeline.mjs \
    --task B2CBASE-DEMO-001 --scheduled
```

driver 只负责挂载 `main`、给它一个真实 exec 端口、把 workflow 跑到 idle：每个 stage、门禁规则、
rework 轮次都还是插件自己的逻辑。`resolve-externals.mjs` 补上 Host 平时提供的模块——等包能装进
profile 后删掉它，同一个 loop 就能由 daemon 定时跑。

| 参数 | 含义 |
| --- | --- |
| `--task <id>` | 任务 id，real 模式下是 Jira key |
| `--scheduled` | 无人值守：提交 Draft MR（默认交互） |
| `--interactive` | 停在合并确认处 |
| `--real` / `--fixture` | `OPENMIRROR_PIPELINE_MODE`（默认 `fixture`） |
| `--yes` | 批准 tool-policy 的 `ask` 决策（无人值守运行自动批准） |
| `--json` | 输出运行记录而非摘要 |

退出码：`0` 门禁通过且 Draft MR 已开，`1` 被拒或未完成，`2` 停在人工确认。每次运行会在启动目录写
`openmirror-pipeline-output/<run>/<n>-report.md` 与 `run.json`。

real 模式还需要 `OPENMIRROR_AGH_ENTRY`（桌面安装不在 PATH 上）、`JIRA_BUGFIX_COOKIE` 里的 Jira
cookie、`glab` 登录态，以及指向存在 `origin/<defaultBranch>` 的 checkout 的 `repo.root`。

## 测试

仓库根目录：

```sh
pnpm exec vitest run --config examples/fde/vitest.config.mjs --maxWorkers=1
```

`openmirror-pipeline` 的测试文件由该配置的 `examples/fde/*/test/workflow.test.mjs` glob 覆盖。
单独跑：

```sh
pnpm exec vitest run examples/fde/openmirror-pipeline/test/workflow.test.mjs --maxWorkers=1
```

## 信任与验证

- 后端插件是受信任的进程内代码；capability 声明服务于 review 与 policy，不是任意代码隔离。
- 该骨架只用 `tools` 与公共 `defineWorkflowLoop`，无 sibling import。
- merge 是写工具且被门禁：定时运行只读、交互运行需人工确认。

## 本地演示可视化入口

通过[独立的本地演示插件](demo/README.zh-CN.md)，在 Web 侧栏查看任务、阶段进度和结果，并启动、暂停、继续。演示包不包含真实连接器，不创建周期性真实任务。
