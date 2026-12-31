// The panel/editor <-> worker contract. Shared by the worker (typed handlers) and the UI
// (documentation only; the HTML frames call window.orca.plugin.request with the same names).
import type {
  AgentInfo,
  BotInfo,
  HelperStatus,
  ModelInfo,
  ProjectRow,
  PublicTask,
  SavedInput,
  Snapshot,
  TaskActivity,
  TaskComment,
  TaskDetail,
  Team,
  TeamInput,
  UiState,
  WorkspaceRow
} from './shared/types'

export {}

declare module 'orca' {
  interface PluginRequests {
    'app.snapshot': { output: Snapshot }

    'task.get': { input: { id: string }; output: TaskDetail }
    'task.save': { input: SavedInput; output: { task: PublicTask } }
    'task.delete': { input: { id: string }; output: { ok: true } }
    'task.start': { input: { id: string; focus?: boolean }; output: { task: PublicTask } }
    'task.submit': { input: { id: string; result?: string }; output: { task: PublicTask } }
    'task.accept': { input: { id: string; comment?: string }; output: { task: PublicTask } }
    'task.reject': { input: { id: string; feedback: string }; output: { task: PublicTask } }
    'task.cancel': { input: { id: string; reason?: string }; output: { task: PublicTask } }
    'task.openSession': {
      input: { taskId: string; sessionId?: string }
      output: { opened: boolean; message: string }
    }
    'task.comment': { input: { taskId: string; text: string }; output: { comment: TaskComment } }
    'task.activities': { input: { taskId: string }; output: { activities: TaskActivity[] } }

    'team.save': { input: TeamInput; output: { team: Team } }
    'team.delete': { input: { id: string }; output: { ok: true } }

    'bots.list': { output: { bots: BotInfo[] } }
    'agents.installed': { output: { agents: AgentInfo[] } }
    'agents.models': { input: { agent: string }; output: { models: ModelInfo[] } }
    'workspaces.list': {
      output: { projects: ProjectRow[]; workspaces: WorkspaceRow[]; focusedWorkspaceId: string | null }
    }
    'helper.status': { output: HelperStatus }

    'ui.update': { input: Partial<UiState> & { locale?: string }; output: { uiState: UiState } }
    'view.open': {
      input: {
        kind: 'board' | 'task' | 'team'
        taskId?: string | null
        teamId?: string | null
        workspaceId?: string | null
        focus?: boolean
      }
      output: { opened: true; workspaceId: string; path: string }
    }
  }

  interface PluginPanelEvents {
    /** Posted after the worker changed tasks, teams, sessions, comments, activities or uiState. */
    'app.changed': { at: number; reason?: string }
  }
}
