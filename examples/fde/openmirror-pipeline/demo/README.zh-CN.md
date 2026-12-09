# OpenMirror 7×24 本地演示面板

[English](README.md) | 简体中文

工作台包含独立的本地演示页面和真实任务只读页面。本地演示复用流水线的安全检查规则，只产生模拟审查与结果，不调用模型、Jira、GitLab，不执行命令、不推送代码、不创建 MR。环境变量和页面请求都不能将演示执行器切换为真实模式。

已完成源码构建后，用专用数据目录启动工作台：

```sh
export AGH_HOME="$HOME/.agh-harness-dev"
node agnes.mjs serve
```

在另一个终端设置同一 AGH_HOME，并从仓库根目录执行：

```sh
node agnes.mjs plugins add ./examples/fde/openmirror-pipeline/demo
node agnes.mjs app preview @openmirror/pipeline-demo --json
node agnes.mjs app adopt @openmirror/pipeline-demo --yes
```

先审阅安装权限和应用预览，再采用。演示后端仅申请本地状态、界面和声明的 profile 服务；真实来源使用独立后端与权限，采用后增加侧栏页面，不替换标准界面角色、不选择执行智能体。安装信任与界面采用是独立步骤；采用占用当前 profile 的应用选择，请使用专用目录。

刷新浏览器，点击侧栏 **OpenMirror 7×24**。无需配置模型或打开会话，即可选择任务、开始演示、暂停和继续。如宿主要求审批，请到 **Approvals／审批** 查看原生请求，批准后使用原操作编号重试；未知结果不会作为新操作重放。

后台每 2.5 秒推进一个演示阶段，关闭页面后仍继续；暂停后冻结下一阶段，继续后从原进度恢复。一次只运行一个任务，保留最近十次记录。刷新页面保留结果；服务重启后将未完成运行恢复为暂停，需点击继续。审查拒绝、高风险或非安全任务会被拦截。文件、提交哈希、检查和审查结果都是模拟回执，不能作为真实开发证据。这版按选中任务单次演示，不会周期性处理真实任务。

移除入口：在设置的应用页恢复官方界面，再禁用 `@openmirror/pipeline-demo`；确认操作的是专用 home。禁用会清理后台计时器，历史记录保留。[英文页](README.md)列出了聚焦验证命令。

## 真实任务与用户登录

独立的[真实任务页](sources/README.zh-CN.md)由用户登录 Jira／输入 GitLab Token，只读展示实际任务、MR 和 CI 状态，没有执行按钮。演示阶段仍是模拟回执；来源凭据保存在本 profile 自己的明文元数据存储中，重启后仍然有效，直到你断开连接。
