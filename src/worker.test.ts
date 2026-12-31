import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { connect } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RUNTIME_FILE } from './helper'
import type { Task, TaskSession } from './shared/types'
import * as main from './worker'

type LooseWorker = {
  request(name: string, input?: unknown): Promise<any>
  emit(event: string, payload: unknown): Promise<void>
  command(name: string, args?: unknown): Promise<any>
  deactivate(): Promise<void>
  posts: readonly { event: string; payload?: unknown }[]
  host: ReturnType<typeof mockHost>
}

const NOW = 1_700_000_000_000

function baseHostOptions(overrides: Record<string, unknown> = {}) {
  return {
    settings: { notifyOnReview: false },
    results: {
      'project.list': { projects: [], truncated: false },
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.readContext': null,
      'editor.open': { opened: true },
      ...(overrides.results as Record<string, unknown> | undefined)
    },
    ...(overrides.storage ? { storage: overrides.storage as Record<string, any> } : {})
  }
}

function expectReject(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  return promise.then(
    () => {
      throw new Error(`expected rejection matching ${pattern}`)
    },
    (error: unknown) => {
      assert.match(String((error as Error)?.message ?? error), pattern)
    }
  )
}

function helperRequest(payload: unknown): Promise<any> {
  const runtime = JSON.parse(readFileSync(RUNTIME_FILE, 'utf8')) as {
    port: number
    token: string
  }
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: runtime.port })
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        socket.destroy()
        reject(new Error('helper test timeout'))
      }
    }, 5000)
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const nl = buffer.indexOf('\n')
      if (nl >= 0 && !settled) {
        settled = true
        clearTimeout(timer)
        const line = buffer.slice(0, nl).trim()
        socket.end()
        try {
          resolve(JSON.parse(line))
        } catch (error) {
          reject(error as Error)
        }
      }
    })
    socket.on('error', (error) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(error)
      }
    })
    socket.on('close', () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error('helper socket closed before a response'))
      }
    })
  })
}

function seedTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    title: '测试任务',
    description: '任务描述',
    executionType: 'team',
    status: 'in_progress',
    priority: 'medium',
    lockMode: 'none',
    helperToken: 'task-secret-token',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  }
}

function seedSession(overrides: Partial<TaskSession> = {}): TaskSession {
  return {
    id: 'ses-1',
    taskId: 'task-1',
    sessionId: 'sess-1',
    paneKey: 'structured-agent-session-sess-1:abc',
    kind: 'workspace_chat',
    role: 'leader',
    createdAt: NOW,
    ...overrides
  }
}

test('creates tasks and teams, validates input and keeps secrets out of snapshots', async () => {
  const host = mockHost(baseHostOptions())
  const worker = (await mountWorker(main, { host, events: ['agent.status.changed'], commands: ['taskTeam.openBoard'] })) as unknown as LooseWorker
  try {
    const empty = await worker.request('app.snapshot')
    assert.equal(empty.tasks.length, 0)
    assert.equal(empty.teams.length, 0)
    assert.equal(empty.inbox.pending, 0)

    await expectReject(
      worker.request('task.save', { title: '   ', description: 'x', executionType: 'single_bot', assignedBotName: 'test' }),
      /title/i
    )

    const teamResult = await worker.request('team.save', {
      name: '测试团队',
      leaderAgent: 'dsh',
      leaderSurface: 'chat',
      members: [{ botName: 'test', roleNote: '测试员' }]
    })
    const team = teamResult.team
    assert.equal(team.name, '测试团队')
    assert.equal(team.members[0].botName, 'test')
    await expectReject(
      worker.request('team.save', { name: '测试团队', leaderAgent: 'dsh', members: [] }),
      /already exists/i
    )

    const saved = await worker.request('task.save', {
      title: '实现登录',
      description: '完成登录页面',
      executionType: 'team',
      teamId: team.id,
      priority: 'high',
      lockMode: 'write',
      acceptanceCriteria: '页面可登录'
    })
    const task = saved.task
    assert.equal(task.status, 'pending')
    assert.equal(task.priority, 'high')
    assert.equal('helperToken' in task, false)

    const snap = await worker.request('app.snapshot')
    assert.equal(snap.tasks.length, 1)
    assert.equal(snap.inbox.pending, 1)
    assert.equal(snap.tasks[0].teamName, '测试团队')

    const updated = await worker.request('task.save', {
      id: task.id,
      title: '实现登录（改）',
      description: '完成登录页面和注册页面',
      executionType: 'team',
      teamId: team.id,
      priority: 'medium',
      lockMode: 'write'
    })
    assert.equal(updated.task.title, '实现登录（改）')

    const detail = await worker.request('task.get', { id: task.id })
    assert.equal(detail.task.id, task.id)
    assert.equal(detail.activities.length, 2)

    const comment = await worker.request('task.comment', { taskId: task.id, text: '第一条评论' })
    assert.equal(comment.comment.senderType, 'user')
    const detail2 = await worker.request('task.get', { id: task.id })
    assert.equal(detail2.comments.length, 1)

    // A team that active tasks depend on cannot be deleted.
    await expectReject(worker.request('team.delete', { id: team.id }), /used by/i)
    const cancelled = await worker.request('task.cancel', { id: task.id, reason: '不做了' })
    assert.equal(cancelled.task.status, 'cancelled')
    await worker.request('team.delete', { id: team.id })
    await worker.request('task.delete', { id: task.id })
    const finalSnap = await worker.request('app.snapshot')
    assert.equal(finalSnap.tasks.length, 0)
    assert.equal(finalSnap.teams.length, 0)
  } finally {
    await worker.deactivate()
  }
})

