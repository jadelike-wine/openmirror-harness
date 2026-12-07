# openmirror 7×24 AI Agent 生产线 — 实现方案

> 底座：`openmirror-harness`（Agnes Harness，可插拔 agent harness）
> 目标仓库：`gitlab-outer.myhexin.com/10jqka/aigc/open-mirror-app`
> 参考样板：liujinyang 账号下的 7×24 自动化线（Claude/Codex 写码 → GPT-6.1 Sol + Grok 交叉审查 → bingguanqi 自动 approve → 自动 merge）
> 版本：v0.1 草案 · 2026-12-04 · 目标档位：**全自动 auto（无人值守直通 master）**
> 状态：设计稿。落地前必须完成「第 0 步：侦察现成机制」。

## TL;DR

复刻 liujinyang 那条 7×24 自动化线，但**以 openmirror-harness 为编排底座、按可信工程方式建**：常驻 Orchestrator 循环「发现问题 → 多 worktree 并行改码 → 双会话交叉审查 → 自动审批 → 自动合并」，每一步落账可回溯、可熔断。**写码与审查全部在 harness 内闭环，模型只用 Agnes 内置账号（Agnes AI）的模型**，不套外部 CLI、不接外部模型网关；模型/账号在 Web 界面（Settings → Models）里随时可切，代码与配置不写死任何端点。liujinyang 线最大的隐患（AI 审 AI 无人类总责、CI 门禁形同虚设、无预算上限）在本文档的护栏一节逐条对冲。

## 0. 前置事实（本机已验证，2026-12-04）

| 项 | 状态 | 证据 |
|---|---|---|
| GitLab PAT | ✅ 可读 open-mirror-app（id=1382） | 上一轮 `GET /api/v4/user` 200 |
| Agnes Harness 源码 | ✅ 本地 openmirror-harness 可构建，headless 能力齐全：`agh run --bundle --model --json`、SDK `runHeadless`、unattended turns、步数/时间/预算上限、进度自检 | `docs/guide/headless.md` |
| Agnes 内置模型 | ✅ Web 界面 **Settings → Models** 添加 Agnes AI 账号（key 由 `api.agnes-ai.cn` / 国际网关 `apihub.agnes-ai.com` 签发），即可在会话里选 agnes-3.0-flash / pro 档等内置模型；换模型/换账号全程界面操作，代码零改动 | `docs/guide/quickstart.md`、`docs/reference/configuration.md` |
| 本地 LLM 网关 | ⚠ cc-switch 代理（`127.0.0.1:15721`）在本机跑着（claude 经它映射到 agnes-3.0-flash）——本期不用它，保留作日后接外部模型的可选回退 | `~/.claude/settings.json`、lsof |
| `~/.dot-work/openmirror-loop-20261112` | ⚠ 空目录 + trusted 项目记录，暗示团队**已有现成 loop 机制**，须先侦察 | 目录 11-12 创建，对应 liujinyang 提交高峰起始日 |

**结论**：写码环与审查环都跑在 Agnes headless 会话里，模型全部用 Agnes 内置账号的模型，界面选择、代码零写死；合并环需两个 GitLab 账号（GitLab 规则：作者不能批准自己的 MR）。

---

## 1. 目标与非目标

### 目标
- 一条常驻流水线：自动从 GitLab 发现问题/需求/技术债 → 改码 → 交叉审查 → 自动审批 → 自动合入 `master-main`。
- 全程以 openmirror-harness 为底座：编排、并行 worktree、审计账本、熔断都用 harness 能力，不自造轮子。
- 每一步留痕（谁发现的、改了哪些文件、审查结论、谁批的），支持事后审计。

### 非目标（本期不做）
- 不自动改主干的**架构级**变更、依赖大版本升级、CI 门禁配置本身（走人工 MR）。
- 不碰 `release/*`、`master-main` 直接提交（只允许经流水线合入）。
- 不覆盖 open-mirror-app 之外的仓库（接口预留，先单仓库跑通）。

---

