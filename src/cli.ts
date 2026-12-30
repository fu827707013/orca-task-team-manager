// Official Orca CLI bridge: the plugin worker can call the `orca` executable (Orca puts its
// folder first on the worker's PATH and exports ORCA_CLI_COMMAND in installed builds).
// Only documented, public CLI commands are called here, always with --json and execFile
// (no shell), so titles and feedback cannot inject flags or shell syntax.
import { execFile } from 'node:child_process'
import type { AgentInfo, BotInfo, ModelInfo } from './shared/types'

const DEFAULT_TIMEOUT_MS = 30_000
const LAUNCH_TIMEOUT_MS = 120_000
const MAX_BUFFER = 16 * 1024 * 1024

export class OrcaCliError extends Error {
  code: string
  data?: unknown
  constructor(message: string, code = 'action_failed', data?: unknown) {
    super(message)
    this.name = 'OrcaCliError'
    this.code = code
    this.data = data
  }
}

function orcaExecutable(): string {
  const env = process.env.ORCA_CLI_COMMAND?.trim()
  return env && env.length > 0 ? env : 'orca'
}

export type RunOpts = { timeoutMs?: number }

/** Runs `orca <args> --json` and returns the envelope's `result` (or the parsed JSON itself). */
export function runOrcaRaw(args: string[], opts: RunOpts = {}): Promise<unknown> {
  const exe = orcaExecutable()
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  // The plugin worker has no agent/terminal identity; drop any identity inherited from a
  // development shell so orchestration commands cannot be pinned to the wrong caller.
  const env = { ...process.env }
  delete env.ORCA_AGENT_SESSION_ID
  delete env.ORCA_TERMINAL_HANDLE
  delete env.ORCA_SESSION_ID
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      { timeout: timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true, env },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '').replace(/^\uFEFF/, '').trim()
        const errText = String(stderr ?? '').trim()
        let parsed: unknown = null
        if (out.length > 0) {
          try {
            parsed = JSON.parse(out)
          } catch {
            parsed = null
          }
        }
        const envelope =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null
        if (envelope && envelope.ok === false) {
          const err = envelope.error as Record<string, unknown> | undefined
          const message =
            typeof err?.message === 'string'
              ? err.message
              : typeof err?.code === 'string'
                ? err.code
                : 'Orca command failed'
          reject(new OrcaCliError(message, typeof err?.code === 'string' ? err.code : 'action_failed', err?.data))
          return
        }
        if (error) {
          const code = typeof (error as NodeJS.ErrnoException).code === 'string' ? String((error as NodeJS.ErrnoException).code) : 'action_failed'
          const message =
            envelope && typeof (envelope.error as { message?: string })?.message === 'string'
              ? String((envelope.error as { message: string }).message)
              : errText || out || error.message || 'Orca command failed'
          reject(new OrcaCliError(message, code))
          return
        }
        if (parsed === null) {
          reject(new OrcaCliError(out || errText || 'Orca command returned no JSON output'))
          return
        }
        if (envelope && 'result' in envelope) {
          resolve(envelope.result)
          return
        }
        resolve(parsed)
      }
    )
  })
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export async function botList(): Promise<BotInfo[]> {
  const result = asRecord(await runOrcaRaw(['bot', 'list', '--json']))
  const bots = Array.isArray(result.bots) ? result.bots : []
  return bots.map((raw) => {
    const b = asRecord(raw)
    return {
      id: String(b.id ?? ''),
      name: String(b.name ?? ''),
      agent: typeof b.agent === 'string' ? b.agent : null,
      paused: b.paused === true,
      ...(typeof b.specialty === 'string' ? { specialty: b.specialty } : {}),
      ...(b.chats && typeof b.chats === 'object' ? { chats: b.chats as { count?: number; home?: boolean } } : {})
    }
  })
}

export async function agentInstalled(): Promise<AgentInfo[]> {
  const result = asRecord(await runOrcaRaw(['agent', 'installed', '--json']))
  const agents = Array.isArray(result.agents) ? result.agents : []
  return agents.map((raw) => {
    const a = asRecord(raw)
    return {
      id: String(a.id ?? ''),
      ...(typeof a.name === 'string' ? { name: a.name } : {}),
      isDefault: a.default === true
    }
  })
}

export async function agentModels(agent: string): Promise<ModelInfo[]> {
  const result = asRecord(await runOrcaRaw(['agent', 'models', '--agent', agent, '--json']))
  const models = Array.isArray(result.models) ? result.models : []
  return models.map((raw) => {
    const m = asRecord(raw)
    const efforts = Array.isArray(m.efforts)
      ? m.efforts.map((e) => {
          const eo = asRecord(e)
          return { value: String(eo.value ?? ''), ...(typeof eo.label === 'string' ? { label: eo.label } : {}) }
        })
      : []
    return {
      id: String(m.id ?? ''),
      ...(typeof m.label === 'string' ? { label: m.label } : {}),
      isDefault: m.isDefault === true,
      ...(efforts.length > 0 ? { efforts } : {})
    }
  })
}

