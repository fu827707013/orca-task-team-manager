// Data store on Orca's plugin storage (storage:own). Collections are stored as chunked JSON
// arrays: Orca caps a storage value at 256 KiB and the whole store at 5 MiB, so large lists are
// split by item (the same approach Todo Kanso uses). The worker is the only writer.
import type {
  ProcessedEvent,
  Task,
  TaskActivity,
  TaskComment,
  TaskSession,
  Team,
  UiState,
  WorkspaceLock
} from './shared/types'
import { trw } from './shared/i18n'

export type StorageLike = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  keys(): Promise<string[]>
}

export const SCHEMA_VERSION = 1
export const MAX_ACTIVITIES = 1200
export const MAX_COMMENTS = 1500
export const MAX_EVENTS = 600

const PART_BYTES = 180_000
const encoder = new TextEncoder()

export type Meta = { schemaVersion: number; createdAt: number }

export type AppData = {
  schemaVersion: number
  tasks: Task[]
  teams: Team[]
  sessions: TaskSession[]
  comments: TaskComment[]
  activities: TaskActivity[]
  events: ProcessedEvent[]
  locks: WorkspaceLock[]
  uiState: UiState
  meta: Meta
}

export const DEFAULT_UI: UiState = {
  tab: 'tasks',
  view: 'board',
  taskId: null,
  teamId: null,
  inbox: false
}

const KEYS = {
  tasks: 'tasks',
  teams: 'teams',
  sessions: 'sessions',
  comments: 'comments',
  activities: 'activities',
  events: 'events',
  locks: 'locks',
  uiState: 'uiState',
  meta: 'meta'
} as const

export type CollectionKey = 'tasks' | 'teams' | 'sessions' | 'comments' | 'activities' | 'events'

let lastGen = 0