## 2. 总体架构

```
                ┌─────────────────────────────────────────────────────────────────────┐
                │ Orchestrator（Agnes 插件，常驻 daemon，跑在 dev 机/常驻机）  │
                │  openmirror-harness: defineWorkflowLoop + child-agents    │
                │  + git-worktree-contract + ledger（审计账本）             │
                └──┬───────────────┬───────────────┬──────────────┬────────┘
                   │               │               │              │
            ① 发现 Scanner    ② 改码 Writer    ③ 交叉审查 Reviewer   ④ 审批+合并 Gate
                   │               │               │              │
            GitLab API      Agnes headless     Agnes headless    GitLab API
            Issues/待办/    编码会话           双审查会话          bot 账号 A approve
            CI 失败/门禁债  （worktree 隔离，   （模型 B/C，同      bot 账号 B merge
                              每任务独立）     固定模板）
```

所有 agent 环（写码、审查）都是 **Agnes headless 会话**：`agh run --bundle pipe/<stage> --model primary=<route>/<model> --json`（或 SDK `runHeadless`），在各自 worktree 的 cwd 里跑。模型只用 **Agnes 内置账号的模型**（界面 Settings → Models 里选的），不依赖任何外部 CLI 或外部模型网关。

- **① 发现**：三类任务源——a) GitLab Issues（含 B2CBASE 工单）；b) 门禁/技术债台账（liujinyang 线的 `B2CBASE-3726` 全仓债务清理 campaign 就是这种）；c) 失败的 CI 任务/flaky 测试（修复欠账，liujinyang 线欠下且未还）。每个任务打上 `agent-safe` 标签后才进入流水线（白名单制，见 §7）。
- **② 改码**：每个任务开一个 worktree（`git-worktree-contract`），由 Agnes 编码会话领取，产出特性分支 `pipe/<ticket>-<slug>`。并行度上限可配（建议 2–3）。
- **③ 审查**：两个独立 Agnes 审查会话（不同 Agnes 内置模型/账号路由）各自读完整 diff + 仓库上下文，输出**固定模板**结构化结论（结论/风险/做了什么/问题/残余风险，抄 liujinyang 线的 Grok Bot 模板，它本身设计得好）。两方都通过才进入 ④；任一方不通过 → 打回 Writer 修复（最多 N 轮，见 §8）。
- **④ 审批+合并**：bot 账号 A 发 MR 并 `/approve`（bot B 或人类账号），确认合并保护通过后代调 merge API。全自动档下无人为介入点，但每次合并写 ledger + GitLab 系统日志双份留痕。

## 3. 插件设计（openmirror-harness 落地）

新插件 `packages/openmirror-pipeline/`（或先放 `examples/` 下验证，再晋升为正式包，遵循仓库 AGENTS.md 的包边界规则）。

### 3.1 编排主体：一个 stage 化 workflow loop

参考 `examples/fde/ops-runbook`（常驻巡检范式）+ `docs/guide/code-workflows.md` 的 `tools.workflow({stages})`：

```
Loop（常驻，间隔可配，默认 30min）:
  Stage A  Discover      拉 GitLab Issues / 门禁台账 / 失败 CI，过滤 agent-safe，
                          产出任务清单（含优先级、影响面预估），写 ledger
  Stage B  Plan & Branch 为每个任务分配 worktree + 写码模型路由（§4 模型矩阵），
                          生成分支名 pipe/<ticket>-<slug>，领牌上锁（防双领）
  Stage C  Write         在各自 worktree 跑 Agnes headless 编码会话
                          （agh run --bundle writer --model primary=<route>/<model>，cwd=worktree），
                          会话内用仓库自带工具完成改码，完成标准：本仓工具链检查通过
                          （mise exec -- node tools/toolchain/run.mjs 等）且只改白名单内文件，
                          commit message 带 B2CBASE 工单号
  Stage D  Review        并行开两个 Agnes headless 审查会话（§4 模板，不同模型路由），
                          各自读 diff + 仓库上下文，收结构化结论
  Stage E  Gate          两方通过 → 自动走 ④；不通过 → 带审查意见回 Stage C（≤3 轮，
                          下一轮会话带上轮审查意见作为输入），
                          仍不过 → 关任务、开人工跟进 Issue、该任务熔断计数 +1
  Stage F  Merge         bot 审批 + merge + 删除源分支；写 ledger；触发后续验证（§6.3）
```

