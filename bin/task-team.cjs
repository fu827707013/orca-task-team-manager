#!/usr/bin/env node
'use strict'
// Task & Team Manager helper CLI. Thin Node client (built-in modules only, no npm deps) that lets
// a leader agent write subtasks, blocks, comments and submissions back to the plugin worker over
// loopback TCP. Usage: node task-team.cjs <command> ...  (see `task-team.cjs help`).
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const RUNTIME_FILE = path.join(os.homedir(), '.orca-task-team', 'runtime.json')
const TIMEOUT_MS = 25000

function usage() {
  return [
    'Task & Team Manager helper',
    '',
    'Usage:',
    '  node task-team.cjs status --task <id> --token <token>',
    '  node task-team.cjs subtask add --task <id> --token <token> --title <title> [--description <text> | --description-file <file>] [--bot <bot name>] [--priority high|medium|low]',
    '  node task-team.cjs task update --task <id> --token <token> --status in_progress|blocked|done|pending_review [--reason <text>]',
    '  node task-team.cjs task submit --task <id> --token <token> [--result <text> | --result-file <file>]',
    '  node task-team.cjs comment add --task <id> --token <token> --text <text> | --text-file <file>',
    '  node task-team.cjs help',
    '',
    'Options:',
    '  --task <id>        Task id given in the task brief (or env TASK_TEAM_TASK).',
    '  --token <token>    Task token given in the task brief (or env TASK_TEAM_TOKEN).',
    '  --json             Print the raw JSON response.',
    '',
    'Notes:',
    '  - done can only mark a subtask; submit the main task with "task submit".',
    '  - Wrap values containing spaces or quotes in double quotes.',
    '  - For long or multi-line text write it to a file and use --result-file / --description-file / --text-file.',
    '  - The plugin worker must be running (open Task & Team Manager or start any task).'
  ].join('\n')
}

function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      let key = arg.slice(2)
      let value = 'true'
      const eq = key.indexOf('=')
      if (eq >= 0) {
        value = key.slice(eq + 1)
        key = key.slice(0, eq)
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        value = argv[i + 1]
        i++
      }
      flags[key] = value
    } else {
      positionals.push(arg)
    }
  }
  return { positionals, flags }
}

function readFileText(file, label) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(`cannot read ${label} "${file}": ${error.message}`)
  }
}

function sendRequest(payload) {
  return new Promise((resolve, reject) => {
    let runtime
    try {
      runtime = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'))
    } catch (error) {
      reject(
        new Error(
          `Task & Team Manager helper is not available (no runtime file at ${RUNTIME_FILE}). ` +
            'Open Task & Team Manager in Orca or retry after the plugin worker starts. ' +
            'You can also finish without it: report your result in your reply so the user can submit it manually.'
        )
      )
      return
    }
    if (!runtime || typeof runtime.port !== 'number' || typeof runtime.token !== 'string') {
      reject(new Error('Task & Team Manager runtime file is invalid; reopen the plugin or retry later.'))
      return
    }
    let settled = false
    let buffer = ''
    const socket = net.createConnection({ host: '127.0.0.1', port: runtime.port })
    const finish = (error, response) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.destroy()
      } catch (e) {}
      if (error) reject(error)
      else resolve(response)
    }
    const timer = setTimeout(() => {
      finish(new Error('Task & Team Manager helper request timed out. Is Orca running?'))
    }, TIMEOUT_MS)
    socket.on('connect', () => {
      socket.write(JSON.stringify(Object.assign({ token: runtime.token }, payload)) + '\n')
    })
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const nl = buffer.indexOf('\n')
      if (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        let parsed
        try {
          parsed = JSON.parse(line)
        } catch (error) {
          finish(new Error('invalid response from Task & Team Manager worker'))
          return
        }
        finish(null, parsed)
      }
    })
    socket.on('error', (error) => {
      finish(new Error(`cannot reach Task & Team Manager worker: ${error.message}`))
    })
    socket.on('close', () => {
      if (!settled) finish(new Error('Task & Team Manager worker closed the connection without a response'))
    })
  })
}