function newGen(): string {
  const now = Math.max(Date.now(), lastGen + 1)
  lastGen = now
  return `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function isIndex(value: unknown): value is { chunked: 1; gen: string; parts: number } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return v.chunked === 1 && typeof v.gen === 'string' && !!v.gen && Number.isInteger(v.parts) && (v.parts as number) > 0
}

function itemBytes(item: unknown): number {
  return encoder.encode(JSON.stringify(item ?? null)).length
}

/** JSON-safe deep clone: drops object keys whose value is undefined (z.json() rejects them). */
export function cleanJson<T>(value: T): T {
  if (value === null || value === undefined) return null as T
  if (typeof value === 'number') return (Number.isFinite(value) ? value : null) as T
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((item) => cleanJson(item)) as unknown as T
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue
      out[key] = cleanJson(item)
    }
    return out as T
  }
  return null as T
}

/** Writes an array in parts of at most PART_BYTES, then the index, then removes old generations. */
export async function writeArray(storage: StorageLike, key: string, items: unknown[]): Promise<void> {
  const gen = newGen()
  const parts: unknown[][] = []
  let part: unknown[] = []
  let size = 2
  for (const rawItem of items) {
    const item = cleanJson(rawItem)
    const bytes = itemBytes(item)
    if (bytes + 2 > PART_BYTES) {
      throw new Error(
        trw`存储项 ${key} 单条为 ${bytes} bytes，超出单个分片上限 ${PART_BYTES} bytes。请缩短内容后重试。`
      )
    }
    if (part.length > 0 && size + bytes + 2 > PART_BYTES) {
      parts.push(part)
      part = []
      size = 2
    }
    size += bytes + (part.length > 0 ? 2 : 0)
    part.push(item)
  }
  parts.push(part)
  const partKey = (g: string, i: number) => `${key}.${g}.${i}`
  for (let i = 0; i < parts.length; i++) {
    await storage.set(partKey(gen, i), parts[i])
  }
  const index = { chunked: 1, gen, parts: parts.length }
  await storage.set(key, index)
  const prefix = `${key}.`
  const kept = `${key}.${gen}.`
  for (const other of await storage.keys()) {
    if (other.startsWith(prefix) && !other.startsWith(kept)) {
      await storage.delete(other)
    }
  }
}

async function readParts(storage: StorageLike, key: string, gen: string, parts: number): Promise<unknown[] | null> {
  const out: unknown[] = []
  for (let i = 0; i < parts; i++) {
    const part = await storage.get(`${key}.${gen}.${i}`)
    if (!Array.isArray(part)) return null
    out.push(...part)
  }
  return out
}

/** Reads an array written by writeArray. Missing data reads as []. A legacy plain array is accepted. */
export async function readArray<T>(storage: StorageLike, key: string): Promise<T[]> {
  const index = await storage.get(key)
  if (index === null || index === undefined) return []
  if (Array.isArray(index)) return index as T[]
  if (isIndex(index)) {
    const items = await readParts(storage, key, index.gen, index.parts)
    return (items ?? []) as T[]
  }
  return []
}

function normalizeUiState(value: unknown): UiState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ...DEFAULT_UI }
  const v = value as Record<string, unknown>
  const tab = v.tab === 'teams' || v.tab === 'settings' ? v.tab : 'tasks'
  const view = v.view === 'list' ? 'list' : 'board'
  return {
    tab,
    view,
    taskId: typeof v.taskId === 'string' ? v.taskId : null,
    teamId: typeof v.teamId === 'string' ? v.teamId : null,
    inbox: v.inbox === true
  }
}

export class Store {
  data: AppData = {
    schemaVersion: SCHEMA_VERSION,
    tasks: [],
    teams: [],
    sessions: [],
    comments: [],
    activities: [],
    events: [],
    locks: [],
    uiState: { ...DEFAULT_UI },
    meta: { schemaVersion: SCHEMA_VERSION, createdAt: Date.now() }
  }
  private loaded = false

  constructor(private readonly storage: StorageLike) {}

  async load(): Promise<AppData> {
    if (this.loaded) return this.data
    const storage = this.storage
    const metaRaw = (await storage.get(KEYS.meta)) as Partial<Meta> | null
    const locksRaw = (await storage.get(KEYS.locks)) as unknown
    const uiRaw = (await storage.get(KEYS.uiState)) as unknown
    const [tasks, teams, sessions, comments, activities, events] = await Promise.all([
      readArray<Task>(storage, KEYS.tasks),
      readArray<Team>(storage, KEYS.teams),
      readArray<TaskSession>(storage, KEYS.sessions),
      readArray<TaskComment>(storage, KEYS.comments),
      readArray<TaskActivity>(storage, KEYS.activities),
      readArray<ProcessedEvent>(storage, KEYS.events)
    ])
    const schemaVersion =
      typeof metaRaw?.schemaVersion === 'number' ? metaRaw.schemaVersion : SCHEMA_VERSION
    this.data = {
      schemaVersion,
      tasks: tasks.filter((t) => t && typeof t === 'object'),
      teams: teams.filter((t) => t && typeof t === 'object'),
      sessions,
      comments,
      activities,
      events,
      locks: Array.isArray(locksRaw) ? (locksRaw as WorkspaceLock[]) : [],
      uiState: normalizeUiState(uiRaw),
      meta: {
        schemaVersion,
        createdAt: typeof metaRaw?.createdAt === 'number' ? metaRaw.createdAt : Date.now()
      }
    }
    this.loaded = true
    if (!metaRaw) {
      await this.saveMeta()
    }
    return this.data
  }

  async saveMeta(): Promise<void> {
    await this.storage.set(KEYS.meta, cleanJson({ ...this.data.meta, schemaVersion: this.data.schemaVersion }))
  }

  async saveCollection(key: CollectionKey): Promise<void> {
    await writeArray(this.storage, key, this.data[key] as unknown[])
  }

  async saveTasks(): Promise<void> {
    await this.saveCollection('tasks')
  }

  async saveTeams(): Promise<void> {
    await this.saveCollection('teams')
  }

  async saveSessions(): Promise<void> {
    await this.saveCollection('sessions')
  }

  async saveComments(): Promise<void> {
    await this.saveCollection('comments')
  }

  async saveActivities(): Promise<void> {
    await this.saveCollection('activities')
  }

  async saveEvents(): Promise<void> {
    await this.saveCollection('events')
  }

  async saveLocks(): Promise<void> {
    await this.storage.set(KEYS.locks, cleanJson(this.data.locks))
  }

  async saveUiState(): Promise<void> {
    await this.storage.set(KEYS.uiState, cleanJson(this.data.uiState))
  }
}

let counter = 0

/** New unique id. */
export function newId(prefix: string): string {
  counter = (counter + 1) % 0xffff
  const rand = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0')
  return `${prefix}_${Date.now().toString(36)}${counter.toString(16).padStart(4, '0')}${rand}`
}

export function clampText(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : ''
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : JSON.stringify(error)
}