实现要点：
- 用 `@agnes/plugin-runtime` 的 `defineWorkflowLoop`（fde 五个示例全部用它，是官方稳定契约）；每个 stage 一个 child-agent，任务之间不共享可变状态，只经 ledger 传事实。
- **写码/审查会话是 headless 的**（`docs/guide/headless.md`）：unattended 轮次不会卡在审批上（`UNATTENDED_APPROVAL_REFUSED` 直接拒回给模型继续跑），每个会话可设 `--max-turns` / `--timeout` / `--max-budget` 三重上限；开启 preset 的 `progress_check_steps` 防打转。审查会话是只读预设（`toolPolicy.readOnly` 或 `--permission read-only`），写码会话用 `workspace-write`。
- **不合并 worktree**（`workflow` 工具文档明确说成员写同文件会互相覆盖）：每任务独立 worktree + 特性分支，合入靠 GitLab MR，天然不互相踩。
- 常驻形态：daemon 模式（`packages/daemon`）跑 loop，`schedule` 工具控制间隔；进程崩溃恢复靠 harness 的 ledger checkpoint（Loop 5.0.0 官方 checkpoint codec，旧 checkpoint fail closed，升级后开新会话——这点照做）。
- 预算：每轮 Stage A 先算配额（模型调用次数、$ 上限、并发 worktree 数），超配就停手不领新任务（§8）；单个 headless 会话自身还有 `--max-budget` 信用上限（exit 4 = blocked/budget，orchestrator 据此熔断）。

---

## 4. 模型接入：只用 Agnes 内置模型（界面选择，代码不写死）

核心理念：写码环和审查环**都用 Agnes 自己的编码 agent 跑**，外部 CLI（codex/claude）和外部模型网关都不进流水线；模型只用 Agnes 内置账号（Agnes AI）提供的模型，在 Web 界面选，不在代码里写死：

### 4.1 模型槽位（全部在 Web 界面配置，代码不写死端点/模型）

**核心原则：配置文件里只出现逻辑槽位（路由名），不出现任何 endpoint/key/模型 id。模型账号与模型选择全部走 Agnes 的可视化入口：**

| 界面入口 | 你在这里填什么 | 文档依据 |
|---|---|---|
| **Settings → Models → Add account** | 选 **Agnes AI**（或 Agnes AI International）账号、填 key（`api.agnes-ai.cn` / `apihub.agnes-ai.com` 签发），界面直接 **Verify & save**；之后随时可换默认模型、调上下文预算 | `docs/guide/quickstart.md` |
| **Settings → Models（模型选择器）** | 新建会话/路由时选具体内置模型（agnes-3.0-flash / pro 档等）；换模型 = 界面点选，代码零改动 | `docs/guide/getting-started.md`、`docs/reference/configuration.md` |
| **Settings → Permissions → Credentials** | 通用凭据库（Agnes 账号 key 的 write-only 存储/轮换） | `docs/guide/credentials.md` |

三个逻辑槽位与它们该指向的模型档位（档位是建议，指向哪个内置模型由你在界面上定）：

| 槽位 | 该指向什么模型 | 说明 |
|---|---|---|
| `writer` | 编码能力强的主力模型 | 写码会话；Agnes 会话内自带 shell/edit/test 工具，直接改码跑检查 |
| `reviewer-a` | 与 writer 不同的 Agnes 内置模型/档 | 不同档避免同源自检（如 flash 写码 + pro 档审查） |
| `reviewer-b` | 再一个不同的 Agnes 内置模型/档 | 与 writer/reviewer-a 都不同源；界面随时可换模型档位 |

