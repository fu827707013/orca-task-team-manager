# Task & Team Manager（Orca 插件）

**Task & Team Manager for Orca** — 在 Orca 里管理任务和 Bot 团队：创建任务、把任务交给单个 Orca Bot 或一个团队、在项目工作区里启动 Leader 会话、通过 Orca 原生 Bot 请求协调成员、跟踪状态并完成人工验收。

[English README](README.md)

![任务看板](assets/screenshot-board.png)

![团队](assets/screenshot-teams.png)

> 截图展示的是中文界面。插件默认语言为**英文**；可在 **设置 → 通用 → 语言** 中切换为中文。

## 功能

### 任务
- 看板、列表、收件箱三种视图；状态分列、搜索、项目/团队/状态筛选。
- 新建/编辑任务：标题、描述、验收要求、项目、工作区、执行方式（单 Bot / 团队）、Bot 或团队、优先级、锁模式（写锁 / 不加锁）、父任务、验收要求。
- 新建任务弹窗默认勾选「保存后立即启动任务」：保存后自动创建 Leader 会话（团队）或向 Bot 发请求（单 Bot）；取消勾选则保存为待处理，稍后手动启动。编辑已有任务不显示该选项。
- 任务详情：执行信息、会话列表、父子任务、评论、协作动态时间线、结果摘要；操作：启动、提交验收、验收通过、退回并反馈、取消、删除、打开关联会话。
- 单 Bot 任务：直接向目标 Bot 发起新的原生 Bot 请求（`orca orchestration send --to bot:<name> --chat new --type handoff`）。插件会在本地工作区创建一个名为 `Task & Team Manager 发件箱` 的终端作为发送身份（`--from` 需要终端 handle），并从它的邮箱读取 Bot 的原生回复；没有活跃的单 Bot 任务时自动关闭。Bot 也可直接调用 helper 提交验收。
- 团队任务：在任务选定的**本地项目工作区**里通过 `orca agent launch --surface chat`（或回退 terminal）启动 Leader 会话。Leader 读取任务说明文件后，自行使用 Orca 原生 bot 请求协调团队成员（`orca orchestration send --to bot:<name> ...`），回答会回到 Leader 会话；Leader 通过 helper 写回子任务/阻塞/验收。
- 验收：只有用户（或 helper 的显式 `task submit`）才会让任务进入「待验收」；会话结束只记录动态和提示，不会自动待验收。

### 团队
- 创建/编辑/删除团队：团队名称、Leader 使用的 Agent（`orca agent installed`）、模型/推理强度（`orca agent models`）、Leader 会话形态（chat 优先 / terminal）、默认项目、成员。团队不再要求填写描述和协作指令：保存时只记录 Leader 与成员关系；启动团队任务时自动使用内置 Leader 协作流程（分析任务、按需拆解、原生 bot 请求协调成员、汇总并提交验收）。旧数据中的 `description`/`instructions` 仍保留兼容，但界面不再要求编辑。
- 成员选择：从 `orca bot list` 拉取 Orca 里已有的全部 Bot，用**复选列表批量勾选**（支持搜索名称/agent/specialty、全选当前筛选结果、清空选择）；每项显示 Bot 名、agent、是否暂停与 `specialty`（来自 Bot 的 SOUL 简介）。不再需要给成员逐个填写角色备注/擅长领域。
- 成员 Bot 的 SOUL、记忆、模型、技能、工具仍由 Orca 自身保存并生效：Leader 通过原生 bot 请求找到成员时，成员按自己的 Bot 配置工作；插件只保存 `botId`/`botName`（旧的 `roleNote` 数据保留兼容），启动任务时 worker 会从 `orca bot list` 取最新 `specialty` 写入 Leader 任务说明，帮助 Leader 分工。
- 启动任务时会校验成员 Bot 是否存在且未暂停。