export type LaunchResult = {
  outcome: {
    kind: 'structured' | 'terminal'
    sessionId?: string
    handle?: string
    tabId?: string
    paneKey?: string
  }
  worktreeId?: string
  receipt?: { mode?: string; preferred?: string; reason?: string; detail?: string }
  prompt?: Record<string, unknown>
}

export async function agentLaunch(params: {
  agent: string
  worktree: string
  surface: 'chat' | 'terminal'
  prompt: string
  model?: string
  effort?: string
  focus?: boolean
}): Promise<LaunchResult> {
  const args = [
    'agent',
    'launch',
    '--agent',
    params.agent,
    '--worktree',
    params.worktree,
    '--surface',
    params.surface,
    '--prompt',
    params.prompt,
    '--json'
  ]
  if (params.model) args.push('--model', params.model)
  if (params.effort) args.push('--effort', params.effort)
  if (params.focus) args.push('--focus')
  const result = asRecord(await runOrcaRaw(args, { timeoutMs: LAUNCH_TIMEOUT_MS }))
  const outcome = asRecord(result.outcome)
  return {
    outcome: {
      kind: outcome.kind === 'terminal' ? 'terminal' : 'structured',
      ...(typeof outcome.sessionId === 'string' ? { sessionId: outcome.sessionId } : {}),
      ...(typeof outcome.handle === 'string' ? { handle: outcome.handle } : {}),
      ...(typeof outcome.tabId === 'string' ? { tabId: outcome.tabId } : {}),
      ...(typeof outcome.paneKey === 'string' ? { paneKey: outcome.paneKey } : {})
    },
    ...(typeof result.worktreeId === 'string' ? { worktreeId: result.worktreeId } : {}),
    ...(result.receipt && typeof result.receipt === 'object' ? { receipt: result.receipt as LaunchResult['receipt'] } : {}),
    ...(result.prompt && typeof result.prompt === 'object' ? { prompt: result.prompt as Record<string, unknown> } : {})
  }
}

export type AgentShowResult = {
  orcaSessionId?: string
  kind?: string
  places?: { paneKey?: string; terminalId?: string | null; worktreeId?: string; title?: string | null }[]
}

export async function agentShow(id: string): Promise<AgentShowResult> {
  const result = asRecord(await runOrcaRaw(['agent', 'show', id, '--json']))
  const places = Array.isArray(result.places) ? result.places : []
  return {
    ...(typeof result.orcaSessionId === 'string' ? { orcaSessionId: result.orcaSessionId } : {}),
    ...(typeof result.kind === 'string' ? { kind: result.kind } : {}),
    places: places.map((p) => {
      const po = asRecord(p)
      return {
        ...(typeof po.paneKey === 'string' ? { paneKey: po.paneKey } : {}),
        ...(po.terminalId === null || typeof po.terminalId === 'string' ? { terminalId: po.terminalId as string | null } : {}),
        ...(typeof po.worktreeId === 'string' ? { worktreeId: po.worktreeId } : {}),
        ...(po.title === null || typeof po.title === 'string' ? { title: po.title as string | null } : {})
      }
    })
  }
}

export type AgentReadEntry = {
  kind: string
  role?: string
  text?: string
  name?: string
  state?: string
  pending?: boolean
}

export type AgentReadResult = {
  orcaSessionId?: string
  kind?: string
  source?: string
  state?: string
  entries: AgentReadEntry[]
  limited?: boolean
}

export async function agentRead(id: string, limit = 20): Promise<AgentReadResult> {
  const result = asRecord(await runOrcaRaw(['agent', 'read', id, '--limit', String(limit), '--json']))
  const entries = Array.isArray(result.entries) ? result.entries : []
  return {
    ...(typeof result.orcaSessionId === 'string' ? { orcaSessionId: result.orcaSessionId } : {}),
    ...(typeof result.kind === 'string' ? { kind: result.kind } : {}),
    ...(typeof result.source === 'string' ? { source: result.source } : {}),
    ...(typeof result.state === 'string' ? { state: result.state } : {}),
    limited: result.limited === true,
    entries: entries.map((raw) => {
      const e = asRecord(raw)
      return {
        kind: String(e.kind ?? ''),
        ...(typeof e.role === 'string' ? { role: e.role } : {}),
        ...(typeof e.text === 'string' ? { text: e.text } : {}),
        ...(typeof e.name === 'string' ? { name: e.name } : {}),
        ...(typeof e.state === 'string' ? { state: e.state } : {}),
        ...(typeof e.pending === 'boolean' ? { pending: e.pending } : {})
      }
    })
  }
}