- 本期不接外部模型网关；cc-switch 代理（`127.0.0.1:15721`）与 `@agnes/model-adapters`（接 Ollama/vLLM）均留作日后可选扩展，不进默认流水线。

### 4.2 写码环怎么跑（Agnes 编码会话，不是 CLI）

每个任务一个 Agnes headless 会话，在 worktree 的 cwd 里跑，模型走 §4.1 的 `writer` 槽位（槽位→账号/模型的映射由你在 Settings → Models 里定，不在代码里）：

```sh
# 写码会话：workspace-write 权限，能改文件、跑 shell、验证
agh run --bundle openmirror-pipeline#writer \
        --model primary=writer \   # 逻辑槽位，具体账号/模型由界面路由决定
        --permission workspace-write \
        --max-turns 200 --timeout 30m --max-budget <credits> \
        --cwd <worktree> \
        --input "B2CBASE-xxxx: <issue 摘要>。改码后跑 mise exec -- node tools/toolchain/run.mjs typecheck 与受影响测试，全部通过再收尾。commit 带工单号。" \
        --json > run.jsonl
```

- Agnes 会话自带完整工具面（读/写/shell/git/workflow），编码能力等价于 codex/claude CLI，且**全程在 harness 的可审计、可沙箱、可预算约束下**跑——这正是比裸 CLI 强的地方：每个工具调用进 ledger，权限 fail-closed，超预算自动停（exit 4）。
- unattended 语义保证不会卡在审批上；开启 `progress_check_steps` 防打转。
- 完成后 orchestrator 读 worktree 的 `git diff` / 新 commit 验证白名单边界（§7）。

### 4.3 审查环怎么跑（Agnes 只读会话，双异源模型）

审查器是**只读** Agnes headless 会话（`--permission read-only`），不能改文件，只能读 diff、跑检查、给结论。两个审查会话并行开，模型路由不同：

```sh
# 审查会话 A（只读）
agh run --bundle openmirror-pipeline#reviewer \
        --model primary=reviewer-a \   # 逻辑槽位，界面路由决定具体账号/模型
        --permission read-only \
        --cwd <worktree> \
        --input "审查分支 pipe/<ticket> 相对 master-main 的改动。读 AGENTS.md 边界与受影响包指南，按 §4.4 固定模板输出结论。"
# 审查会话 B：同模板，槽位换成 reviewer-b，独立 worktree 快照
```

- 两个审查会话独立上下文、独立模型，保证异源（对应风险清单 §11 的同源偏置对冲）。
- 审查会话只读，物理上改不了代码；结论按 §4.4 模板输出，Stage E 机器解析（附录 C）。

### 4.4 审查 prompt 模板（固定，两审查器同模板保证可比）

```
你是代码审查器。审查下面这个分支改动。
【基线】master-main  【HEAD】<sha>  【分支】pipe/<ticket>-<slug>
【工单】B2CBASE-xxxx  <issue 摘要>
【改动】<git diff 或文件清单 + 关键 hunk>
【上下文】仓库 AGENTS.md 边界 + 受影响包的 docs/develop 指南
输出固定结构（Markdown）：
### 结论：通过 / 打回
### 风险：低 / 中 / 高
### 做了什么：逐条
### 问题：无 / 逐条（附文件:行号）
### 残余风险：未验证项逐条
### 验证：跑了哪些检查（typecheck/lint/测试），结果
打回必须给出可执行修复指令。
```

合流规则：两审查会话都「通过」且无「高」风险 → 进 Gate；任一方打回 → 回 Writer（下轮写码会话把两侧打回意见合并进 prompt）；双结论冲突（一个通过一个打回）→ 视为打回（fail-closed）。

### 4.5 模型切换与降级

