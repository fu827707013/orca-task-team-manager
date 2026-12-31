// Task & Team Manager worker. Runs on Orca's bundled runtime (Electron Node or Bun AOT).
// Responsibilities:
//  - tasks/teams data in the plugin's own storage (chunked collections, single writer)
//  - execution: a chat Leader session in a project workspace for Team tasks, or a new Bot chat for
//    single-Bot tasks, using only Orca's public CLI (`orca agent ...`, `orca bot ...`,
//    `orca orchestration ...`)
//  - tracking: `agent.status.changed` matched by paneKey (sessionId on that event is the provider's
//    native session id, not the chat's Orca session id)
//  - view marker files + `editor.open` for the full-width custom editor
//  - a loopback helper server for the bundled Node helper script (`bin/task-team.cjs`)
import type { OrcaWorkerApi } from 'orca/worker'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import * as cli from './cli'
import {
  RUNTIME_DIR,
  RUNTIME_FILE,
  findNode,
  helperScriptPath,
  startHelperServer,
  type HelperRequest,
  type HelperResponse,
  type HelperServer
} from './helper'
import { Store, clampText, cleanJson, errorMessage, newId, MAX_ACTIVITIES, MAX_COMMENTS, MAX_EVENTS } from './store'
import { getWorkerLanguage, setWorkerLanguage, trw } from './shared/i18n'
import type {
  AgentInfo,
  BotInfo,
  HelperStatus,
  InboxCounts,
  ModelInfo,
  Priority,
  ProjectRow,
  PublicTask,
  SavedInput,
  Snapshot,
  Task,
  TaskActivity,
  TaskComment,
  TaskSession,
  Team,
  TeamInput,
  TeamMember,
  UiState,
  WorkspaceRow
} from './shared/types'

const VIEW_DIR = '.orca-task-team'
const BOARD_FILE = 'Board.taskmgr.json'
const BOARD_REL = `${VIEW_DIR}/${BOARD_FILE}`
const IGNORE_REL = `${VIEW_DIR}/.gitignore`
const BRIEFS_DIR_REL = `${VIEW_DIR}/briefs`
const BOARD_CONTENT = '{"board":true}\n'
const IGNORE_CONTENT =
  '# Task & Team Manager runtime files (view marker and task briefs); keep out of git.\n' +
  `${BOARD_FILE}\n` +
  'briefs/\n' +
  '.gitignore\n'

const MAX_TITLE = 200
const MAX_DESCRIPTION = 20_000
const MAX_ACCEPTANCE = 10_000
const MAX_INSTRUCTIONS = 20_000
const MAX_ROLE_NOTE = 300
const MAX_COMMENT = 5_000
const MAX_RESULT = 60_000
const MAX_FEEDBACK = 10_000
const LOCK_LEASE_MS = 6 * 60 * 60 * 1000

function fail(message: string, code = 'invalid_params'): Error {
  const error = new Error(message)
  ;(error as Error & { code?: string }).code = code
  return error
}

const STATUS_LABEL: Record<string, string> = {
  get pending() { return trw('待处理') },
  get in_progress() { return trw('进行中') },
  get blocked() { return trw('阻塞中') },
  get pending_review() { return trw('待验收') },
  get done() { return trw('已完成') },
  get cancelled() { return trw('已取消') },
  get failed() { return trw('失败') }
}

let active: {
  orca: OrcaWorkerApi
  store: Store
  helperServer: HelperServer | null
  helperInfo: HelperStatus
} | null = null
let startingTasks = new Set<string>()

function requireActive() {
  if (!active) throw new Error('Task & Team Manager is not active')
  return active
}