test('maps agent.status.changed by paneKey without auto-submitting', async () => {
  const task = seedTask({ status: 'in_progress' })
  const session = seedSession()
  const host = mockHost(
    baseHostOptions({
      storage: {
        tasks: [task],
        sessions: [session],
        activities: [],
        events: [],
        comments: [],
        teams: [],
        locks: [],
        uiState: { tab: 'tasks', view: 'board', taskId: null, teamId: null, inbox: false }
      }
    })
  )
  const worker = (await mountWorker(main, { host, events: ['agent.status.changed'] })) as unknown as LooseWorker
  try {
    const base = {
      workspaceId: 'ws-1',
      workspaceListId: 'identity:ws-1',
      paneKey: session.paneKey,
      state: 'blocked' as const,
      receivedAt: NOW + 1,
      sessionId: 'provider-session-1'
    }
    await worker.emit('agent.status.changed', base)
    let detail = await worker.request('task.get', { id: task.id })
    assert.equal(detail.task.status, 'blocked')
    assert.match(String(detail.task.blockReason), /authorization|user/i)
    assert.equal(detail.sessions[0].providerSessionId, 'provider-session-1')
    const activityCount = detail.activities.length

    // A duplicate delivery is ignored.
    await worker.emit('agent.status.changed', base)
    detail = await worker.request('task.get', { id: task.id })
    assert.equal(detail.activities.length, activityCount)

    // An unrelated pane is ignored.
    await worker.emit('agent.status.changed', { ...base, paneKey: 'other-pane', receivedAt: NOW + 2 })
    detail = await worker.request('task.get', { id: task.id })
    assert.equal(detail.task.status, 'blocked')

    await worker.emit('agent.status.changed', { ...base, state: 'working', receivedAt: NOW + 3 })
    detail = await worker.request('task.get', { id: task.id })
    assert.equal(detail.task.status, 'in_progress')

    await worker.emit('agent.status.changed', {
      ...base,
      state: 'done',
      receivedAt: NOW + 4,
      mainAgent: { state: 'done', outcome: 'success', stateStartedAt: NOW }
    })
    detail = await worker.request('task.get', { id: task.id })
    assert.equal(detail.task.status, 'in_progress', 'done must not mark the task pending_review')
    assert.ok(detail.activities.some((a: { kind: string }) => a.kind === 'session_done'))
  } finally {
    await worker.deactivate()
  }
})

test('view.open writes the marker files, keeps an existing .gitignore, and calls editor.open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'task-team-view-'))
  const host = mockHost(
    baseHostOptions({
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'folder',
              name: '测试工作区',
              project: 'Demo',
              projectId: 'proj-1',
              path: root,
              branch: null,
              hostId: 'local'
            }
          ],
          truncated: false
        }
      }
    })
  )
  const worker = (await mountWorker(main, { host })) as unknown as LooseWorker
  try {
    const opened = await worker.request('view.open', { kind: 'board' })
    assert.deepEqual(opened, {
      opened: true,
      workspaceId: 'ws-1',
      path: '.orca-task-team/Board.taskmgr.json'
    })
    assert.equal(await readFile(join(root, '.orca-task-team', 'Board.taskmgr.json'), 'utf8'), '{"board":true}\n')
    const ignorePath = join(root, '.orca-task-team', '.gitignore')
    assert.match(await readFile(ignorePath, 'utf8'), /Board\.taskmgr\.json/)
    const editorCall = host.callsOf('editor.open').at(-1)
    assert.deepEqual(editorCall, {
      workspaceId: 'ws-1',
      path: '.orca-task-team/Board.taskmgr.json'
    })

    // An existing .gitignore is never overwritten.
    await writeFile(ignorePath, 'custom\n', 'utf8')
    await worker.request('view.open', { kind: 'board' })
    assert.equal(await readFile(ignorePath, 'utf8'), 'custom\n')
  } finally {
    await worker.deactivate()
    await rm(root, { recursive: true, force: true })
  }
})