- 生产/实验切模型：在 Settings → Models 里换槽位指向的内置模型即可，会话 bundle 与插件代码不变。
- 某路由不可用（账号额度/服务故障）：orchestrator 该环降级——写码环换备用 writer 路由；审查环若 reviewer-b 不可用，则本轮审查强度降为单源，打回-修复上限从 3 降到 2（§8），周报标记。
- 凭据轮换：Credentials 页面直接换值，消费侧下次解析即生效，无代码变更。

### 4.6 可选外挂：调用本机已登录的外部 agent（codex / opencode）——本期不做

harness 有官方机制把外部 agent 进程作为**子代理**接入：`acp` 子代理 provider（`@agnes/base` 的 `acpChildAgentsPlugin`，见 `examples/child-agents/acp`），跑一个说 ACP 协议（newline-delimited JSON-RPC）的外部进程，可续接、可中断。本机 codex 无 ACP 子命令、opencode 未装，且 acp 子代理缺 worktree/预算/只读过滤能力。**按“尽量用 Agnes harness、不引入外部模型/CLI”的原则，本期不接外挂**；保留此节仅作日后异构写码源的可行性记录：若未来要接，产物同样须过 §7 白名单与工具链检查，且不进默认审查环（无法强制只读）。

---

## 5. GitLab 账号与权限配置（bot 双账号）

GitLab 硬规则：**MR 作者不能 approve 自己的 MR**。liujinyang 线里 liujinyang 提 MR、bingguanqi 审批，就是为此拆两个身份。我们的配置：

1. **账号 B `openmirror-pipeline-bot`（审批账号，人类或 bot）**
   - 角色：open-mirror-app 的 **Maintainer**（能 approve + merge 受保护分支）。
   - 发 `/approve`（或调 approvals API）。
2. **账号 A `openmirror-pipeline-writer`（写码/提 MR 账号）**
   - 角色：Developer（能推分支、开 MR），**不能**自己审批。
   - 写码会话（Agnes headless）所在 worktree 的 git push 全部走这个账号的 token/凭据（每个 worktree 的 remote 独立配置）；git 凭据经 harness 凭据库注入，不入 git 配置明文。
3. **分支保护（master-main）**
   - 允许推 MR 的来源：`pipe/*` 分支 + 现有 `t3/*`、`codex/*`、`claude/*`（保留团队现状）；
   - 合入条件：至少 1 个 approval（来自 bot 或人类）+ **CI 必须通过**（§6，先把扫描流水线修好再开自动合并，这是与 liujinyang 线的根本区别）；
   - Pusher 不允许直接推 master-main（去掉 developer 直推权）。
4. 凭据管理：两个 PAT 只放插件的本地加密配置（harness credentials 机制），不入库；AGENTS.md 明确禁止凭据进仓库，照做。
5. 审计：所有 bot 动作在 GitLab 自带审计日志 + harness ledger 各留一份，`git log` 里写码提交署名统一为 writer 账号（可加 trailer `Co-authored-by: openmirror-pipeline-bot` 标注流水线产物，便于事后统计——liujinyang 线的教训是署名全挂个人账号，责任链不清）。

---

## 6. CI 门禁（必须先修，再谈自动合并）

liujinyang 线里 ci-robot 126 条评论中 96 条是「代码扫描触发失败，请在 paas 或 pack 平台添加扫描流水线」——门禁是坏的但合并照旧，这是那条线最大的质量风险。我们的顺序反过来：

1. **第 0 步先诊断**：找 ci-robot 失败的具体原因（paas/pack 平台没配扫描流水线？触发词 `/ci-trigger` 没配？），把扫描流水线配通，让「合并前 CI 绿」成为硬条件。
2. 本地等价门禁（每个 MR 合入前跑，结果贴 MR 描述）：
   - `mise exec -- node tools/toolchain/run.mjs typecheck`
   - `mise exec -- node tools/toolchain/run.mjs test:guards`
   - `mise exec -- node tools/toolchain/run.mjs exec vitest run <affected> --maxWorkers=1`（按 AGENTS.md 只跑受影响测试，不全量）
3. 合入条件（写进分支保护）：CI 绿 + approval + 非 release 窗口（可选夜间暂停合入 release 分支）。
4. 门禁连续失败自动**熔断流水线**（§8），不硬推。