### 设置与语言
- 新增第三个 **设置** 标签页（任务 / 团队 / 设置），用于插件通用偏好设置；目前只读展示当前界面语言。
- 插件**不再单独保存语言配置**，而是跟随 Orca 的界面语言（`window.orca.locale`）。内置 English（默认）与 简体中文语言包：Orca 使用中文时，侧栏面板、全宽看板、Toast、通知、状态栏文字、Helper 消息以及 worker 生成的 Leader/Bot 任务说明会自动切换为中文；其他 Orca 界面语言在未提供语言包时回退英文。
- 面板/看板会把 Orca 的 locale 通过 `ui.update` 同步给 worker，保证 worker 生成的消息与任务说明使用同一种语言；不会把语言保存为插件偏好设置。
- 语言包位置：`src/ui/locales/en.js`、`src/ui/locales/zh-CN.js`，以及 `src/shared/locales/en.ts`、`src/shared/locales/zh-CN.ts`。
- Orca manifest 层级的文案（插件名称、面板/编辑器/命令标题、Orca 设置中的设置项名称）保持英文，因为 Orca 在插件 UI 启动之前就会读取 manifest。

### 界面
- 全宽主视图：顶部 brand 行（`Orca / Task & Team Manager` + `＋ 新建任务`）、`任务` / `团队` / `设置` 导航、任务页头（标题/副标题/搜索/项目筛选）、三张统计卡（全部任务/执行中/待验收）、`看板 / 列表 / 收件箱` 标签与状态/团队筛选、V2 风格看板列与任务卡（状态/优先级标签、项目、执行者）、列表行视图。
- 团队页：响应式团队卡片网格（每行两张、卡片最小宽度 250px，窄于 540px 时单列），每张卡片右上角有「编辑」按钮；下方为选中团队详情面板（Leader Agent、成员 Bot、默认项目、内置协作流程说明）。
- 一个右侧边栏面板 `Task & Team Manager`：任务 / 团队 / 设置切换、筛选、列表/看板、任务详情抽屉、新建/编辑弹窗。
- 全宽主区域标签页：通过 `contributes.customEditors` 打开 `.taskmgr.json`（默认用本编辑器），点击面板「打开看板」或命令 `Task & Team Manager: Open board` 时创建：
  - `.orca-task-team/Board.taskmgr.json`（空载体 marker，内容为 `{"board":true}`）
  - `.orca-task-team/.gitignore`（自动生成；已存在则不覆盖）
  - 视图状态/选中项存在插件存储里，不写入 marker 文件。
- 仅支持本地工作区打开全宽看板；远端 / SSH / WSL 工作区会提示使用侧栏面板。
- 主题使用 Orca 的 `--orca-*` CSS 变量与 `light`/`dark` 类；时间显示跟随系统区域设置。

### 状态栏与命令
- 状态栏项 `Tasks`（中文界面为 `任务`）：有待验收/阻塞/失败时显示数量（如 `Tasks 2!` / `任务 2!`），点击打开看板。
- 命令 `Task & Team Manager: Open board`。

### Orca 设置（Settings → Plugins → Task & Team Manager）
- `Notify when a task is ready for review`（默认开）：任务提交验收时发桌面通知。
- `Node path for the task helper`（默认空）：自动探测 PATH 里的 `node`；可填绝对路径覆盖。

## 安装