function printResult(result, raw) {
  if (raw) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    return
  }
  if (result && typeof result === 'object') {
    if (typeof result.id === 'string' && typeof result.title === 'string' && typeof result.status === 'string' && result.subtasks) {
      const lines = [
        `Task ${result.id}: ${result.title}`,
        `  status: ${result.status}`,
        `  priority: ${result.priority || 'medium'}`
      ]
      if (result.assignedBotName) lines.push(`  bot: ${result.assignedBotName}`)
      if (result.parentTaskId) lines.push(`  parent: ${result.parentTaskId}`)
      if (result.blockReason) lines.push(`  blocked: ${result.blockReason}`)
      if (result.result) lines.push(`  result: ${String(result.result).split('\n')[0].slice(0, 300)}`)
      if (Array.isArray(result.subtasks) && result.subtasks.length > 0) {
        lines.push('  subtasks:')
        for (const s of result.subtasks) {
          lines.push(`    - ${s.id} [${s.status}] ${s.title}${s.assignedBotName ? ' -> ' + s.assignedBotName : ''}`)
        }
      }
      process.stdout.write(lines.join('\n') + '\n')
      return
    }
    if (typeof result.id === 'string' && typeof result.title === 'string' && typeof result.status === 'string') {
      process.stdout.write(`OK ${result.id} [${result.status}] ${result.title}\n`)
      return
    }
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2))
  if (flags.help === 'true' || flags.h === 'true' || positionals.length === 0 || positionals[0] === 'help') {
    process.stdout.write(usage() + '\n')
    return 0
  }
  const raw = flags.json === 'true'
  const taskId = flags.task || process.env.TASK_TEAM_TASK || ''
  const taskToken = flags.token || process.env.TASK_TEAM_TOKEN || ''
  if (!taskId) throw new Error('missing --task <id>')
  if (!taskToken) throw new Error('missing --token <token>')

  let cmd = ''
  const payload = { taskId: taskId, taskToken: taskToken, callerSession: process.env.ORCA_AGENT_SESSION_ID || process.env.ORCA_TERMINAL_HANDLE || undefined }
  if (positionals[0] === 'status') {
    cmd = 'status'
  } else if (positionals[0] === 'subtask' && positionals[1] === 'add') {
    cmd = 'subtask.add'
    payload.title = flags.title || ''
    if (!payload.title) throw new Error('missing --title <title>')
    if (flags['description-file']) payload.description = readFileText(flags['description-file'], 'description file')
    else if (flags.description) payload.description = flags.description
    if (flags.bot) payload.bot = flags.bot
    if (flags.priority) payload.priority = flags.priority
  } else if (positionals[0] === 'task' && positionals[1] === 'update') {
    cmd = 'task.update'
    payload.status = flags.status || ''
    if (!payload.status) throw new Error('missing --status <in_progress|blocked|done|pending_review>')
    if (flags.reason) payload.reason = flags.reason
  } else if (positionals[0] === 'task' && positionals[1] === 'submit') {
    cmd = 'task.submit'
    if (flags['result-file']) payload.result = readFileText(flags['result-file'], 'result file')
    else if (flags.result) payload.result = flags.result
  } else if (positionals[0] === 'comment' && positionals[1] === 'add') {
    cmd = 'comment.add'
    if (flags['text-file']) payload.text = readFileText(flags['text-file'], 'text file')
    else if (flags.text) payload.text = flags.text
    if (!payload.text) throw new Error('missing --text <text> or --text-file <file>')
  } else {
    throw new Error(`unknown command: ${positionals.join(' ')} (run "task-team.cjs help")`)
  }
  payload.cmd = cmd
  const response = await sendRequest(payload)
  if (!response || response.ok !== true) {
    const message = response && typeof response.error === 'string' ? response.error : 'helper request failed'
    process.stderr.write(`task-team: ${message}\n`)
    return 1
  }
  printResult(response.result, raw)
  return 0
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    process.stderr.write(`task-team: ${error && error.message ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
)