test('view.open explains why it needs a local workspace', async () => {
  const host = mockHost(baseHostOptions())
  const worker = (await mountWorker(main, { host })) as unknown as LooseWorker
  try {
    await expectReject(worker.request('view.open', { kind: 'board' }), /workspace/i)
  } finally {
    await worker.deactivate()
  }
})

test('follows the Orca locale reported by the panel', async () => {
  const host = mockHost(baseHostOptions())
  const worker = (await mountWorker(main, { host })) as unknown as LooseWorker
  try {
    await expectReject(
      worker.request('task.save', { title: '   ', description: 'x', executionType: 'single_bot', assignedBotName: 'test' }),
      /title/i
    )
    await worker.request('ui.update', { locale: 'zh-CN' })
    await expectReject(
      worker.request('task.save', { title: '   ', description: 'x', executionType: 'single_bot', assignedBotName: 'test' }),
      /任务标题不能为空/
    )
    await worker.request('ui.update', { locale: 'zh-Hant' })
    await expectReject(
      worker.request('task.save', { title: '   ', description: 'x', executionType: 'single_bot', assignedBotName: 'test' }),
      /任务标题不能为空/
    )
    await worker.request('ui.update', { locale: 'en-US' })
    await expectReject(
      worker.request('task.save', { title: '   ', description: 'x', executionType: 'single_bot', assignedBotName: 'test' }),
      /title/i
    )
  } finally {
    await worker.deactivate()
  }
})

test('helper server authenticates the task token and runs task actions', async () => {
  const task = seedTask({ status: 'in_progress' })
  const host = mockHost(
    baseHostOptions({
      storage: {
        tasks: [task],
        sessions: [],
        activities: [],
        events: [],
        comments: [],
        teams: [],
        locks: [],
        uiState: { tab: 'tasks', view: 'board', taskId: null, teamId: null, inbox: false }
      }
    })
  )
  const worker = (await mountWorker(main, { host })) as unknown as LooseWorker
  try {
    assert.equal(existsSync(RUNTIME_FILE), true)
    const runtime = JSON.parse(readFileSync(RUNTIME_FILE, 'utf8')) as { token: string }

    const status = await helperRequest({
      token: runtime.token,
      cmd: 'status',
      taskId: task.id,
      taskToken: task.helperToken
    })
    assert.equal(status.ok, true)
    assert.equal(status.result.id, task.id)

    const wrongTaskToken = await helperRequest({
      token: runtime.token,
      cmd: 'status',
      taskId: task.id,
      taskToken: 'wrong'
    })
    assert.equal(wrongTaskToken.ok, false)
    assert.match(wrongTaskToken.error, /token/i)

    const wrongIpcToken = await helperRequest({
      token: 'wrong',
      cmd: 'status',
      taskId: task.id,
      taskToken: task.helperToken
    })
    assert.equal(wrongIpcToken.ok, false)
    assert.match(wrongIpcToken.error, /authentication/i)

    const submitted = await helperRequest({
      token: runtime.token,
      cmd: 'task.submit',
      taskId: task.id,
      taskToken: task.helperToken,
      result: '完成并通过测试'
    })
    assert.equal(submitted.ok, true)
    assert.equal(submitted.result.status, 'pending_review')
    const detail = await worker.request('task.get', { id: task.id })
    assert.equal(detail.task.status, 'pending_review')
    assert.equal(detail.task.result, '完成并通过测试')
    assert.ok(detail.activities.some((a: { kind: string }) => a.kind === 'task_submitted'))

    const again = await helperRequest({
      token: runtime.token,
      cmd: 'task.submit',
      taskId: task.id,
      taskToken: task.helperToken
    })
    assert.equal(again.ok, false)

  } finally {
    await worker.deactivate()
  }
})
