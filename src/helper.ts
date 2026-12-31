// Local helper IPC: a tiny loopback TCP server the bundled Node helper (`bin/task-team.cjs`) calls
// so a leader agent can write subtasks, blocks, comments and submissions back into the worker.
// All business writes still go through the worker (single writer, official storage).
import { createServer, type Server, type Socket } from 'node:net'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { trw } from './shared/i18n'

export const RUNTIME_DIR = join(homedir(), '.orca-task-team')
export const RUNTIME_FILE = join(RUNTIME_DIR, 'runtime.json')

export type HelperRequest = {
  token?: string
  cmd?: string
  taskId?: string
  taskToken?: string
  title?: string
  description?: string
  bot?: string
  priority?: string
  status?: string
  reason?: string
  result?: string
  text?: string
  callerSession?: string
}

export type HelperResponse = { ok: true; result: unknown } | { ok: false; error: string }

export type HelperServer = {
  port: number
  runtimeFile: string
  close(): Promise<void>
}

const MAX_REQUEST_BYTES = 256 * 1024

export function helperScriptPath(): string {
  try {
    return fileURLToPath(new URL('../bin/task-team.cjs', import.meta.url))
  } catch {
    return join(process.cwd(), 'bin', 'task-team.cjs')
  }
}

function canExecute(path: string): boolean {
  try {
    accessSync(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/** Finds the `node` executable: the configured path first, then PATH (Windows .exe/.cmd shims). */
export function findNode(configured?: string): string | null {
  const pref = typeof configured === 'string' ? configured.trim() : ''
  if (pref) {
    if (isAbsolute(pref) || pref.includes('/') || pref.includes('\\')) {
      if (canExecute(pref)) return pref
    } else {
      // A bare command name: resolve it through PATH below.
    }
  }
  const names = process.platform === 'win32' ? ['node.exe', 'node.cmd', 'node.bat'] : ['node']
  const dirs = (process.env.PATH ?? '').split(delimiter).filter((d) => d.length > 0)
  if (pref && !pref.includes('/') && !pref.includes('\\')) names.unshift(pref)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  if (process.platform === 'win32') {
    for (const fallback of ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Program Files (x86)\\nodejs\\node.exe']) {
      if (existsSync(fallback)) return fallback
    }
  }
  return null
}

export async function startHelperServer(
  handle: (request: HelperRequest) => Promise<HelperResponse>
): Promise<HelperServer> {
  const ipcToken = randomBytes(24).toString('hex')
  const sockets = new Set<Socket>()

  const server: Server = createServer((socket) => {
    sockets.add(socket)
    let buffer = ''
    let answered = false
    const timer = setTimeout(() => {
      if (!answered) {
        answered = true
        safeWrite(socket, { ok: false, error: 'helper request timed out' })
        socket.end()
      }
    }, 20_000)
    socket.on('data', (chunk) => {
      if (answered) return
      buffer += chunk.toString('utf8')
      if (buffer.length > MAX_REQUEST_BYTES) {
        answered = true
        clearTimeout(timer)
        safeWrite(socket, { ok: false, error: 'helper request is too large' })
        socket.end()
        return
      }
      const nl = buffer.indexOf('\n')
      if (nl < 0) return
      const line = buffer.slice(0, nl).trim()
      answered = true
      clearTimeout(timer)
      void (async () => {
        let response: HelperResponse
        try {
          const request = JSON.parse(line) as HelperRequest
          if (typeof request !== 'object' || request === null) {
            response = { ok: false, error: 'invalid helper request' }
          } else if (request.token !== ipcToken) {
            response = { ok: false, error: 'helper authentication failed (stale token); reopen the plugin or task' }
          } else {
            response = await handle(request)
          }
        } catch (error) {
          response = {
            ok: false,
            error: error instanceof Error ? error.message : String(error ?? 'helper request failed')
          }
        }
        safeWrite(socket, response)
        socket.end()
      })()
    })
    socket.on('error', () => {
      clearTimeout(timer)
    })
    socket.on('close', () => {
      clearTimeout(timer)
      sockets.delete(socket)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  if (!port) {
    server.close()
    throw new Error(trw('无法将 helper 服务绑定到 127.0.0.1'))
  }

  mkdirSync(RUNTIME_DIR, { recursive: true })
  const descriptor = {
    port,
    token: ipcToken,
    pid: process.pid,
    startedAt: Date.now()
  }
  try {
    writeFileSync(RUNTIME_FILE, JSON.stringify(descriptor), { encoding: 'utf8', mode: 0o600 })
  } catch (error) {
    server.close()
    throw error
  }

  return {
    port,
    runtimeFile: RUNTIME_FILE,
    async close() {
      for (const socket of sockets) {
        try {
          socket.destroy()
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
      try {
        const current = existsSync(RUNTIME_FILE)
          ? (JSON.parse(readFileSync(RUNTIME_FILE, 'utf8')) as { token?: string })
          : null
        if (current?.token === ipcToken) {
          rmSync(RUNTIME_FILE, { force: true })
        }
      } catch {
        // best effort cleanup
      }
    }
  }
}

function safeWrite(socket: Socket, payload: HelperResponse): void {
  try {
    socket.write(`${JSON.stringify(payload)}\n`)
  } catch {
    // the client already went away
  }
}