---

## 7. 白名单制：什么任务允许 agent 自动做

全自动档下，「自动」不等于「什么都能改」。任务准入过滤（Stage A 内置）：

- **自动可做**（agent-safe）：
  - 修 flaky 测试 / 修 CI 红（有明确失败信号，验证闭环短）；
  - 门禁债务清理（liujinyang 线 `B2CBASE-3726` 那类：快照源、裸 ref、特性目录债务——规则化、可机械验证）；
  - 文档同步、类型收敛、小范围重构（限定在单个包内，diff < 500 行）；
  - B2CBASE 工单标记为 `agent-eligible` 的需求。
- **永不自动**（强制人工）：
  - 公共 API 变更、存储格式/ledger/checkpoint 结构变更、安全边界与 fail-closed 语义（AGENTS.md 工程边界原文要求的）；
  - 依赖版本升级、许可证/第三方归属变更；
  - `tools/guards` 预算数字本身的调整（AGENTS.md：guard 预算只为已评审变更更新，不自动改）；
  - 任何需要 `mise trust` / 改全局环境的操作。
- 机制：工单/Issue 打 `agent-safe` 标签才进流水线；标签由人类打。无标签一律不领。

---

## 8. 护栏与熔断（全自动档的生存线）

| 护栏 | 规则 | 触发后行为 |
|---|---|---|
| 质量熔断 | 同一任务打回 ≥3 轮；或 24h 内打回率 > 30% | 该任务转人工；流水线停 1h 冷却 |
| 门禁熔断 | CI 连续 3 个 MR 不绿 | 暂停自动合并，保留自动提 MR，通知人工 |
| 预算熔断 | 单轮模型调用 > N 次 / 日费用 > $X（可配） | 停领新任务，当轮任务跑完即止 |
| 回滚哨兵 | 合入后 30min 内 master 主测试红 | 自动 revert 该 MR（开 revert MR 走同一审批环）并暂停流水线 |
| 主干冻结窗口 | release 日 / 重大版本前 24h（日历可配） | 只攒分支不合并 |
| 人类总责 | 每周自动生成一份「流水线周报」（合并数、打回率、revert 数、花费）发团队频道 | 全自动化下人类责任靠周报+审计双轨保留，不能因为 auto 档就没人在 loop 里 |

**关于你选的「全自动 auto 直通 master」**：方案按此设计，但上面六条熔断全保留——auto 指的是「人不逐单确认」，不是「出问题也停不下来」。这是 liujinyang 线和我们的本质区别，也建议在团队评审时作为采纳该档位的先决条件。

---

## 9. 7×24 常驻与运维

- **宿主**：一台常驻 Mac/小主机跑 Agnes daemon（harness 原生支持常驻 + checkpoint 恢复；liujinyang 线就靠 `mirror-7x24` 仓库那类常驻机制 24h 均匀提交，凌晨占 26%）。开发机白天跑、夜里切常驻机，同一套插件配置。
- **进程守护**：launchd plist（macOS）拉起 daemon，崩溃自动重启，重启后从 ledger checkpoint 恢复未完成任务（Loop 5.0.0 checkpoint 机制，不 fail 不重放未验证动作）。
- **时钟**：loop 间隔 30min；发现→合并端到端目标 ≤ 2h（liujinyang 线中位数 1h 内合并，我们含双审查会慢些）。
- **可观测**：harness 会话记录 + ledger + GitLab 审计日志三处可对账；`openmirror-pipeline status` 子命令看当前领牌任务、各 stage 状态、熔断状态。
- **升级**：插件升级遵循 harness 官方升级指南（旧 checkpoint fail closed → 开新会话），不停机双跑旧实例直到任务交接完。

---

## 10. 实施计划（五步，每步有验收）