export async function agentSend(id: string, text: string): Promise<{ status?: string; receipt?: Record<string, unknown>; message?: string }> {
  const result = asRecord(await runOrcaRaw(['agent', 'send', id, text, '--json']))
  if (result.status === 'refused') {
    throw new OrcaCliError(String(result.message ?? 'The chat refused the message'), String(result.code ?? 'action_failed'))
  }
  return result as { status?: string; receipt?: Record<string, unknown>; message?: string }
}

export type BotChatRow = { id: string; title?: string | null; lastActivityAt?: number; home?: boolean; closed?: boolean }

export async function botChats(bot: string, all = true): Promise<BotChatRow[]> {
  const args = ['bot', 'chats', '--bot', bot]
  if (all) args.push('--all')
  args.push('--json')
  const result = asRecord(await runOrcaRaw(args))
  const chats = Array.isArray(result.chats) ? result.chats : []
  return chats.map((raw) => {
    const c = asRecord(raw)
    return {
      id: String(c.id ?? ''),
      ...(c.title === null || typeof c.title === 'string' ? { title: c.title as string | null } : {}),
      ...(typeof c.lastActivityAt === 'number' ? { lastActivityAt: c.lastActivityAt } : {}),
      ...(typeof c.home === 'boolean' ? { home: c.home } : {}),
      ...(typeof c.closed === 'boolean' ? { closed: c.closed } : {})
    }
  })
}

export type SendResult = {
  message?: { id: string }
  next?: string
  duplicate?: boolean
  [key: string]: unknown
}

export async function orchestrationSendToBot(params: {
  bot: string
  chat?: 'new' | string
  type: 'handoff' | 'question' | 'status'
  subject: string
  body?: string
  bodyFile?: string
  from?: string
}): Promise<SendResult> {
  const args = [
    'orchestration',
    'send',
    '--to',
    `bot:${params.bot}`,
    '--type',
    params.type,
    '--subject',
    params.subject
  ]
  if (params.chat) args.push('--chat', params.chat)
  if (params.from) args.push('--from', params.from)
  if (params.bodyFile) args.push('--body-file', params.bodyFile)
  else if (params.body !== undefined) args.push('--body', params.body)
  args.push('--json')
  const result = asRecord(await runOrcaRaw(args, { timeoutMs: LAUNCH_TIMEOUT_MS }))
  return result as SendResult
}

export type MailboxMessage = {
  id: string
  type?: string
  from?: string
  subject?: string
  body?: string
  payload?: Record<string, unknown>
}

/** Reads the plugin's mailbox terminal (all recent messages). */
export async function orchestrationCheck(terminal: string): Promise<MailboxMessage[]> {
  const result = asRecord(
    await runOrcaRaw(['orchestration', 'check', '--terminal', terminal, '--all', '--json'])
  )
  const messages = Array.isArray(result.messages) ? result.messages : []
  return messages.map((raw) => {
    const m = asRecord(raw)
    return {
      id: String(m.id ?? ''),
      ...(typeof m.type === 'string' ? { type: m.type } : {}),
      ...(typeof m.from === 'string' ? { from: m.from } : {}),
      ...(typeof m.subject === 'string' ? { subject: m.subject } : {}),
      ...(typeof m.body === 'string' ? { body: m.body } : {}),
      ...(m.payload && typeof m.payload === 'object' && !Array.isArray(m.payload)
        ? { payload: m.payload as Record<string, unknown> }
        : {})
    }
  })
}

export async function orchestrationSendToHandle(params: {
  handle: string
  type: 'handoff' | 'question' | 'status'
  subject: string
  body: string
}): Promise<SendResult> {
  const args = [
    'orchestration',
    'send',
    '--to',
    params.handle,
    '--type',
    params.type,
    '--subject',
    params.subject,
    '--body',
    params.body,
    '--json'
  ]
  const result = asRecord(await runOrcaRaw(args, { timeoutMs: LAUNCH_TIMEOUT_MS }))
  return result as SendResult
}

export async function botChatsOpen(chatId: string, bot: string, focus = true): Promise<unknown> {
  const args = ['bot', 'chats', 'open', chatId, '--bot', bot]
  if (focus) args.push('--focus')
  args.push('--json')
  return runOrcaRaw(args)
}

export async function terminalSwitch(handle: string): Promise<unknown> {
  return runOrcaRaw(['terminal', 'switch', '--terminal', handle, '--json'])
}

export async function terminalClose(handle: string): Promise<unknown> {
  return runOrcaRaw(['terminal', 'close', '--terminal', handle, '--json'])
}

/** Creates a terminal in a workspace through the public CLI and returns its runtime handle. */
export async function terminalCreate(worktree: string, title: string): Promise<string> {
  const result = asRecord(
    await runOrcaRaw([
      'terminal',
      'create',
      '--worktree',
      worktree,
      '--title',
      title,
      '--json'
    ])
  )
  const terminal = asRecord(result.terminal)
  const handle = typeof terminal.handle === 'string' ? terminal.handle : ''
  if (!handle) throw new OrcaCliError('terminal create returned no terminal handle')
  return handle
}