- **发布后**：在 Orca 的 **Settings → Plugins** 搜索 **Task & Team Manager**（社区目录）安装；或使用 [Open in Orca](https://orca.dev/plugins/fu827707013.task-team-manager?catalog=community)。
- **本地开发**：`orca plugin dev load . --json`（首次按命令输出的 `--approve <fingerprint>` 批准），之后可用 `orca plugin dev watch .` 迭代。

- 插件 id：`task-team-manager`（本地/开发加载后 key 为 `local.task-team-manager`）。
- 类型：`trusted-worker`（worker + 右侧边栏 HTML 面板 + 全宽自定义编辑器）。
- 最低 Orca：`1.4.327`。
- 数据只存在本机 Orca 插件存储（`storage:own`），不上传任何服务器。

## 语言包

默认/回退语言：**英文**。插件跟随 Orca 的界面 locale（`en` → 英文，`zh` / `zh-*` → 简体中文）；其他语言回退英文。语言文件：

- UI 文案：`src/ui/locales/en.js`、`src/ui/locales/zh-CN.js`（纯 ES module，无构建步骤）。
- Worker 消息、任务说明和通知：`src/shared/locales/en.ts`、`src/shared/locales/zh-CN.ts`。

翻译键沿用中文源文案；模板使用编号占位符，如 `{0}`、`{1}`（例如 `收件箱 · {0}`）。新增语言：

1. 复制 `src/ui/locales/en.js` 并翻译值（保留键）。
2. 复制 `src/shared/locales/en.ts` 并翻译值。
3. 在 `src/ui/i18n.js` 与 `src/shared/i18n.ts` 的 `PACKS` 中加入新语言。
4. 扩展 `normalizeLanguage`（UI）与 `normalizeLocale`（worker），把 Orca 的 locale 标签映射到新语言包。目前 `zh` / `zh-*` 映射为 `zh-CN`，其他语言回退英文。
5. 运行 `orca plugin validate .`、`orca plugin check .`、`orca plugin test .`。

## 数据存储

全部业务数据通过 Orca 官方插件存储 `storage:own` 保存（JSON 分片；单值 ≤256 KiB、总量 ≤5 MiB、≤1024 键；只由 worker 写入）。分片方式与社区插件 Todo Kanso 相同：集合按项分片，写新代后再删旧代。

- 集合：`tasks`、`teams`、`sessions`、`comments`、`activities`、`events`（事件去重）、`locks`、`uiState`、`meta`；`mailbox` 保存单 Bot 任务的发件箱终端 handle。
- 限制上限：动态最多 1200 条、评论 1500 条、事件去重 600 条；不保存完整会话内容，只保存结果摘要与事件。
- 卸载插件时 Orca 会删除该插件的 `plugins-data/<key>` 数据。

运行期辅助文件（不在插件数据里）：
- `~/.orca-task-team/runtime.json`：helper IPC 的本机回环端口与 token（权限 0600，worker 启动时写入，停止时清理）。
- `~/.orca-task-team/briefs/<taskId>.md`：单 Bot 任务的请求正文。
- `~/.orca-task-team/results/<taskId>.md`：备用结果文件（Leader/Bot 在 helper 不可用时写入）。

## Helper 命令（Leader / Bot 写回）

Leader 或 Bot 在 shell 中调用 `bin/task-team.cjs`（单文件 Node 脚本，仅用内置模块，无 npm 依赖；Node 14+ 即可，建议 18+）。它是薄客户端：读取 `~/.orca-task-team/runtime.json` 后通过 `127.0.0.1` 回环 TCP 调 worker，并用任务 token 鉴权（token 与绝对调用路径写在任务说明里，不暴露给 UI）。

```text
node bin/task-team.cjs status --task <id> --token <token>
node bin/task-team.cjs subtask add --task <id> --token <token> --title "<标题>" [--description "<说明>" | --description-file <文件>] [--bot "<Bot 名称>"] [--priority high|medium|low]
node bin/task-team.cjs task update --task <id> --token <token> --status in_progress|blocked|done|pending_review [--reason "<原因>"]
node bin/task-team.cjs task submit --task <id> --token <token> [--result "<结果>" | --result-file <文件>]
node bin/task-team.cjs comment add --task <id> --token <token> --text "<内容>" | --text-file <文件>
```

说明：
- `done` 只能用于子任务；主任务请用 `task submit` 提交验收。
- 父任务的 token 也可以操作其子任务。
- 结果为空时 worker 会回退读取 `~/.orca-task-team/results/<taskId>.md`、Bot 邮箱回复（单 Bot 任务）或会话最新 assistant 消息（过滤 `NO_REPLY`）。
- **插件本体不需要系统 Node**：worker 运行在 Orca 自带运行时（Bun AOT 或 Electron Node）；只有 helper 脚本需要系统 `node`。找不到 `node` 时 helper 不可用，但核心 CRUD/启动/手动提交验收仍可用；任务说明里会要求把结果写入备用结果文件。
- 任务说明里已明确要求 Leader 不要使用无限等待工具；等待 Bot 回答可以让本轮结束（回答作为新邮件唤醒下一轮），或在 shell 里用 `orca orchestration check --wait --timeout-ms 120000` 等待。

## 权限（安装/加载时审批）

`trusted-worker`，capabilities：
- `workspace:read`：读取项目/工作区/Agent 状态
- `workspace:write`：`editor.open`、`workspace.open`、`terminal.focus`
- `agent:read`：接收 `agent.status.changed` 事件
- `storage:own`：插件自己的存储
- `settings:own`：插件设置
- `notifications:show`：待验收等桌面通知

不使用 hooks、不声明 `mcpServers`。启动会话、Bot 列表/请求、邮箱读取、发件箱终端等通过官方 `orca` CLI 完成（worker 的 PATH 已包含 Orca CLI）。

## 已知限制

- 团队任务与全宽看板只支持本机（local）工作区；SSH / WSL / 配对远端工作区不支持（会给出明确错误）。
- 单 Bot 任务会在目标工作区创建一个可见终端标签 `Task & Team Manager 发件箱` 作为发送身份；无活跃单 Bot 任务时自动关闭；如果用户手动关闭，下次启动会重新创建。
- Orca CLI 暂不支持聚焦已有的 workspace chat 会话；`打开会话` 对 chat 类 Leader 会话会提示会话 ID，请在 Orca 的会话列表/历史中打开。Bot chat 与终端型会话可以打开/切换。
- 取消任务不会自动停止已在运行的 Orca 会话（只释放插件锁并阻止后续插件事件），需要时请在 Orca 中手动停止会话。
- 不管理 Bot Group 房间；原生群内 @mention 交接不经过本插件。
- 存储总量 5 MiB / 1024 键；超出时 manifest 操作会报错并提示清理/缩减。
- 任务删除：进行中/待验收的任务不能删除（先取消/验收）；有子任务的任务需先处理子任务。
- 单 Bot 任务依赖 Orca 原生 Bot 回复/helper；若目标 Bot 没有工具能力，可能只能等待用户手动提交验收。

## 开发与验证

```powershell
# 类型（由 Orca 生成；不要手改 .orca/）
orca plugin types <dir>

# 本地加载（首次需要 --approve 指纹；见命令输出）
orca plugin dev load <dir> --json

# 测试 / 校验 / 静态检查
orca plugin test <dir> --json
orca plugin validate <dir> --json
orca plugin check <dir> --json

# 截图（开发时）
orca plugin shot local.task-team-manager --panel manager --theme light --width 380 --out .orca/shots/panel.png
orca plugin shot local.task-team-manager --editor <workspace>/.orca-task-team/Board.taskmgr.json --width 1280 --height 820 --out .orca/shots/board.png
```

当前验证记录（本机）：`orca plugin test` 9/9 通过；`validate`/`check` 通过。实际走通：
- 团队任务：Leader chat 会话 → 原生询问 test Bot → helper 标记进行中/提交验收 → 验收退回（反馈发回 Leader 并重新提交）→ 验收通过。
- 单 Bot 任务：发件箱终端 `--from` → 新 Bot 对话 → Bot 调 helper 提交验收（结果 `pong`）。
- 全宽看板 marker 与 `.gitignore` 生成、`editor.open` 打开、面板/Teams/看板截图渲染。
- 跟随 Orca locale：`en` 使用英文、`zh` / `zh-*` 使用中文；worker 的 locale 同步有单元测试覆盖。
- helper CLI 的 `status`/`subtask add`/`comment add`/`task submit` 与 token 校验（单元测试 + 实测）。

## 源码结构

```text
orca-plugin.json          manifest（contributions + capabilities）
src/worker.ts             worker 入口：请求处理、任务/团队逻辑、执行、事件、helper server
src/cli.ts                官方 `orca` CLI 封装（execFile + --json，不经过 shell）
src/helper.ts             本地回环 TCP helper 服务 + node 探测 + runtime 文件
src/store.ts              官方 storage:own 分片存储（writeArray/readArray/cleanJson）
src/protocol.ts           panel/editor ↔ worker 的请求/事件类型声明
src/shared/types.ts       任务/团队/会话/评论/动态等数据模型
src/shared/i18n.ts        worker 侧翻译
src/shared/locales/       worker 侧 en / zh-CN 语言包
src/ui/panel.html|js      右侧边栏面板入口
src/ui/board.html|js      全宽自定义编辑器入口
src/ui/app.js|css         共享 UI 与样式
src/ui/i18n.js            UI 翻译与 Orca locale 映射
src/ui/locales/           UI 侧 en / zh-CN 语言包
bin/task-team.cjs         Node helper 客户端（仅内置模块）
src/store.test.ts|worker.test.ts  单元测试（orca/testing）
```

## License

MIT — 见 [LICENSE](LICENSE)。