| 步 | 内容 | 验收标准 | 预估 |
|---|---|---|---|
| 0 | **侦察现成机制**：`~/.dot-work/openmirror-loop-20261112` 是什么？`10jqka/aigc/mirror-7x24` 仓库里有什么？团队是否已有可配置的 loop 引擎 | 产出「复用 vs 自研」结论；能复用则整个方案降级为配置工作 | 0.5d |
| 1 | 修 CI 扫描流水线 + 建两个 bot 账号 + 配分支保护（§5、§6） | 手工 MR 走通「CI 绿 → bot approve → merge」全链路 | 1d |
| 2 | 插件骨架：Stage A+B+C 跑通（发现→worktree→Agnes 写码会话改码→MR 开出但**不合并**） | 一个真实 agent-safe 任务自动产出一个 MR | 2-3d |
| 3 | 接双审查（两个不同内置模型槽位的 Agnes 只读会话 + §4.4 模板），打回-修复环 ≤3 轮 | 审查结论结构化、冲突 fail-closed 行为测试通过 | 1-2d |
| 4 | 开自动合并 + 全量熔断（§8）+ 周报 | 连跑 72h，无人工介入，熔断演练各触发一次成功 | 2d |
| 5 | 界面热切 reviewer-b 到更强内置模型档；扩并发 2-3 worktree | 审查双异源完成 | 0.5d |

总计约 1.5 周出全自动 7×24 形态。第 0 步可能让总量减半（如果现成机制可复用）——这也是为什么它排第一。

---

## 11. 风险清单（按严重度）

1. **同模型族审查偏置**：写码与审查若走同一模型/同一会话会自我认可（liujinyang 线 bingguanqi 36 条审批一字不差就是自动化审查的极端化）。对策：Agnes 会话层面物理隔离——写码会话是 workspace-write 编码会话，审查会话是独立只读会话且路由到异源模型（§4.1 矩阵），结论冲突即打回；周报里统计「双审全过但 30min 内 revert」的比例，超过 5% 就说明审查层失效，暂停 auto 档。
2. **门禁债持续堆积**：agent 产出海量小 MR，人类来不及看。对策：白名单（§7）+ 周报总责（§8）+ 每周五固定 30min 人工抽查流水线产物 diff。
3. **单供应商模型池**：本期只用 Agnes 内置模型，三个槽位若选了同档模型，审查强度会打折（同源自检）。对策：界面里强制 reviewer-a/reviewer-b 选与 writer 不同的档（如 flash 写码 + pro 档双审查）；日后若需更强异源（如公司 sol/grok 档），只需在 Settings → Models 里把槽位指过去，不改代码。
4. **单点宿主**：7×24 挂在一个人电脑上，人/电脑故障 = 流水线停。liujinyang 线同样如此，但它是无监督跑了一个月才暴露问题。对策：72h 连跑前把常驻机迁移到团队小主机，dev 机只做开发验证。
5. **凭据泄露面**：两个 GitLab PAT + LLM 网关 key 全在 harness 凭据库（write-only，`secret://generic/<UUID>`，不落源码不落日志）；writer 账号 token 权限收窄到 open-mirror-app 单仓库（不勾其他组权限）。
6. **署名责任链**：全部提交挂 bot 账号，出生产问题追溯时先找 bot 记录再找人类。对策：每 MR 强制带 `Co-authored-by` trailer + 领牌任务对应的工单号，工单上有人类 owner（agent-safe 标签的人）。
7. **模型侧单点**：整条流水线依赖 Agnes 账号可用。Agnes 服务故障/额度耗尽时 orchestrator 自动降级（§4.5）：停领新任务，已领任务可继续跑完；长时间（>2h）不可用则流水线整体暂停并通知，不缓存任务盲发。

---

## 12. 与 liujinyang 线的对照（我们做对了什么）

| 维度 | liujinyang 线 | 本方案 |
|---|---|---|
| 署名 | 个人账号，责任链不清 | 专用 bot 账号 + 工单 owner，可追溯 |
| 审查 | bingguanqi 一条模板审批，同源自检 | 双异源审查 + 冲突 fail-closed |
| CI | 扫描一直坏，合并不受影响 | 先修门禁，CI 绿为硬条件 |
| 监督 | 无人总责，跑一个月才被发现 | 周报 + 熔断 + 人工周抽查 |
| 边界 | 任何改动都自动合 | 白名单制，架构/安全/依赖永不自动 |

