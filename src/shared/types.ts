export type TaskStatus =
  | 'pending'
  | 'in_progress'
  | 'blocked'
  | 'pending_review'
  | 'done'
  | 'cancelled'
  | 'failed'

export type Priority = 'high' | 'medium' | 'low'
export type ExecutionType = 'single_bot' | 'team'
export type LeaderSurface = 'chat' | 'terminal'
export type LockMode = 'none' | 'write'
export type Locale = 'en' | 'zh-CN'
export type SessionKind = 'workspace_chat' | 'workspace_terminal' | 'bot_chat'
export type SessionRole = 'leader' | 'executor' | 'member'
export type CommentSenderType = 'user' | 'bot' | 'leader' | 'plugin'

export type TeamMember = {
  botId: string
  botName: string
  roleNote?: string
}

export type Team = {
  id: string
  name: string
  description?: string
  leaderAgent: string
  leaderModel?: string
  leaderEffort?: string
  leaderSurface: LeaderSurface
  instructions?: string
  defaultProjectId?: string
  members: TeamMember[]
  createdAt: number
  updatedAt: number
}

export type Task = {
  id: string
  title: string
  description: string
  acceptanceCriteria?: string
  projectId?: string
  projectName?: string
  workspaceId?: string
  workspaceName?: string
  workspacePath?: string
  executionType: ExecutionType
  teamId?: string
  teamName?: string
  assignedBotId?: string
  assignedBotName?: string
  parentTaskId?: string
  status: TaskStatus
  priority: Priority
  result?: string
  blockReason?: string
  blockSource?: 'session' | 'helper'
  lockMode: LockMode
  lastSessionId?: string
  /** Secret used by the helper CLI to write into this task. Never sent to the UI. */
  helperToken: string
  createdAt: number
  updatedAt: number
  startedAt?: number
  submittedAt?: number
  completedAt?: number
}

/** Task without the helper token: what the UI / panel sees. */
export type PublicTask = Omit<Task, 'helperToken'>

export type TaskSession = {
  id: string
  taskId: string
  sessionId: string
  paneKey?: string
  providerSessionId?: string
  kind: SessionKind
  agent?: string
  role: SessionRole
  launchOutcome?: string
  /** Bot request message id for single-Bot tasks (reads its answer from the mailbox). */
  requestMessageId?: string
  subject?: string
  state?: string
  lastSeenAt?: number
  createdAt: number
}

export type TaskComment = {
  id: string
  taskId: string
  senderType: CommentSenderType
  senderId?: string
  content: string
  createdAt: number
}

export type TaskActivity = {
  id: string
  taskId: string
  kind: string
  summary: string
  detail?: Record<string, unknown>
  actor?: string
  createdAt: number
}

export type WorkspaceLock = {
  workspaceKey: string
  workspacePath?: string
  taskId: string
  acquiredAt: number
  leaseExpiresAt: number
}

export type ProcessedEvent = {
  key: string
  at: number
  taskId?: string
}

export type UiState = {
  tab: 'tasks' | 'teams' | 'settings'
  view: 'board' | 'list'
  taskId: string | null
  teamId: string | null
  inbox: boolean
}

export type InboxCounts = {
  pending: number
  active: number
  blocked: number
  pendingReview: number
  failed: number
}

export type HelperStatus = {
  available: boolean
  nodePath: string | null
  scriptPath: string
  runtimeFile: string
  issue?: string
}

export type Snapshot = {
  tasks: PublicTask[]
  teams: Team[]
  uiState: UiState
  inbox: InboxCounts
  helper: HelperStatus
  schemaVersion: number
}

export type TaskDetail = {
  task: PublicTask
  parent: { id: string; title: string; status: TaskStatus } | null
  subtasks: PublicTask[]
  sessions: TaskSession[]
  comments: TaskComment[]
  activities: TaskActivity[]
}

export type SavedInput = {
  id?: string
  title: string
  description: string
  acceptanceCriteria?: string
  projectId?: string | null
  projectName?: string | null
  workspaceId?: string | null
  workspaceName?: string | null
  workspacePath?: string | null
  executionType: ExecutionType
  teamId?: string | null
  assignedBotId?: string | null
  assignedBotName?: string | null
  parentTaskId?: string | null
  priority?: Priority
  lockMode?: LockMode
}

export type TeamInput = {
  id?: string
  name: string
  description?: string
  leaderAgent: string
  leaderModel?: string | null
  leaderEffort?: string | null
  leaderSurface?: LeaderSurface
  instructions?: string
  defaultProjectId?: string | null
  members: TeamMember[]
}

export type BotInfo = {
  id: string
  name: string
  agent: string | null
  paused: boolean
  specialty?: string
  chats?: { count?: number; home?: boolean }
}

export type AgentInfo = {
  id: string
  name?: string
  isDefault?: boolean
}

export type ModelEffort = {
  value: string
  label?: string
}

export type ModelInfo = {
  id: string
  label?: string
  isDefault?: boolean
  efforts?: ModelEffort[]
}

export type ProjectRow = {
  id: string
  name: string
  kind: 'git' | 'folder' | string
  path: string
  hostId?: string | null
}

export type WorkspaceRow = {
  id: string
  name: string
  path: string
  branch?: string | null
  projectId?: string | null
  project?: string | null
  kind?: string
}

export const TASK_STATUSES: TaskStatus[] = [
  'pending',
  'in_progress',
  'blocked',
  'pending_review',
  'done',
  'cancelled',
  'failed'
]

export const TERMINAL_STATUSES: TaskStatus[] = ['done', 'cancelled']

export function isTerminalStatus(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status)
}