/** Serialize all mutations: the storage store is read-modify-write without CAS. */
let serialTail: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T> | T): Promise<T> {
  const run = serialTail.then(fn, fn)
  serialTail = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function sanitize(task: Task): PublicTask {
  const { helperToken: _token, ...rest } = task
  return cleanJson(rest) as PublicTask
}

function inboxCounts(): InboxCounts {
  const { store } = requireActive()
  const count = (status: Task['status']) => store.data.tasks.filter((t) => t.status === status).length
  return {
    pending: count('pending'),
    active: count('in_progress'),
    blocked: count('blocked'),
    pendingReview: count('pending_review'),
    failed: count('failed')
  }
}

function sortedTasks(): PublicTask[] {
  const { store } = requireActive()
  return [...store.data.tasks].sort((a, b) => b.updatedAt - a.updatedAt).map(sanitize)
}

function pushActivity(
  taskId: string,
  kind: string,
  summary: string,
  actor = 'plugin',
  detail?: Record<string, unknown>
): TaskActivity {
  const { store } = requireActive()
  const activity: TaskActivity = {
    id: newId('act'),
    taskId,
    kind,
    summary: clampText(summary, 500),
    ...(detail ? { detail } : {}),
    actor,
    createdAt: Date.now()
  }
  store.data.activities.push(activity)
  if (store.data.activities.length > MAX_ACTIVITIES) {
    store.data.activities.splice(0, store.data.activities.length - MAX_ACTIVITIES)
  }
  return activity
}

function pushComment(
  taskId: string,
  senderType: TaskComment['senderType'],
  content: string,
  senderId?: string
): TaskComment {
  const { store } = requireActive()
  const comment: TaskComment = {
    id: newId('cmt'),
    taskId,
    senderType,
    ...(senderId ? { senderId } : {}),
    content: clampText(content, MAX_COMMENT),
    createdAt: Date.now()
  }
  store.data.comments.push(comment)
  if (store.data.comments.length > MAX_COMMENTS) {
    store.data.comments.splice(0, store.data.comments.length - MAX_COMMENTS)
  }
  return comment
}

function pruneLocks(): boolean {
  const { store } = requireActive()
  const now = Date.now()
  const before = store.data.locks.length
  store.data.locks = store.data.locks.filter((lock) => lock.leaseExpiresAt > now)
  return store.data.locks.length !== before
}

function acquireLock(task: Task, workspaceKey: string, workspacePath?: string): void {
  const { store } = requireActive()
  pruneLocks()
  const existing = store.data.locks.find(
    (lock) => lock.workspaceKey === workspaceKey && lock.taskId !== task.id
  )
  if (existing) {
    const other = store.data.tasks.find((t) => t.id === existing.taskId)
    throw fail(
      trw`工作区正在被任务「${other?.title ?? existing.taskId}」占用（写锁）。请等待该任务完成/取消，或改为只读（不加锁）。`,
      'conflict'
    )
  }
  const now = Date.now()
  const found = store.data.locks.find((lock) => lock.workspaceKey === workspaceKey)
  if (found) {
    found.taskId = task.id
    found.acquiredAt = now
    found.leaseExpiresAt = now + LOCK_LEASE_MS
    if (workspacePath) found.workspacePath = workspacePath
  } else {
    store.data.locks.push({
      workspaceKey,
      ...(workspacePath ? { workspacePath } : {}),
      taskId: task.id,
      acquiredAt: now,
      leaseExpiresAt: now + LOCK_LEASE_MS
    })
  }
}

function releaseLock(taskId: string): boolean {
  const { store } = requireActive()
  const before = store.data.locks.length
  store.data.locks = store.data.locks.filter((lock) => lock.taskId !== taskId)
  return store.data.locks.length !== before
}

async function updateStatusBar(): Promise<void> {
  const { orca } = requireActive()
  try {
    const counts = inboxCounts()
    const open = counts.pending + counts.active + counts.blocked + counts.pendingReview + counts.failed
    const attention = counts.pendingReview + counts.blocked + counts.failed
    const text = attention > 0 ? trw`任务 ${attention}!` : trw`任务 ${open}`
    const tooltip =
      trw`任务与团队 · 待验收 ${counts.pendingReview} · 阻塞 ${counts.blocked} · ` +
      trw`进行中 ${counts.active} · 待处理 ${counts.pending} · 失败 ${counts.failed}`
    await orca.host.call('statusBar.update', {
      id: 'summary',
      text: text.slice(0, 64),
      tone: attention > 0 ? 'warning' : counts.active > 0 ? 'accent' : 'neutral',
      tooltip: tooltip.slice(0, 256)
    })
  } catch {
    // statusBar.update is best effort
  }
}

function postChange(reason: string): void {
  const { orca } = requireActive()
  try {
    orca.panels.post('app.changed', { at: Date.now(), reason })
  } catch {
    // no open panel/editor
  }
}

async function notify(title: string, body?: string): Promise<void> {
  const { orca } = requireActive()
  try {
    const notifyEnabled = await orca.settings.get('notifyOnReview')
    if (notifyEnabled === false) return
    await orca.host.call('notifications.show', {
      title: clampText(title, 120),
      ...(body ? { body: clampText(body, 500) } : {})
    })
  } catch {
    // notification failure is not fatal
  }
}

let currentHelper: HelperStatus = {
  available: false,
  nodePath: null,
  scriptPath: '',
  runtimeFile: RUNTIME_FILE,
  issue: trw('Helper 尚未初始化')
}

async function resolveHelper(orca: OrcaWorkerApi): Promise<HelperStatus> {
  let configured = ''
  try {
    const value = await orca.settings.get('nodePath')
    if (typeof value === 'string') configured = value.trim()
  } catch {
    // settings unavailable is fine
  }
  const nodePath = findNode(configured)
  const scriptPath = helperScriptPath()
  const scriptExists = existsSync(scriptPath)
  if (!nodePath) {
    return {
      available: false,
      nodePath: null,
      scriptPath,
      runtimeFile: RUNTIME_FILE,
      issue: trw('未找到 Node（用于 helper 写回子任务/提交验收）。可在插件设置中填写 nodePath；核心功能不受影响。')
    }
  }
  if (!scriptExists) {
    return {
      available: false,
      nodePath,
      scriptPath,
      runtimeFile: RUNTIME_FILE,
      issue: trw`helper 脚本不存在：${scriptPath}`
    }
  }
  return { available: true, nodePath, scriptPath, runtimeFile: RUNTIME_FILE }
}

/** Writes `path` only if it doesn't exist yet (never overwrites user content). */
async function ensureFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(path, text, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/** Ensures the workspace's hidden view directory, .gitignore and empty board marker exist. */
async function ensureViewFiles(root: string): Promise<void> {
  await ensureFile(join(root, IGNORE_REL), IGNORE_CONTENT)
  await ensureFile(join(root, BOARD_REL), BOARD_CONTENT)
}

async function writeBrief(root: string, taskId: string, content: string): Promise<string> {
  const dir = join(root, BRIEFS_DIR_REL)
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${taskId}.md`)
  await writeFile(file, content, 'utf8')
  return file
}

async function writeRuntimeBrief(taskId: string, content: string): Promise<string> {
  const dir = join(RUNTIME_DIR, 'briefs')
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${taskId}.md`)
  await writeFile(file, content, 'utf8')
  return file
}

/** Reuses (or creates) the plugin-owned terminal whose handle is the mailbox for single-Bot requests. */
async function ensureMailboxTerminal(orca: OrcaWorkerApi, task: Task): Promise<string> {
  const stored = (await orca.storage.get('mailbox').catch(() => null)) as { handle?: unknown } | null
  let handle = typeof stored?.handle === 'string' && stored.handle.length > 0 ? stored.handle : null
  if (handle) {
    try {
      await cli.orchestrationCheck(handle)
      return handle
    } catch {
      // Stale handle (terminal closed or plugin reloaded): create a new one below.
      handle = null
    }
  }
  let workspace: WorkspaceRow | null = null
  if (task.workspaceId) {
    const ws = await findWorkspace(task.workspaceId).catch(() => null)
    if (ws) workspace = ws
  }
  if (!workspace && task.workspacePath) {
    const { workspaces } = await listLocalWorkspaces()
    workspace = workspaces.find((w) => w.path === task.workspacePath) ?? null
  }
  if (!workspace) {
    const focused = await getFocusedWorkspaceId(orca)
    if (focused) {
      const ws = await findWorkspace(focused).catch(() => null)
      if (ws) workspace = ws
    }
  }
  if (!workspace) {
    const { workspaces } = await listLocalWorkspaces()
    if (workspaces[0]) workspace = workspaces[0]
  }
  if (!workspace) {
    throw fail(trw('单 Bot 任务需要一个本地工作区来承载插件发件箱终端：请为任务选择工作区，或在 Orca 中打开一个本地工作区'))
  }
  const selector = workspace.id.startsWith('identity:') ? workspace.id : `path:${workspace.path}`
  const createdHandle = await cli.terminalCreate(selector, trw('Task & Team Manager 发件箱'))
  await orca.storage.set('mailbox', { handle: createdHandle })
  return createdHandle
}

/** Closes the plugin's mailbox terminal once no active single-Bot task needs it. */
async function releaseMailboxIfIdle(orca: OrcaWorkerApi): Promise<void> {
  try {
    const { store } = requireActive()
    const active = store.data.tasks.some(
      (task) =>
        !['done', 'cancelled', 'failed'].includes(task.status) &&
        store.data.sessions.some((s) => s.taskId === task.id && s.kind === 'bot_chat')
    )
    if (active) return
    const stored = (await orca.storage.get('mailbox').catch(() => null)) as { handle?: unknown } | null
    const handle = typeof stored?.handle === 'string' ? stored.handle : ''
    if (!handle) return
    await cli.terminalClose(handle).catch(() => undefined)
    await orca.storage.delete('mailbox').catch(() => undefined)
  } catch {
    // mailbox cleanup is best effort
  }
}

function requestMessageIdOf(sendResult: cli.SendResult): string | undefined {
  if (typeof sendResult.messageId === 'string') return sendResult.messageId
  const nested = (sendResult as { message?: { id?: unknown } }).message
  return nested && typeof nested.id === 'string' ? nested.id : undefined
}

function resultFilePath(taskId: string): string {
  return join(RUNTIME_DIR, 'results', `${taskId}.md`)
}

async function readResultFile(taskId: string): Promise<string | undefined> {
  try {
    const text = (await readFile(resultFilePath(taskId), 'utf8')).trim()
    return text ? clampText(text, MAX_RESULT) : undefined
  } catch {
    return undefined
  }
}

async function clearResultFile(taskId: string): Promise<void> {
  try {
    await rm(resultFilePath(taskId), { force: true })
  } catch {
    // ignore
  }
}

async function ensureResultDir(): Promise<void> {
  await mkdir(join(RUNTIME_DIR, 'results'), { recursive: true })
}

function helperUsage(task: Task, helper: HelperStatus): string {
  const resultFile = resultFilePath(task.id)
  if (!helper.available || !helper.nodePath) {
    return [
      trw('### 写回插件（helper 不可用）'),
      '',
      trw`当前未检测到可用的 Node helper。请把最终结果摘要写入文件：\`${resultFile}\`（UTF-8），并在回复中给出简要说明，由用户在插件界面中手动提交验收/建子任务。`,
      ''
    ].join('\n')
  }
  const node = helper.nodePath.includes(' ') ? `"${helper.nodePath}"` : helper.nodePath
  const script = helper.scriptPath.includes(' ') ? `"${helper.scriptPath}"` : helper.scriptPath
  const base = `${node} ${script}`
  const id = task.id
  const token = task.helperToken
  return [
    trw('### 写回插件（helper 命令）'),
    '',
    trw('在 shell 中运行以下命令（`--task` 和 `--token` 必须原样使用）：'),
    '',
    trw`- 查看任务状态：\`${base} status --task ${id} --token ${token}\``,
    trw`- 新增子任务：\`${base} subtask add --task ${id} --token ${token} --title "<标题>" [--description "<说明>"] [--description-file <文件>] [--bot "<Bot 名称>"] [--priority high|medium|low]\``,
    trw`- 更新状态：\`${base} task update --task ${id} --token ${token} --status blocked|in_progress|done --reason "<原因>"\``,
    trw`  （\`done\` 只能用于子任务；主任务请用下面的 \`task submit\` 提交验收）`,
    trw`- 提交验收：\`${base} task submit --task ${id} --token ${token} --result "<结果摘要>"\` 或 \`--result-file <文件路径>\``,
    trw`- 添加评论：\`${base} comment add --task ${id} --token ${token} --text "<内容>"\` 或 \`--text-file <文件路径>\``,
    '',
    trw`备用：如果 helper 调用失败或不可用，把最终结果摘要写入文件 \`${resultFile}\`（UTF-8）；插件在提交验收时会读取它。`,
    trw('说明：参数包含空格或引号时用双引号包裹；长文本先写入文件，再用 `--result-file` / `--description-file` / `--text-file` 传入。'),
    trw('`task submit` 会把任务置为待验收，由用户确认通过或退回；不要把主任务自己标记为 done。'),
    ''
  ].join('\n')
}

function teamBrief(
  task: Task,
  team: Team,
  members: { botName: string; roleNote?: string; specialty?: string; agent?: string | null }[],
  helper: HelperStatus
): string {
  const memberLines =
    members.length === 0
      ? [trw('- （团队未配置成员 Bot；你可以在本会话中自行完成，或告知用户添加成员。）')]
      : members.map((m) => {
          const extra = [m.roleNote, m.specialty].filter((s) => s && s.trim().length > 0).join(' · ')
          return `- ${m.botName}${extra ? trw`：${extra}` : ''}`
        })
  const instructions =
    team.instructions && team.instructions.trim().length > 0
      ? team.instructions.trim()
      : [
          trw('你是团队 Leader，负责分析任务、决定是否拆分、把子任务交给合适的成员 Bot，并汇总结果。'),
          trw('简单任务可以自己完成；需要成员参与时，用 Orca 原生 bot 请求把要求发给他们并等待回答。'),
          trw('成员的回答会回到本会话；把关键进展/阻塞通过 helper 写回插件，完成后提交验收。')
        ].join('\n')
  return [
    trw`# 任务说明：${task.title}`,
    '',
    trw('## 任务'),
    trw`- 任务 ID：${task.id}`,
    trw`- 优先级：${PY_LABEL[task.priority] ?? task.priority}`,
    trw`- 项目：${task.projectName ?? trw('（未指定）')}`,
    trw`- 工作区：${task.workspaceName ?? trw('（未指定）')}${task.workspacePath ? trw`（${task.workspacePath}）` : ''}`,
    '',
    trw('### 任务描述'),
    task.description || trw('（无描述）'),
    '',
    trw('### 验收要求'),
    task.acceptanceCriteria && task.acceptanceCriteria.trim().length > 0
      ? task.acceptanceCriteria
      : trw('（未填写验收要求，请给出清晰的结果摘要）'),
    '',
    trw('## 团队指令'),
    instructions,
    '',
    trw('## 团队成员（Orca Bot；角色/专长来自各自 Bot 的 SOUL 与配置，成员按自身设定响应请求）'),
    ...memberLines,
    '',
    trw('## 协作方式（Orca 原生 Bot 请求）'),
    '',
    trw('使用 Orca 原生能力询问或指派成员，回答会自动回到本会话（原生显示为“已询问 …”卡片和 Bot 的 `Re:` 回复）：'),
    '',
    trw('- 派活/交接：`orca orchestration send --to bot:<成员名称> --type handoff --chat new --subject "<主题>" --body "<要求与上下文>"`'),
    trw('- 提问/评审：`orca orchestration send --to bot:<成员名称> --type question --chat new --subject "<主题>" --body "<问题>"`'),
    trw('- `--chat new` 会给该 Bot 新建一个独立会话（标题以主题和发送方命名）；省略它则发送到该 Bot 的 Home Chat；`--body-file <文件>` 可发送较长的内容。'),
    trw('- 目标 Bot 暂停、不存在或类型不合法时会被 Orca 拒绝并在会话中提示；换其他成员或在回复中说明。'),
    trw('- 发送请求后如何等回答：可以让本轮结束，Bot 的回答会作为邮件/新消息回到本会话并唤醒下一轮；也可以在同一轮里用 shell 运行 `orca orchestration check --wait --timeout-ms 120000` 收取回答。**不要**调用 `wait_agent` 之类可能无限空等的工具，也不要没有超时的死等；等待超过约 2 分钟没有回答时，用 helper 标记 blocked 并在回复里说明。'),
    trw('- 不要在成员会话中直接改动本插件的数据文件；协作细节通过原生请求完成，任务进度通过下面的 helper 写回。'),
    '',
    trw('## 工作目录与限制'),
    '',
    trw`- 项目工作区路径：${task.workspacePath ?? trw('（未指定）')}`,
    trw('- 只修改任务需要的文件；同一目录的写入任务由插件串行调度。不要启动/停止用户的其他会话。'),
    trw('- 如果任务需要用户补充信息或授权，使用 helper 标记 blocked 并在回复中说明原因。'),
    '',
    helperUsage(task, helper)
  ].join('\n')
}

function singleBotBrief(
  task: Task,
  bot: BotInfo,
  helper: HelperStatus
): string {
  return [
    trw`# 任务：${task.title}`,
    '',
    trw('## 基本信息'),
    trw`- 任务 ID：${task.id}`,
    trw`- 执行方式：单 Bot（${bot.name}）`,
    trw`- 优先级：${PY_LABEL[task.priority] ?? task.priority}`,
    trw`- 项目：${task.projectName ?? trw('（未指定）')}`,
    trw`- 工作区：${task.workspaceName ?? trw('（未指定）')}${task.workspacePath ? trw`（${task.workspacePath}）` : ''}`,
    '',
    trw('## 任务描述'),
    task.description || trw('（无描述）'),
    '',
    trw('## 验收要求'),
    task.acceptanceCriteria && task.acceptanceCriteria.trim().length > 0
      ? task.acceptanceCriteria
      : trw('（未填写验收要求，请给出清晰的结果摘要）'),
    '',
    trw('## 要求'),
    trw('- 请独立完成该任务；完成过程中按需使用项目工作区/工具。不要改动本插件的数据文件。'),
    trw('- 完成后优先通过 helper 的 `task submit` 提交结果；若 helper 不可用，请按 Orca 原生 bot 请求的提示用 `orca orchestration reply` 回复结果（插件会从发件箱读取该回复作为结果），并在聊天中简要说明。'),
    '',
    helperUsage(task, helper)
  ].join('\n')
}

const PY_LABEL: Record<Priority, string> = { high: trw('高'), medium: trw('中'), low: trw('低') }

/** Short prompt passed to `orca agent launch --prompt`; full details live in the brief file. */
function leaderPrompt(task: Task, briefPath: string): string {
  return [
    trw`你是任务「${task.title}」的 Leader。`,
    trw`请先读取任务说明文件：${briefPath}`,
    trw('说明中包含团队指令、成员 Bot 列表、原生协作方式（orca orchestration send）和 helper 命令。'),
    trw('按说明完成：需要成员参与时用原生 bot 请求，任务进度用 helper 写回，完成后提交验收并在回复中给出简要结果。'),
    trw`任务 ID：${task.id}`
  ].join('\n')
}

async function listLocalWorkspaces(): Promise<{ projects: ProjectRow[]; workspaces: WorkspaceRow[] }> {
  const { orca } = requireActive()
  const [projectResult, workspaceResult] = await Promise.all([
    orca.host.call('project.list', {}).catch(() => ({ projects: [], truncated: false })),
    orca.host.call('workspace.list', {}).catch(() => ({ workspaces: [], truncated: false }))
  ])
  const isLocal = (hostId: unknown) => hostId === null || hostId === undefined || hostId === 'local'
  const projects: ProjectRow[] = (projectResult.projects ?? [])
    .filter((p) => isLocal(p.hostId))
    .map((p) => ({ id: p.id, name: p.name, kind: p.kind, path: p.path, hostId: p.hostId ?? null }))
  const workspaces: WorkspaceRow[] = (workspaceResult.workspaces ?? [])
    .filter((w) => isLocal(w.hostId))
    .map((w) => ({
      id: w.id,
      name: w.name,
      path: w.path,
      branch: w.branch ?? null,
      projectId: w.projectId ?? null,
      project: w.project ?? null,
      kind: w.kind
    }))
  return { projects, workspaces }
}

async function findWorkspace(workspaceId: string): Promise<WorkspaceRow | null> {
  const { workspaces } = await listLocalWorkspaces()
  return workspaces.find((w) => w.id === workspaceId) ?? null
}

async function getFocusedWorkspaceId(orca: OrcaWorkerApi): Promise<string | null> {
  try {
    const context = await orca.host.call('workspace.readContext', {})
    return context?.workspaceId ?? null
  } catch {
    return null
  }
}

function validateTaskFields(input: SavedInput, existing?: Task): SavedInput {
  const title = clampText(String(input.title ?? '').trim(), MAX_TITLE)
  if (!title) throw fail(trw('任务标题不能为空'))
  const description = clampText(String(input.description ?? ''), MAX_DESCRIPTION)
  const acceptanceCriteria =
    input.acceptanceCriteria === undefined || input.acceptanceCriteria === null
      ? undefined
      : clampText(String(input.acceptanceCriteria), MAX_ACCEPTANCE)
  const executionType = input.executionType === 'team' ? 'team' : 'single_bot'
  const priority: Priority =
    input.priority === 'high' || input.priority === 'low' ? input.priority : 'medium'
  const lockMode = input.lockMode === 'write' ? 'write' : 'none'
  const teamId = input.teamId ? String(input.teamId) : undefined
  const assignedBotId = input.assignedBotId ? String(input.assignedBotId) : undefined
  const assignedBotName = input.assignedBotName ? clampText(String(input.assignedBotName), 120) : undefined
  const parentTaskId = input.parentTaskId ? String(input.parentTaskId) : undefined
  const workspaceId = input.workspaceId ? String(input.workspaceId) : undefined
  const workspaceName = input.workspaceName ? clampText(String(input.workspaceName), 200) : undefined
  const workspacePath = input.workspacePath ? clampText(String(input.workspacePath), 1000) : undefined
  const projectId = input.projectId ? String(input.projectId) : undefined
  const projectName = input.projectName ? clampText(String(input.projectName), 200) : undefined

  if (executionType === 'team') {
    if (!teamId) throw fail(trw('团队任务必须选择一个团队'))
  } else if (!assignedBotId && !assignedBotName) {
    throw fail(trw('单 Bot 任务必须选择一个 Bot'))
  }
  if (parentTaskId) {
    if (existing && parentTaskId === existing.id) throw fail(trw('任务不能作为自己的父任务'))
    if (parentTaskId === input.id) throw fail(trw('任务不能作为自己的父任务'))
  }
  return {
    ...(input.id ? { id: input.id } : {}),
    title,
    description,
    ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(workspaceName ? { workspaceName } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    executionType,
    ...(teamId ? { teamId } : {}),
    ...(assignedBotId ? { assignedBotId } : {}),
    ...(assignedBotName ? { assignedBotName } : {}),
    ...(parentTaskId ? { parentTaskId } : {}),
    priority,
    lockMode
  }
}

function validateTeamInput(input: TeamInput): TeamInput {
  const name = clampText(String(input.name ?? '').trim(), 100)
  if (!name) throw fail(trw('团队名称不能为空'))
  const leaderAgent = clampText(String(input.leaderAgent ?? '').trim(), 100)
  if (!leaderAgent) throw fail(trw('团队必须选择 Leader 使用的 Agent'))
  const membersRaw = Array.isArray(input.members) ? input.members : []
  if (membersRaw.length > 64) throw fail(trw('团队成员最多 64 个'))
  const seen = new Set<string>()
  const members: TeamMember[] = []
  for (const raw of membersRaw) {
    const botName = clampText(String(raw?.botName ?? '').trim(), 120)
    if (!botName) continue
    const key = (raw.botId ? String(raw.botId) : botName).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const botId = raw.botId ? String(raw.botId) : ''
    const roleNote = raw.roleNote ? clampText(String(raw.roleNote).trim(), MAX_ROLE_NOTE) : undefined
    members.push({ botId, botName, ...(roleNote ? { roleNote } : {}) })
  }
  return {
    ...(input.id ? { id: String(input.id) } : {}),
    name,
    ...(input.description !== undefined ? { description: clampText(String(input.description), 2000) } : {}),
    leaderAgent,
    ...(input.leaderModel ? { leaderModel: clampText(String(input.leaderModel), 200) } : {}),
    ...(input.leaderEffort ? { leaderEffort: clampText(String(input.leaderEffort), 100) } : {}),
    leaderSurface: input.leaderSurface === 'terminal' ? 'terminal' : 'chat',
    ...(input.instructions ? { instructions: clampText(String(input.instructions), MAX_INSTRUCTIONS) } : {}),
    ...(input.defaultProjectId ? { defaultProjectId: String(input.defaultProjectId) } : {}),
    members
  }
}

/** Start a Team task: chat Leader session in the task's local workspace. */
async function startTeamTask(orca: OrcaWorkerApi, task: Task): Promise<void> {
  const { store } = requireActive()
  const team = store.data.teams.find((t) => t.id === task.teamId)
  if (!team) throw fail(trw('任务关联的团队不存在，请重新选择团队'))
  if (!task.workspaceId) throw fail(trw('团队任务需要一个本地工作区：请先编辑任务并选择工作区'))
  const ws = await findWorkspace(task.workspaceId)
  if (!ws) throw fail(trw('任务选择的工作区不在本机 Orca 工作区列表中，请重新选择工作区'))
  if (!ws.path || !isAbsolute(ws.path)) throw fail(trw('请选择本地工作区（SSH/WSL/远端工作区暂不支持）'))
  if (!task.workspaceName || !task.workspacePath) {
    task.workspaceName = ws.name
    task.workspacePath = ws.path
  }

  // Validate member bots against Orca's current bot list.
  const bots = await cli.botList()
  const memberDetails: { botName: string; roleNote?: string; specialty?: string; agent?: string | null }[] = []
  const unavailable: string[] = []
  for (const member of team.members) {
    const bot =
      bots.find((b) => (member.botId && b.id === member.botId) || b.name === member.botName) ?? null
    if (!bot) {
      unavailable.push(trw`找不到 Bot「${member.botName}」`)
      continue
    }
    if (bot.paused) {
      unavailable.push(trw`Bot「${bot.name}」已暂停`)
      continue
    }
    memberDetails.push({
      botName: bot.name,
      ...(member.roleNote ? { roleNote: member.roleNote } : {}),
      ...(bot.specialty ? { specialty: bot.specialty } : {}),
      agent: bot.agent
    })
  }
  if (unavailable.length > 0) {
    throw fail(trw`团队成员不可用：${unavailable.join(trw('；'))}。请在「团队」标签页更新成员或取消暂停后再启动。`)
  }

  await ensureViewFiles(ws.path)
  const helper = currentHelper
  const brief = teamBrief(task, team, memberDetails, helper)
  const briefPath = await writeBrief(ws.path, task.id, brief)
  const prompt = leaderPrompt(task, briefPath)

  const launch = await cli.agentLaunch({
    agent: team.leaderAgent,
    worktree: ws.id.startsWith('identity:') ? ws.id : `path:${ws.path}`,
    surface: team.leaderSurface === 'terminal' ? 'terminal' : 'chat',
    prompt,
    ...(team.leaderModel ? { model: team.leaderModel } : {}),
    ...(team.leaderEffort ? { effort: team.leaderEffort } : {})
  })
  const outcome = launch.outcome
  const now = Date.now()
  if (outcome.kind === 'structured') {
    const sessionId = outcome.sessionId ?? ''
    if (!sessionId) throw fail(trw('Leader 会话已启动但未返回 sessionId'))
    let paneKey: string | undefined
    try {
      const shown = await cli.agentShow(sessionId)
      paneKey = shown.places?.find((p) => p.paneKey)?.paneKey
    } catch (error) {
      orca.log(`[task-team] agent show ${sessionId} failed: ${errorMessage(error)}`)
    }
    store.data.sessions.push({
      id: newId('ses'),
      taskId: task.id,
      sessionId,
      ...(paneKey ? { paneKey } : {}),
      kind: 'workspace_chat',
      agent: team.leaderAgent,
      role: 'leader',
      launchOutcome: launch.receipt?.reason ? `chat (${launch.receipt.reason})` : 'chat',
      createdAt: now
    })
    task.lastSessionId = sessionId
    task.status = 'in_progress'
    task.startedAt = now
    task.updatedAt = now
    task.blockReason = undefined
    task.blockSource = undefined
    pushActivity(
      task.id,
      'session_started',
      trw`已在工作区「${ws.name}」启动 Leader 会话（chat，${sessionId.slice(0, 8)}…）`,
      'plugin',
      { sessionId, kind: 'workspace_chat', workspaceId: ws.id, paneKey }
    )
  } else {
    const handle = outcome.handle ?? ''
    if (!handle) throw fail(trw('Leader 终端已启动但未返回终端句柄'))
    store.data.sessions.push({
      id: newId('ses'),
      taskId: task.id,
      sessionId: handle,
      ...(outcome.paneKey ? { paneKey: outcome.paneKey } : {}),
      kind: 'workspace_terminal',
      agent: team.leaderAgent,
      role: 'leader',
      launchOutcome: `terminal${launch.receipt?.reason ? ` (${launch.receipt.reason})` : ''}`,
      createdAt: now
    })
    task.lastSessionId = handle
    task.status = 'in_progress'
    task.startedAt = now
    task.updatedAt = now
    task.blockReason = undefined
    task.blockSource = undefined
    pushActivity(
      task.id,
      'session_started',
      trw`已在工作区「${ws.name}」启动 Leader 会话（terminal 回退${launch.receipt?.detail ? trw`：${clampText(launch.receipt.detail, 200)}` : ''}）`,
      'plugin',
      { handle, kind: 'workspace_terminal', workspaceId: ws.id, paneKey: outcome.paneKey }
    )
  }
}

/** Start a single-Bot task: send a native handoff to a new chat on that Bot. */
async function startSingleBotTask(task: Task): Promise<void> {
  const { store, orca } = requireActive()
  const botId = task.assignedBotId
  const botName = task.assignedBotName
  if (!botId && !botName) throw fail(trw('单 Bot 任务缺少目标 Bot'))
  const bots = await cli.botList()
  const bot =
    bots.find((b) => (botId && b.id === botId) || (botName && b.name === botName)) ?? null
  if (!bot) throw fail(trw`找不到目标 Bot「${botName ?? botId}」；请编辑任务重新选择 Bot`)
  if (bot.paused) throw fail(trw`Bot「${bot.name}」已暂停；请先在 Orca 中恢复该 Bot 后再启动任务`)
  if (task.workspaceId && (!task.workspacePath || !task.workspaceName)) {
    try {
      const ws = await findWorkspace(task.workspaceId)
      if (ws) {
        task.workspaceName = ws.name
        task.workspacePath = ws.path
      }
    } catch {
      // workspace lookup is best effort for single-Bot tasks
    }
  }

  const helper = currentHelper
  const brief = singleBotBrief(task, bot, helper)
  const briefPath = await writeRuntimeBrief(task.id, brief)
  const mailboxHandle = await ensureMailboxTerminal(orca, task)
  const subject = clampText(task.title, 120)

  const before = await cli.botChats(bot.name, true)
  const beforeIds = new Set(before.map((c) => c.id))
  let sendResult: cli.SendResult
  try {
    sendResult = await cli.orchestrationSendToBot({
      bot: bot.name,
      chat: 'new',
      type: 'handoff',
      subject,
      bodyFile: briefPath,
      from: mailboxHandle
    })
  } catch (error) {
    throw fail(trw`向 Bot「${bot.name}」发送请求失败：${errorMessage(error)}`)
  }
  let chatId: string | undefined
  for (let attempt = 0; attempt < 6 && !chatId; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 350))
    try {
      const after = await cli.botChats(bot.name, true)
      const candidates = after.filter((c) => !beforeIds.has(c.id))
      if (candidates.length > 0) {
        const subjectKey = task.title.slice(0, 24)
        const byTitle = candidates.find((c) => (c.title ?? '').includes(subjectKey))
        chatId = (byTitle ?? candidates.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0]).id
      }
    } catch (error) {
      orca.log(`[task-team] bot chats lookup failed: ${errorMessage(error)}`)
    }
  }
  const now = Date.now()
  const requestMessageId = requestMessageIdOf(sendResult)
  if (chatId) {
    let paneKey: string | undefined
    try {
      const shown = await cli.agentShow(chatId)
      paneKey = shown.places?.find((p) => p.paneKey)?.paneKey
    } catch (error) {
      orca.log(`[task-team] agent show bot chat ${chatId} failed: ${errorMessage(error)}`)
    }
    store.data.sessions.push({
      id: newId('ses'),
      taskId: task.id,
      sessionId: chatId,
      ...(paneKey ? { paneKey } : {}),
      kind: 'bot_chat',
      agent: bot.agent ?? undefined,
      role: 'executor',
      launchOutcome: `bot:${bot.name}`,
      ...(requestMessageId ? { requestMessageId } : {}),
      subject,
      createdAt: now
    })
    task.lastSessionId = chatId
    pushActivity(
      task.id,
      'session_started',
      trw`已向 Bot「${bot.name}」发起新对话（chat ${chatId.slice(0, 8)}…）`,
      'plugin',
      { sessionId: chatId, kind: 'bot_chat', paneKey, messageId: requestMessageId }
    )
  } else {
    pushActivity(
      task.id,
      'session_start_warning',
      trw`已向 Bot「${bot.name}」发送请求，但未定位到新建的对话；请用 orca bot chats --bot ${bot.name} --all 查看`,
      'plugin'
    )
  }
  task.assignedBotId = bot.id
  task.assignedBotName = bot.name
  task.status = 'in_progress'
  task.startedAt = now
  task.updatedAt = now
  task.blockReason = undefined
  task.blockSource = undefined
}