保留的可学习之处：提交粒度细（单一小改动一 MR）方便回滚；分支多路并行 + 频繁同步主线（`t3/*` 模式）避免长期分叉；审查结论固定模板（结论/风险/做了什么/问题/残余风险）让双审查器可比、可机器解析。

---

## 附录 A：配置骨架（插件落地时的样子）

```yaml
# openmirror-pipeline.config.yaml（示意，非真实文件）
repo: 10jqka/aigc/open-mirror-app
account:
  writer:  openmirror-pipeline-writer   # Developer，提 MR
  approver: openmirror-pipeline-bot     # Maintainer，/approve + merge
model:                                    # 只声明逻辑槽位；账号/模型全在 Web 界面 Settings → Models 里选（§4.1），此处不出现任何 endpoint/key/模型 id
  slots: [writer, reviewer-a, reviewer-b]
  note: "槽位→内置模型的映射在界面里定；强制 reviewer 档与 writer 档不同"
tasks:
  sources: [issues(agent-safe), gate-debt-ledger, ci-failed]
  max_concurrent: 2
  diff_line_cap: 500
sessions:                                 # 全部为 Agnes headless 会话，无外部 CLI
  writer:   { slot: writer,     permission: workspace-write, max_turns: 200, timeout: 30m, progress_check_steps: 20 }
  reviewer: { slot: reviewer-a, permission: read-only,       max_turns: 80,  timeout: 15m }
  reviewer_b: { slot: reviewer-b, permission: read-only,     max_turns: 80,  timeout: 15m }
loop: {interval_min: 30, checkpoint: loop-5.0}
circuit_breakers:
  review_reject_per_task: 3
  reject_rate_24h: 0.30
  ci_red_streak: 3
  daily_usd_cap: 50
  agnes_down_pause_min: 120
  postmerge_watch_min: 30
freeze_calendar: [release-days, pre-release-24h]
```

## 附录 B：launchd 守护（常驻机）

```xml
<key>Label</key><string>dev.openmirror.pipeline</string>
<key>ProgramArguments</key>
<array>
  <string>agh</string><string>--daemon</string>
  <string>--agent</string><string>openmirror-pipeline</string>
  <string>--checkpoint-recover</string>
</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/><!-- 崩溃自拉；ledger checkpoint 恢复未完成任务 -->
```

（daemon 具体参数以 `docs/guide/headless.md` 与 daemon 包实际 CLI 为准，实施时以官方入口为唯一事实源，不硬拼参数。）

## 附录 C：审查结论机器解析契约

双审查会话输出 §4.4 模板；Stage E 解析规则：
- `### 结论：` 行必须为「通过」或「打回」，其他视为打回（fail closed）；
- `### 风险：高` 无论结论直接打回；
- 打回时必须有 `### 问题：` 下至少一条可执行指令，否则视为审查器输出无效 → 该审查器本轮无效，另一审查器单独判（此时降低合入置信度，周报标记）；
- 双审均有效且均通过 → Gate 放行；任一打回 → 回 Writer，下一轮写码会话把两侧问题合并去重后的修复清单写进 prompt。

## 附录 D：第 0 步侦察清单（开工第一件事）

1. `git ls-remote http://gitlab-outer.myhexin.com/10jqka/aigc/mirror-7x24` 并克隆该仓库，看是否即 loop 引擎本体；
2. 向 liujinyang/团队问：`~/.dot-work/openmirror-loop-*` 目录由什么生成、loop 配置在哪；
3. 若现成引擎存在：本方案降级为「给现有引擎配 agent-safe 白名单 + 双审查 + 熔断」，自研工作量减少约 50%；若不存在：按 §10 步骤 2-5 实施。