async function resolveSessionResult(session: TaskSession | undefined): Promise<string | undefined> {
  if (!session) return undefined
  if (session.kind === 'bot_chat') {
    const mailboxAnswer = await resolveMailboxAnswer(session)
    if (mailboxAnswer) return mailboxAnswer
  }
  if (session.kind !== 'workspace_chat' && session.kind !== 'bot_chat') return undefined
  try {
    const read = await cli.agentRead(session.sessionId, 24)
    const assistant = read.entries.filter(
      (e) =>
        e.kind === 'message' &&
        e.role === 'assistant' &&
        typeof e.text === 'string' &&
        e.text.trim().length > 0 &&
        !/^NO_REPLY\b/i.test(e.text.trim())
    )
    const last = assistant.at(-1)?.text
    return last ? clampText(last, MAX_RESULT) : undefined
  } catch {
    return undefined
  }
}

/** Reads the bot's native reply from the plugin's mailbox terminal (single-Bot tasks). */
async function resolveMailboxAnswer(session: TaskSession): Promise<string | undefined> {
  if (!session.requestMessageId) return undefined
  try {
    const { orca } = requireActive()
    const stored = (await orca.storage.get('mailbox')) as { handle?: unknown } | null
    const handle = typeof stored?.handle === 'string' ? stored.handle : ''
    if (!handle) return undefined
    const messages = await cli.orchestrationCheck(handle)
    const matches = messages.filter((message) => {
      const requestId = message.payload?.requestId
      if (typeof requestId === 'string' && requestId === session.requestMessageId) return true
      return Boolean(session.subject) && message.subject === `Re: ${session.subject}`
    })
    for (let i = matches.length - 1; i >= 0; i--) {
      const body = matches[i].body
      if (typeof body === 'string' && body.trim().length > 0 && !/^NO_REPLY\b/i.test(body.trim())) {
        return clampText(body.trim(), MAX_RESULT)
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

function latestSession(taskId: string): TaskSession | undefined {
  const { store } = requireActive()
  return store.data.sessions
    .filter((s) => s.taskId === taskId)
    .sort((a, b) => b.createdAt - a.createdAt)[0]
}

async function sendFeedback(orca: OrcaWorkerApi, session: TaskSession, text: string): Promise<void> {
  if (session.kind === 'workspace_chat' || session.kind === 'bot_chat') {
    const result = await cli.agentSend(session.sessionId, text)
    if (result.status === 'refused') throw new Error(String(result.message ?? trw('会话拒绝接收反馈')))
    return
  }
  // Terminal leader fallback: use Orca's documented orchestration mail (never type into agent input).
  await cli.orchestrationSendToHandle({
    handle: session.sessionId,
    type: 'question',
    subject: trw('验收反馈'),
    body: text
  })
  orca.log(`[task-team] sent review feedback to terminal ${session.sessionId}`)
}

function authorizeHelperTask(task: Task, token: string | undefined): Task {
  if (!token) throw new Error('missing --token')
  let cursor: Task | undefined = task
  const seen = new Set<string>()
  for (let depth = 0; cursor && depth < 12; depth++) {
    if (seen.has(cursor.id)) break
    seen.add(cursor.id)
    if (cursor.helperToken === token) return task
    cursor = cursor.parentTaskId
      ? requireActive().store.data.tasks.find((t) => t.id === cursor!.parentTaskId)
      : undefined
  }
  throw new Error('task token does not match this task (or its parent task)')
}

async function handleHelperRequest(request: HelperRequest): Promise<HelperResponse> {
  const { store, orca } = requireActive()
  const cmd = String(request.cmd ?? '')
  const taskId = String(request.taskId ?? '')
  if (!taskId) return { ok: false, error: 'missing --task <id>' }
  const task = store.data.tasks.find((t) => t.id === taskId)
  if (!task) return { ok: false, error: `task ${taskId} not found` }
  let authorized: Task
  try {
    authorized = authorizeHelperTask(task, request.taskToken)
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
  void orca
  try {
    return await serial(async () => {
      const current = store.data.tasks.find((t) => t.id === taskId) ?? authorized
      if (cmd === 'status') {
        const subtasks = store.data.tasks
          .filter((t) => t.parentTaskId === current.id)
          .map((t) => ({ id: t.id, title: t.title, status: t.status, assignedBotName: t.assignedBotName }))
        return {
          ok: true,
          result: {
            id: current.id,
            title: current.title,
            status: current.status,
            priority: current.priority,
            parentTaskId: current.parentTaskId ?? null,
            assignedBotName: current.assignedBotName ?? null,
            result: current.result ?? null,
            blockReason: current.blockReason ?? null,
            subtasks
          }
        }
      }
      if (cmd === 'subtask.add') {
        if (current.status === 'done' || current.status === 'cancelled') {
          return { ok: false, error: `task is ${current.status}; cannot add a subtask` }
        }
        const title = clampText(String(request.title ?? '').trim(), MAX_TITLE)
        if (!title) return { ok: false, error: 'subtask title is required (--title)' }
        const botName = request.bot ? clampText(String(request.bot).trim(), 120) : undefined
        const priority: Priority =
          request.priority === 'high' || request.priority === 'low' ? request.priority : 'medium'
        const now = Date.now()
        const subtask: Task = {
          id: newId('task'),
          title,
          description: clampText(String(request.description ?? ''), MAX_DESCRIPTION),
          ...(current.projectId ? { projectId: current.projectId, projectName: current.projectName } : {}),
          ...(current.workspaceId
            ? {
                workspaceId: current.workspaceId,
                workspaceName: current.workspaceName,
                workspacePath: current.workspacePath
              }
            : {}),
          executionType: botName ? 'single_bot' : 'team',
          ...(current.teamId ? { teamId: current.teamId, teamName: current.teamName } : {}),
          ...(botName ? { assignedBotName: botName } : {}),
          parentTaskId: current.id,
          status: botName ? 'in_progress' : 'pending',
          priority,
          lockMode: 'none',
          helperToken: randomBytes(16).toString('hex'),
          createdAt: now,
          updatedAt: now,
          ...(botName ? { startedAt: now } : {})
        }
        store.data.tasks.push(subtask)
        pushActivity(subtask.id, 'task_created', trw`由 Leader 创建的子任务：${title}${botName ? trw`（指派 ${botName}）` : ''}`, 'leader')
        pushActivity(
          current.id,
          'subtask_added',
          trw`Leader 拆分子任务：${title}${botName ? ` → ${botName}` : ''}`,
          'leader',
          { subtaskId: subtask.id }
        )
        current.updatedAt = now
        await store.saveTasks()
        await store.saveActivities()
        postChange('subtask.add')
        await updateStatusBar()
        return { ok: true, result: { id: subtask.id, title: subtask.title, status: subtask.status, assignedBotName: subtask.assignedBotName ?? null } }
      }
      if (cmd === 'task.update') {
        const status = String(request.status ?? '')
        if (!['in_progress', 'blocked', 'done', 'pending_review'].includes(status)) {
          return { ok: false, error: '--status must be one of: in_progress, blocked, done, pending_review' }
        }
        if (current.status === 'done' || current.status === 'cancelled') {
          return { ok: false, error: `task is already ${current.status}` }
        }
        const now = Date.now()
        if (status === 'done') {
          if (!current.parentTaskId) {
            return { ok: false, error: 'only subtasks can be marked done by the helper; use "task submit" for the main task' }
          }
          current.status = 'done'
          current.completedAt = now
          current.blockReason = undefined
          current.blockSource = undefined
          pushActivity(current.id, 'task_done', trw('Leader 标记子任务完成'), 'leader')
        } else if (status === 'blocked') {
          if (current.status === 'pending_review') {
            return { ok: false, error: 'task is waiting for review; the user must reject it before it can be blocked' }
          }
          const reason = clampText(String(request.reason ?? '').trim(), 500) || trw('Leader 标记任务阻塞')
          current.status = 'blocked'
          current.blockReason = reason
          current.blockSource = 'helper'
          pushActivity(current.id, 'task_blocked', trw`Leader 标记阻塞：${reason}`, 'leader')
        } else if (status === 'in_progress') {
          current.status = 'in_progress'
          current.blockReason = undefined
          current.blockSource = undefined
          pushActivity(current.id, 'task_resumed', trw('Leader 标记任务继续执行'), 'leader')
        } else if (status === 'pending_review') {
          current.status = 'pending_review'
          current.submittedAt = now
          current.blockReason = undefined
          current.blockSource = undefined
          pushActivity(current.id, 'task_submitted', trw('Leader 提交验收'), 'leader')
          if (!current.parentTaskId) {
            await notify(trw`任务待验收：${current.title}`, current.result?.slice(0, 200))
          }
        }
        current.updatedAt = now
        await store.saveTasks()
        await store.saveActivities()
        postChange('task.update')
        await updateStatusBar()
        return { ok: true, result: { id: current.id, status: current.status, blockReason: current.blockReason ?? null } }
      }
      if (cmd === 'task.submit') {
        if (current.status === 'pending_review') return { ok: false, error: 'task is already waiting for review' }
        if (current.status === 'done' || current.status === 'cancelled') {
          return { ok: false, error: `task is already ${current.status}` }
        }
        if (current.status === 'pending') {
          return { ok: false, error: 'task has not been started yet' }
        }
        let resultText = clampText(String(request.result ?? ''), MAX_RESULT).trim()
        if (!resultText) {
          const fromFile = await readResultFile(current.id)
          if (fromFile) resultText = fromFile
        }
        const now = Date.now()
        current.result = resultText || current.result
        current.status = 'pending_review'
        current.submittedAt = now
        current.blockReason = undefined
        current.blockSource = undefined
        current.updatedAt = now
        pushActivity(current.id, 'task_submitted', trw('提交验收'), 'leader')
        await store.saveTasks()
        await store.saveActivities()
        if (!current.parentTaskId) {
          await notify(trw`任务待验收：${current.title}`, current.result?.slice(0, 200))
        }
        postChange('task.submit')
        await updateStatusBar()
        return { ok: true, result: { id: current.id, status: current.status, result: current.result ?? null } }
      }
      if (cmd === 'comment.add') {
        const text = clampText(String(request.text ?? ''), MAX_COMMENT).trim()
        if (!text) return { ok: false, error: 'comment text is required (--text or --text-file)' }
        const comment = pushComment(current.id, 'leader', text, request.callerSession)
        current.updatedAt = Date.now()
        await store.saveComments()
        await store.saveTasks()
        postChange('comment.add')
        return { ok: true, result: { id: comment.id, createdAt: comment.createdAt } }
      }
      return { ok: false, error: `unknown helper command: ${cmd || '(none)'}` }
    })
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

async function handleAgentStatus(
  orca: OrcaWorkerApi,
  payload: {
    workspaceId: string | null
    workspaceListId?: string
    paneKey: string
    terminalId?: string
    title?: string
    state: 'working' | 'blocked' | 'waiting' | 'done'
    receivedAt: number
    mainAgent?: { state: 'working' | 'blocked' | 'waiting' | 'done'; outcome?: string; stateStartedAt: number }
    sessionId?: string
  }
): Promise<void> {
  const { store } = requireActive()
  let session = store.data.sessions.find((s) => s.paneKey && s.paneKey === payload.paneKey)
  if (!session) {
    // Fallback: a chat pane key embeds its running Orca session id
    // (`structured-agent-session-<sessionId>:<leaf>`). When launch-time lookup raced, match by it.
    const match = /^structured-agent-session-(.+):[^:]+$/.exec(payload.paneKey)
    if (match) {
      const embedded = match[1]
      session = store.data.sessions.find(
        (s) =>
          (s.kind === 'workspace_chat' || s.kind === 'bot_chat') &&
          s.sessionId === embedded &&
          !s.paneKey
      )
      if (session) session.paneKey = payload.paneKey
    }
  }
  if (!session) return
  const eventKey = `evt:${payload.paneKey}:${payload.state}:${payload.receivedAt}:${payload.mainAgent?.outcome ?? ''}`
  if (store.data.events.some((e) => e.key === eventKey)) return
  const task = store.data.tasks.find((t) => t.id === session.taskId)
  if (!task) return
  if (store.data.events.length >= MAX_EVENTS) {
    store.data.events.splice(0, store.data.events.length - MAX_EVENTS + 1)
  }
  store.data.events.push({ key: eventKey, at: Date.now(), taskId: session.taskId })

  const prevState = session.state
  session.state = payload.state
  session.lastSeenAt = Date.now()
  if (payload.sessionId && session.providerSessionId !== payload.sessionId) {
    session.providerSessionId = payload.sessionId
  }

  let tasksDirty = false
  let activitiesDirty = false
  const now = Date.now()
  if (!isTerminalTask(task)) {
    if (payload.state === 'working') {
      if (task.status === 'blocked' && task.blockSource === 'session') {
        task.status = 'in_progress'
        task.blockReason = undefined
        task.blockSource = undefined
        task.updatedAt = now
        tasksDirty = true
        pushActivity(task.id, 'task_resumed', trw('会话恢复执行'), 'plugin')
        activitiesDirty = true
      }
    } else if (payload.state === 'blocked' || payload.state === 'waiting') {
      if (task.status === 'in_progress' || (task.status === 'blocked' && task.blockSource === 'session')) {
        const reason = payload.state === 'waiting' ? trw('会话等待用户输入') : trw('会话需要用户处理（授权/问题）')
        if (task.status !== 'blocked' || task.blockReason !== reason) {
          task.status = 'blocked'
          task.blockReason = reason
          task.blockSource = 'session'
          task.updatedAt = now
          tasksDirty = true
          pushActivity(task.id, 'task_blocked', trw`任务阻塞：${reason}`, 'plugin')
          activitiesDirty = true
        }
      }
    } else if (payload.state === 'done') {
      const wasBlockedBySession = task.status === 'blocked' && task.blockSource === 'session'
      if (wasBlockedBySession) {
        task.status = 'in_progress'
        task.blockReason = undefined
        task.blockSource = undefined
        task.updatedAt = now
        tasksDirty = true
      }
      if (prevState !== 'done') {
        const outcome = payload.mainAgent?.outcome
        pushActivity(
          task.id,
          'session_done',
          trw`会话本轮结束${outcome ? trw`（${outcome}）` : ''}；若结果已完成可在插件中提交验收`,
          'plugin',
          { paneKey: payload.paneKey, state: payload.state, outcome }
        )
        activitiesDirty = true
      }
    }
  }
  await store.saveSessions()
  await store.saveEvents()
  if (tasksDirty) await store.saveTasks()
  if (activitiesDirty) await store.saveActivities()
  if (tasksDirty || activitiesDirty || prevState !== payload.state) {
    postChange('agent.status')
    if (tasksDirty) await updateStatusBar()
  }
}

function isTerminalTask(task: Task): boolean {
  return task.status === 'done' || task.status === 'cancelled'
}

async function openView(
  orca: OrcaWorkerApi,
  input: {
    kind: 'board' | 'task' | 'team'
    taskId?: string | null
    teamId?: string | null
    workspaceId?: string | null
    focus?: boolean
  }
): Promise<{ opened: true; workspaceId: string; path: string }> {
  const { store } = requireActive()
  const ui = store.data.uiState
  if (input.kind === 'task') {
    if (!input.taskId) throw fail('missing taskId')
    const task = store.data.tasks.find((t) => t.id === input.taskId)
    if (!task) throw fail(trw('任务不存在'))
    ui.taskId = task.id
    ui.tab = 'tasks'
    ui.inbox = false
    if (!ui.teamId && task.teamId) ui.teamId = task.teamId
  } else if (input.kind === 'team') {
    if (!input.teamId) throw fail('missing teamId')
    const team = store.data.teams.find((t) => t.id === input.teamId)
    if (!team) throw fail(trw('团队不存在'))
    ui.teamId = team.id
    ui.tab = 'teams'
  } else {
    ui.tab = 'tasks'
    ui.view = 'board'
    ui.inbox = false
  }
  await store.saveUiState()

  let workspace: WorkspaceRow | null = null
  if (input.workspaceId) {
    workspace = await findWorkspace(input.workspaceId)
    if (!workspace) throw fail(trw('选择的工作区不可用（仅支持本地工作区）'))
  }
  if (!workspace && input.kind === 'task' && input.taskId) {
    const task = store.data.tasks.find((t) => t.id === input.taskId)
    if (task?.workspaceId) workspace = await findWorkspace(task.workspaceId)
  }
  if (!workspace && ui.taskId) {
    const task = store.data.tasks.find((t) => t.id === ui.taskId)
    if (task?.workspaceId) workspace = await findWorkspace(task.workspaceId)
  }
  if (!workspace) {
    const focusedId = await getFocusedWorkspaceId(orca)
    if (focusedId) workspace = await findWorkspace(focusedId)
  }
  if (!workspace) {
    const { workspaces } = await listLocalWorkspaces()
    if (workspaces.length === 1) workspace = workspaces[0]
  }
  if (!workspace) throw fail(trw('请先打开一个本地工作区，或在任务里选择项目工作区；远端/SSH/WSL 工作区暂不支持全宽看板标签页'))
  if (!workspace.path || !isAbsolute(workspace.path)) {
    throw fail(trw('无法解析该工作区的本地路径（仅支持本机工作区）'))
  }
  await ensureViewFiles(workspace.path)
  await orca.host.call('editor.open', { workspaceId: workspace.id, path: BOARD_REL })
  postChange('view.open')
  return { opened: true, workspaceId: workspace.id, path: BOARD_REL }
}

async function buildSnapshot(): Promise<Snapshot> {
  const { store } = requireActive()
  const tasks = sortedTasks()
  const teams = [...store.data.teams].sort((a, b) => a.name.localeCompare(b.name))
  return cleanJson({
    tasks,
    teams,
    uiState: { ...store.data.uiState },
    inbox: inboxCounts(),
    helper: { ...currentHelper },
    schemaVersion: store.data.schemaVersion
  }) as Snapshot
}

async function taskDetail(id: string) {
  const { store } = requireActive()
  const task = store.data.tasks.find((t) => t.id === id)
  if (!task) throw fail(trw('任务不存在'))
  const parentTask = task.parentTaskId
    ? store.data.tasks.find((t) => t.id === task.parentTaskId)
    : undefined
  const subtasks = store.data.tasks
    .filter((t) => t.parentTaskId === task.id)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(sanitize)
  const sessions = store.data.sessions
    .filter((s) => s.taskId === task.id)
    .sort((a, b) => b.createdAt - a.createdAt)
  const comments = store.data.comments
    .filter((c) => c.taskId === task.id)
    .sort((a, b) => a.createdAt - b.createdAt)
  const activities = store.data.activities
    .filter((a) => a.taskId === task.id)
    .sort((a, b) => a.createdAt - b.createdAt)
  return cleanJson({
    task: sanitize(task),
    parent: parentTask ? { id: parentTask.id, title: parentTask.title, status: parentTask.status } : null,
    subtasks,
    sessions,
    comments,
    activities
  }) as TaskDetail
}

async function saveTask(input: SavedInput): Promise<PublicTask> {
  const { store } = requireActive()
  const fields = validateTaskFields(input)
  const now = Date.now()
  if (fields.id) {
    const existing = store.data.tasks.find((t) => t.id === fields.id)
    if (!existing) throw fail(trw('任务不存在'))
    const activeStatus = existing.status === 'in_progress' || existing.status === 'pending_review'
    if (activeStatus) {
      const blockedChanges: string[] = []
      const changed = (next: string | undefined, current: string | undefined) =>
        next !== undefined && next !== (current ?? '')
      if (fields.executionType !== existing.executionType) blockedChanges.push(trw('执行方式'))
      if (changed(fields.teamId, existing.teamId)) blockedChanges.push(trw('团队'))
      if (
        changed(fields.assignedBotId, existing.assignedBotId) ||
        changed(fields.assignedBotName, existing.assignedBotName)
      ) {
        blockedChanges.push(trw('执行 Bot'))
      }
      if (changed(fields.workspaceId, existing.workspaceId)) blockedChanges.push(trw('工作区'))
      if (changed(fields.parentTaskId, existing.parentTaskId)) blockedChanges.push(trw('父任务'))
      if (blockedChanges.length > 0) {
        throw fail(trw`任务进行中，不能修改：${blockedChanges.join(trw('、'))}`)
      }
    }
    if (fields.parentTaskId) {
      if (fields.parentTaskId === existing.id) throw fail(trw('任务不能作为自己的父任务'))
      const parent = store.data.tasks.find((t) => t.id === fields.parentTaskId)
      if (!parent) throw fail(trw('父任务不存在'))
      // cycle check
      let cursor: Task | undefined = parent
      const seen = new Set<string>()
      while (cursor && !seen.has(cursor.id)) {
        if (cursor.id === existing.id) throw fail(trw('父子关系不能形成循环'))
        seen.add(cursor.id)
        cursor = cursor.parentTaskId
          ? store.data.tasks.find((t) => t.id === cursor!.parentTaskId)
          : undefined
      }
    }
    const team = fields.executionType === 'team' && fields.teamId
      ? store.data.teams.find((t) => t.id === fields.teamId)
      : undefined
    if (fields.executionType === 'team' && !team) throw fail(trw('所选团队不存在'))
    Object.assign(existing, {
      title: fields.title,
      description: fields.description,
      acceptanceCriteria: fields.acceptanceCriteria,
      executionType: fields.executionType,
      priority: fields.priority ?? 'medium',
      lockMode: fields.lockMode ?? 'none',
      updatedAt: now
    })
    if (!activeStatus) {
      existing.projectId = fields.projectId
      existing.projectName = fields.projectName
      existing.workspaceId = fields.workspaceId
      existing.workspaceName = fields.workspaceName
      existing.workspacePath = fields.workspacePath
      existing.teamId = fields.teamId
      existing.teamName = team?.name
      existing.assignedBotId = fields.assignedBotId
      existing.assignedBotName = fields.assignedBotName
      existing.parentTaskId = fields.parentTaskId
    } else if (team && existing.teamId === fields.teamId) {
      existing.teamName = team.name
    }
    if (fields.executionType === 'single_bot') {
      existing.teamId = undefined
      existing.teamName = undefined
    } else {
      existing.assignedBotId = undefined
      existing.assignedBotName = undefined
    }
    pushActivity(existing.id, 'task_updated', trw('任务已更新'), 'user')
    await store.saveTasks()
    await store.saveActivities()
    postChange('task.save')
    await updateStatusBar()
    return sanitize(existing)
  }

  const team = fields.executionType === 'team' && fields.teamId
    ? store.data.teams.find((t) => t.id === fields.teamId)
    : undefined
  if (fields.executionType === 'team' && !team) throw fail(trw('所选团队不存在'))
  let parent: Task | undefined
  if (fields.parentTaskId) {
    parent = store.data.tasks.find((t) => t.id === fields.parentTaskId)
    if (!parent) throw fail(trw('父任务不存在'))
  }
  const task: Task = {
    id: newId('task'),
    title: fields.title,
    description: fields.description,
    ...(fields.acceptanceCriteria !== undefined ? { acceptanceCriteria: fields.acceptanceCriteria } : {}),
    ...(fields.projectId ? { projectId: fields.projectId, projectName: fields.projectName } : {}),
    ...(fields.workspaceId
      ? { workspaceId: fields.workspaceId, workspaceName: fields.workspaceName, workspacePath: fields.workspacePath }
      : {}),
    executionType: fields.executionType,
    ...(fields.executionType === 'team' && team
      ? { teamId: team.id, teamName: team.name }
      : { assignedBotId: fields.assignedBotId, assignedBotName: fields.assignedBotName }),
    ...(fields.parentTaskId ? { parentTaskId: fields.parentTaskId } : {}),
    status: 'pending',
    priority: fields.priority ?? 'medium',
    ...(fields.lockMode === 'write' ? { lockMode: 'write' as const } : { lockMode: 'none' as const }),
    helperToken: randomBytes(16).toString('hex'),
    createdAt: now,
    updatedAt: now
  }
  if (parent && !task.workspaceId && parent.workspaceId) {
    task.workspaceId = parent.workspaceId
    task.workspaceName = parent.workspaceName
    task.workspacePath = parent.workspacePath
  }
  store.data.tasks.push(task)
  pushActivity(task.id, 'task_created', trw('任务已创建'), 'user')
  if (parent) {
    pushActivity(parent.id, 'subtask_added', trw`新增子任务：${task.title}`, 'user', { subtaskId: task.id })
  }
  await store.saveTasks()
  await store.saveActivities()
  postChange('task.save')
  await updateStatusBar()
  return sanitize(task)
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const store = new Store(orca.storage as unknown as import('./store').StorageLike)
  currentHelper = {
    available: false,
    nodePath: null,
    scriptPath: helperScriptPath(),
    runtimeFile: RUNTIME_FILE,
    issue: trw('正在初始化')
  }
  const state = {
    orca,
    store,
    helperServer: null as HelperServer | null,
    helperInfo: currentHelper
  }
  active = state

  await store.load()
  // Prune expired locks at startup.
  if (pruneLocks()) await store.saveLocks()

  state.helperInfo = await resolveHelper(orca)
  currentHelper = state.helperInfo
  try {
    state.helperServer = await startHelperServer((request) => handleHelperRequest(request))
    orca.log(`[task-team] helper server listening on 127.0.0.1:${state.helperServer.port}`)
  } catch (error) {
    orca.log(`[task-team] helper server failed to start: ${errorMessage(error)}`)
    currentHelper = {
      ...currentHelper,
      available: false,
      issue: trw`helper IPC 启动失败：${errorMessage(error)}`
    }
  }

  // ── Requests ────────────────────────────────────────────────────────────
  orca.panels.handle('app.snapshot', async () => serial(() => buildSnapshot()))

  orca.panels.handle('task.get', async ({ id }) => serial(() => taskDetail(id)))

  orca.panels.handle('task.save', async (input) => serial(async () => ({ task: await saveTask(input) })))

  orca.panels.handle('task.delete', async ({ id }) =>
    serial(async () => {
      const task = store.data.tasks.find((t) => t.id === id)
      if (!task) throw fail(trw('任务不存在'))
      if (task.status === 'in_progress' || task.status === 'pending_review') {
        throw fail(trw('进行中或待验收的任务不能删除；请先取消或完成验收'))
      }
      if (store.data.tasks.some((t) => t.parentTaskId === id)) {
        throw fail(trw('该任务还有子任务，请先处理子任务'))
      }
      const hadLock = releaseLock(id)
      store.data.tasks = store.data.tasks.filter((t) => t.id !== id)
      store.data.sessions = store.data.sessions.filter((s) => s.taskId !== id)
      store.data.comments = store.data.comments.filter((c) => c.taskId !== id)
      store.data.activities = store.data.activities.filter((a) => a.taskId !== id)
      if (store.data.uiState.taskId === id) {
        store.data.uiState.taskId = null
        await store.saveUiState()
      }
      if (hadLock) await store.saveLocks()
      await store.saveTasks()
      await store.saveSessions()
      await store.saveComments()
      await store.saveActivities()
      postChange('task.delete')
      await releaseMailboxIfIdle(orca)
      await updateStatusBar()
      return { ok: true as const }
    })
  )

  orca.panels.handle('task.start', async ({ id, focus }) =>
    serial(async () => {
      const task = store.data.tasks.find((t) => t.id === id)
      if (!task) throw fail(trw('任务不存在'))
      if (task.status !== 'pending' && task.status !== 'failed') {
        throw fail(trw`任务当前状态为「${STATUS_LABEL[task.status] ?? task.status}」，只有待处理或失败任务可以启动`)
      }
      if (startingTasks.has(id)) throw fail(trw('任务正在启动，请稍候'))
      if (task.status === 'failed') {
        // retry resets failure state
        task.status = 'pending'
        task.blockReason = undefined
        task.blockSource = undefined
        task.result = undefined
      }
      // Acquire write lock if requested and a workspace is set.
      let lockKey: string | null = null
      let lockPath: string | undefined
      if (task.lockMode === 'write') {
        if (task.workspaceId) {
          const ws = await findWorkspace(task.workspaceId)
          if (ws?.path) {
            lockKey = ws.path
            lockPath = ws.path
          } else {
            lockKey = task.workspaceId
          }
        }
        if (lockKey) acquireLock(task, lockKey, lockPath)
      }
      startingTasks.add(id)
      try {
        await clearResultFile(task.id)
        await ensureResultDir()
        // Update helper info/settings before building the brief.
        currentHelper = await resolveHelper(orca)
        state.helperInfo = currentHelper
        if (task.executionType === 'team') {
          await startTeamTask(orca, task)
        } else {
          await startSingleBotTask(task)
        }
        if (focus && task.lastSessionId) {
          try {
            const session = latestSession(task.id)
            if (session?.kind === 'workspace_terminal') {
              await cli.terminalSwitch(session.sessionId)
            } else if (session?.kind === 'bot_chat' && task.assignedBotName) {
              await cli.botChatsOpen(session.sessionId, task.assignedBotName, true)
            }
          } catch (error) {
            orca.log(`[task-team] focus after start failed: ${errorMessage(error)}`)
          }
        }
        await store.saveTasks()
        await store.saveSessions()
        await store.saveActivities()
        if (lockKey) await store.saveLocks()
        postChange('task.start')
        await updateStatusBar()
        return { task: sanitize(task) }
      } catch (error) {
        // Launch failed: mark failed, release lock, keep the error for the UI.
        task.status = 'failed'
        task.blockReason = clampText(errorMessage(error), 500)
        task.updatedAt = Date.now()
        pushActivity(task.id, 'start_failed', trw`启动失败：${clampText(errorMessage(error), 400)}`, 'plugin')
        releaseLock(task.id)
        startingTasks.delete(id)
        await store.saveTasks().catch(() => undefined)
        await store.saveSessions().catch(() => undefined)
        await store.saveActivities().catch(() => undefined)
        await store.saveLocks().catch(() => undefined)
        postChange('task.start_failed')
        await releaseMailboxIfIdle(orca)
        await updateStatusBar()
        throw error
      } finally {
        startingTasks.delete(id)
      }
    })
  )

  orca.panels.handle('task.submit', async ({ id, result }) =>
    serial(async () => {
      const task = store.data.tasks.find((t) => t.id === id)
      if (!task) throw fail(trw('任务不存在'))
      if (task.status === 'pending_review') return { task: sanitize(task) }
      if (task.status === 'done' || task.status === 'cancelled') {
        throw fail(trw`任务已${STATUS_LABEL[task.status]}，不能提交验收`)
      }
      if (task.status === 'pending') throw fail(trw('任务尚未启动，不能提交验收'))
      const now = Date.now()
      let resultText = result !== undefined ? clampText(String(result), MAX_RESULT) : ''
      if (!resultText.trim()) {
        const fromFile = await readResultFile(task.id)
        if (fromFile) resultText = fromFile
      }
      if (!resultText.trim()) {
        const session = latestSession(task.id)
        const resolved = await resolveSessionResult(session)
        if (resolved) resultText = resolved
      }
      if (resultText.trim()) task.result = resultText
      task.status = 'pending_review'
      task.submittedAt = now
      task.blockReason = undefined
      task.blockSource = undefined
      task.updatedAt = now
      pushActivity(task.id, 'task_submitted', trw('提交验收'), 'user')
      await store.saveTasks()
      await store.saveActivities()
      await notify(trw`任务待验收：${task.title}`, task.result?.slice(0, 200))
      postChange('task.submit')
      await updateStatusBar()
      return { task: sanitize(task) }
    })
  )

  orca.panels.handle('task.accept', async ({ id, comment }) =>
    serial(async () => {
      const task = store.data.tasks.find((t) => t.id === id)
      if (!task) throw fail(trw('任务不存在'))
      if (task.status !== 'pending_review') {
        throw fail(trw('只有待验收的任务可以通过验收'))
      }
      const now = Date.now()
      task.status = 'done'
      task.completedAt = now
      task.updatedAt = now
      task.blockReason = undefined
      task.blockSource = undefined
      if (comment && comment.trim()) {
        pushComment(task.id, 'user', clampText(comment.trim(), MAX_COMMENT))
      }
      pushActivity(task.id, 'task_accepted', trw('验收通过'), 'user')
      releaseLock(task.id)
      await store.saveTasks()
      await store.saveComments()
      await store.saveActivities()
      await store.saveLocks()
      postChange('task.accept')
      await releaseMailboxIfIdle(orca)
      await updateStatusBar()
      return { task: sanitize(task) }
    })
  )

  orca.panels.handle('task.reject', async ({ id, feedback }) =>
    serial(async () => {
      const task = store.data.tasks.find((t) => t.id === id)
      if (!task) throw fail(trw('任务不存在'))
      if (task.status !== 'pending_review') throw fail(trw('只有待验收的任务可以退回'))
      const text = clampText(String(feedback ?? '').trim(), MAX_FEEDBACK)
      if (!text) throw fail(trw('退回反馈不能为空'))
      const session = latestSession(task.id)
      if (!session) throw fail(trw('任务没有关联会话，无法发送反馈；请手动打开会话反馈'))
      const message = trw`验收未通过，请根据以下反馈修改后重新提交验收：\n${text}`
      await sendFeedback(orca, session, message)
      const now = Date.now()
      task.status = 'in_progress'
      task.updatedAt = now
      task.blockReason = undefined
      task.blockSource = undefined
      pushComment(task.id, 'user', trw`验收退回：${text}`, 'user')
      pushActivity(task.id, 'task_rejected', trw('验收退回，反馈已发送给执行会话'), 'user', { sessionId: session.sessionId })
      await store.saveTasks()
      await store.saveComments()
      await store.saveActivities()
      postChange('task.reject')
      await updateStatusBar()
      return { task: sanitize(task) }
    })
  )

  orca.panels.handle('task.cancel', async ({ id, reason }) =>
    serial(async () => {
      const task = store.data.tasks.find((t) => t.id === id)
      if (!task) throw fail(trw('任务不存在'))
      if (task.status === 'done') throw fail(trw('已完成的任务不能取消'))
      if (task.status === 'cancelled') return { task: sanitize(task) }
      const now = Date.now()
      const why = reason ? clampText(String(reason).trim(), 500) : ''
      task.status = 'cancelled'
      task.updatedAt = now
      task.blockReason = undefined
      task.blockSource = undefined
      pushActivity(task.id, 'task_cancelled', trw`任务已取消${why ? trw`：${why}` : ''}`, 'user')
      releaseLock(task.id)
      await store.saveTasks()
      await store.saveActivities()
      await store.saveLocks()
      postChange('task.cancel')
      await releaseMailboxIfIdle(orca)
      await updateStatusBar()
      return { task: sanitize(task) }
    })
  )

  orca.panels.handle('task.comment', async ({ taskId, text }) =>
    serial(async () => {
      const task = store.data.tasks.find((t) => t.id === taskId)
      if (!task) throw fail(trw('任务不存在'))
      const content = clampText(String(text ?? '').trim(), MAX_COMMENT)
      if (!content) throw fail(trw('评论内容不能为空'))
      const comment = pushComment(taskId, 'user', content, 'user')
      task.updatedAt = Date.now()
      await store.saveComments()
      await store.saveTasks()
      postChange('task.comment')
      return { comment }
    })
  )

  orca.panels.handle('task.openSession', async ({ taskId, sessionId }) =>
    serial(async () => {
      const task = store.data.tasks.find((t) => t.id === taskId)
      if (!task) throw fail(trw('任务不存在'))
      const sessions = store.data.sessions
        .filter((s) => s.taskId === taskId)
        .sort((a, b) => b.createdAt - a.createdAt)
      const session = sessionId
        ? sessions.find((s) => s.sessionId === sessionId || s.id === sessionId)
        : sessions[0]
      if (!session) throw fail(trw('任务没有关联会话'))
      if (session.kind === 'bot_chat') {
        const botName = task.assignedBotName ?? ''
        if (!botName) return { opened: false, message: trw`会话 ID：${session.sessionId}（请在 Orca 的 Bot 会话中打开）` }
        try {
          await cli.botChatsOpen(session.sessionId, botName, true)
          return { opened: true, message: trw`已打开 Bot「${botName}」的任务会话` }
        } catch (error) {
          return { opened: false, message: trw`打开会话失败：${errorMessage(error)}（会话 ID：${session.sessionId}）` }
        }
      }
      if (session.kind === 'workspace_terminal') {
        try {
          await cli.terminalSwitch(session.sessionId)
          return { opened: true, message: trw('已切换到 Leader 终端') }
        } catch (error) {
          return { opened: false, message: trw`切换终端失败：${errorMessage(error)}（终端句柄：${session.sessionId}）` }
        }
      }
      return {
        opened: false,
        message: trw`Orca CLI 暂不支持直接聚焦已有的 workspace chat 会话；请在 Orca 的会话列表/会话历史中打开（会话 ID：${session.sessionId}）。`
      }
    })
  )

  orca.panels.handle('task.activities', async ({ taskId }) =>
    serial(async () => ({
      activities: store.data.activities
        .filter((a) => a.taskId === taskId)
        .sort((a, b) => a.createdAt - b.createdAt)
    }))
  )

  orca.panels.handle('team.save', async (input) =>
    serial(async () => {
      const fields = validateTeamInput(input)
      const now = Date.now()
      if (fields.id) {
        const existing = store.data.teams.find((t) => t.id === fields.id)
        if (!existing) throw fail(trw('团队不存在'))
        if (store.data.teams.some((t) => t.id !== existing.id && t.name.toLowerCase() === fields.name.toLowerCase())) {
          throw fail(trw`已存在名为「${fields.name}」的团队`)
        }
        existing.name = fields.name
        if (fields.description !== undefined) existing.description = fields.description
        existing.leaderAgent = fields.leaderAgent
        existing.leaderModel = fields.leaderModel
        existing.leaderEffort = fields.leaderEffort
        existing.leaderSurface = fields.leaderSurface ?? 'chat'
        if (fields.instructions !== undefined) existing.instructions = fields.instructions
        existing.defaultProjectId = fields.defaultProjectId
        existing.members = fields.members
        existing.updatedAt = now
        await store.saveTeams()
        postChange('team.save')
        return { team: existing }
      }
      if (store.data.teams.some((t) => t.name.toLowerCase() === fields.name.toLowerCase())) {
        throw fail(trw`已存在名为「${fields.name}」的团队`)
      }
      const team: Team = {
        id: newId('team'),
        name: fields.name,
        ...(fields.description ? { description: fields.description } : {}),
        leaderAgent: fields.leaderAgent,
        ...(fields.leaderModel ? { leaderModel: fields.leaderModel } : {}),
        ...(fields.leaderEffort ? { leaderEffort: fields.leaderEffort } : {}),
        leaderSurface: fields.leaderSurface ?? 'chat',
        ...(fields.instructions ? { instructions: fields.instructions } : {}),
        ...(fields.defaultProjectId ? { defaultProjectId: fields.defaultProjectId } : {}),
        members: fields.members,
        createdAt: now,
        updatedAt: now
      }
      store.data.teams.push(team)
      await store.saveTeams()
      postChange('team.save')
      return { team }
    })
  )

  orca.panels.handle('team.delete', async ({ id }) =>
    serial(async () => {
      const team = store.data.teams.find((t) => t.id === id)
      if (!team) throw fail(trw('团队不存在'))
      const active = store.data.tasks.find(
        (t) =>
          t.teamId === id &&
          ['pending', 'in_progress', 'blocked', 'pending_review'].includes(t.status)
      )
      if (active) throw fail(trw`团队仍被任务「${active.title}」使用，不能删除`)
      store.data.teams = store.data.teams.filter((t) => t.id !== id)
      if (store.data.uiState.teamId === id) {
        store.data.uiState.teamId = null
        await store.saveUiState()
      }
      await store.saveTeams()
      postChange('team.delete')
      return { ok: true as const }
    })
  )

  orca.panels.handle('bots.list', async (): Promise<{ bots: BotInfo[] }> => ({ bots: await cli.botList() }))

  orca.panels.handle('agents.installed', async (): Promise<{ agents: AgentInfo[] }> => ({
    agents: await cli.agentInstalled()
  }))

  orca.panels.handle('agents.models', async ({ agent }): Promise<{ models: ModelInfo[] }> => ({
    models: await cli.agentModels(agent)
  }))

  orca.panels.handle('workspaces.list', async () =>
    serial(async () => {
      const { projects, workspaces } = await listLocalWorkspaces()
      const focusedWorkspaceId = await getFocusedWorkspaceId(orca)
      return { projects, workspaces, focusedWorkspaceId }
    })
  )

  orca.panels.handle('helper.status', async () =>
    serial(async () => {
      currentHelper = await resolveHelper(orca)
      state.helperInfo = currentHelper
      return { ...currentHelper }
    })
  )

  orca.panels.handle('ui.update', async (input) =>
    serial(async () => {
      const ui = store.data.uiState
      const next: UiState = { ...ui }
      if (input.tab === 'tasks' || input.tab === 'teams' || input.tab === 'settings') next.tab = input.tab
      if (input.view === 'board' || input.view === 'list') next.view = input.view
      if ('taskId' in input) next.taskId = input.taskId ? String(input.taskId) : null
      if ('teamId' in input) next.teamId = input.teamId ? String(input.teamId) : null
      if (typeof input.inbox === 'boolean') next.inbox = input.inbox
      const previousLanguage = getWorkerLanguage()
      if (typeof input.locale === 'string' && input.locale.trim()) setWorkerLanguage(input.locale)
      const languageChanged = getWorkerLanguage() !== previousLanguage
      store.data.uiState = next
      await store.saveUiState()
      if (languageChanged) await updateStatusBar()
      postChange('ui.update')
      return { uiState: { ...next } }
    })
  )

  orca.panels.handle('view.open', async (input) =>
    serial(async () => {
      const result = await openView(orca, input)
      return result
    })
  )

  // ── Commands ────────────────────────────────────────────────────────────
  orca.commands.register('taskTeam.openBoard', async () => {
    try {
      await serial(() => openView(orca, { kind: 'board' }))
      return trw('已打开任务与团队看板')
    } catch (error) {
      return trw`任务与团队：${errorMessage(error)}`
    }
  })

  // ── Events ──────────────────────────────────────────────────────────────
  orca.events.on('agent.status.changed', (payload) => {
    void serial(() => handleAgentStatus(orca, payload)).catch((error) => {
      orca.log(`[task-team] agent.status.changed failed: ${errorMessage(error)}`)
    })
  })

  // Settings changes: refresh helper info.
  try {
    orca.settings.onDidChange(() => {
      void serial(async () => {
        currentHelper = await resolveHelper(orca)
        state.helperInfo = currentHelper
      }).catch(() => undefined)
    })
  } catch {
    // ignore
  }

  await updateStatusBar()
}

export async function deactivate(): Promise<void> {
  const current = active
  if (!current) return
  try {
    await serialTail
  } catch {
    // ignore pending failures
  }
  try {
    if (current.helperServer) await current.helperServer.close()
  } catch {
    // ignore cleanup errors
  }
  active = null
}
