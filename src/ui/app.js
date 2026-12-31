// Task & Team Manager — shared UI for the right-sidebar HTML panel and the full-width board editor.
// Plain ES module, no build step, no external libraries. All text is rendered with DOM APIs.

import { tr, getLanguage, setLanguage, normalizeLanguage, languageLabel } from './i18n.js'

const STATUS_LABELS = {
  get pending() { return tr('待处理') },
  get in_progress() { return tr('进行中') },
  get blocked() { return tr('阻塞中') },
  get pending_review() { return tr('待验收') },
  get done() { return tr('已完成') },
  get cancelled() { return tr('已取消') },
  get failed() { return tr('失败') }
}
const STATUS_ORDER = ['pending', 'in_progress', 'blocked', 'pending_review', 'done', 'failed', 'cancelled']
const BOARD_STATUSES = ['pending', 'in_progress', 'blocked', 'pending_review', 'done']
const INBOX_STATUSES = ['pending', 'blocked', 'pending_review']
const PRIORITY_LABELS = {
  get high() { return tr('高') },
  get medium() { return tr('中') },
  get low() { return tr('低') }
}
const EXEC_LABELS = {
  get single_bot() { return tr('单 Bot') },
  get team() { return tr('团队') }
}
const LOCK_LABELS = {
  get none() { return tr('不加锁（只读/无并行写）') },
  get write() { return tr('写锁（同工作区任务串行）') }
}
const SENDER_LABELS = {
  get user() { return tr('用户') },
  bot: 'Bot',
  leader: 'Leader',
  get plugin() { return tr('插件') }
}
const SESSION_KIND_LABELS = {
  get workspace_chat() { return tr('项目对话（chat）') },
  get workspace_terminal() { return tr('终端会话') },
  get bot_chat() { return tr('Bot 会话') }
}
const SESSION_ROLE_LABELS = {
  leader: 'Leader',
  get executor() { return tr('执行者') },
  get member() { return tr('成员') }
}
const TOAST_TONES = { success: 'green', error: 'red', warn: 'amber', info: 'blue' }

const state = {
  mode: 'panel',
  loading: true,
  loadError: null,
  snapshot: null,
  tab: 'tasks',
  tabPending: 0,
  taskView: 'board',
  viewPending: 0,
  selectedTeamId: null,
  selectedTaskId: null,
  inlineDetailOpen: false,
  detail: null,
  detailLoading: false,
  detailError: null,
  detailSeq: 0,
  snapshotSeq: 0,
  uiPending: 0,
  busy: new Set(),
  dialogOpening: false,
  helperChecking: false,
  search: '',
  statusFilter: 'all',
  projectFilter: '',
  teamFilter: '',
  detailUi: { result: '', feedbackOpen: false, feedback: '', comment: '', sessionNotice: '' },
  refs: { projects: [], workspaces: [], focusedWorkspaceId: null, bots: [], agents: [] },
  modal: null,
  toast: null,
  toastTimer: null,
  refreshTimer: null
}

let started = false
let toastSeq = 0
let activePrompt = null

// ── Tiny DOM helpers ───────────────────────────────────────────────────────

function appendChildren(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue
    if (Array.isArray(child)) appendChildren(node, child)
    else if (child instanceof Node) node.appendChild(child)
    else node.appendChild(document.createTextNode(String(child)))
  }
}

function el(tag, props, ...children) {
  const node = document.createElement(tag)
  const deferred = {}
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue
      if (key === 'class') node.className = String(value)
      else if (key === 'text') node.textContent = String(value)
      else if (key === 'dataset') Object.assign(node.dataset, value)
      else if (key === 'style' && value && typeof value === 'object') Object.assign(node.style, value)
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value)
      } else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'hidden') {
        deferred[key] = value
      } else if (value === true) node.setAttribute(key, '')
      else node.setAttribute(key, String(value))
    }
  }
  appendChildren(node, children)
  for (const [key, value] of Object.entries(deferred)) {
    if (key === 'value') node.value = value === null || value === undefined ? '' : String(value)
    else node[key] = Boolean(value)
  }
  return node
}

function errorMessage(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string' && error.message.trim()) {
    return error.message
  }
  if (typeof error === 'string' && error.trim()) return error
  return tr('未知错误')
}

async function request(name, input, opts = {}) {
  const orca = window.orca
  if (!orca || !orca.plugin || typeof orca.plugin.request !== 'function') {
    throw new Error(tr('Orca 插件 API 不可用'))
  }
  const payload = input === undefined ? {} : input
  if (opts.timeoutMs) return orca.plugin.request(name, payload, { timeoutMs: opts.timeoutMs })
  return orca.plugin.request(name, payload)
}

// ── Toast ──────────────────────────────────────────────────────────────────

function showToast(kind, text) {
  if (!text) return
  if (state.toastTimer) {
    clearTimeout(state.toastTimer)
    state.toastTimer = null
  }
  const id = ++toastSeq
  state.toast = { id, kind: kind || 'info', text: String(text) }
  renderToast()
  const delay = state.toast.kind === 'error' ? 12000 : state.toast.kind === 'warn' ? 7000 : 4500
  state.toastTimer = setTimeout(() => {
    state.toastTimer = null
    if (state.toast && state.toast.id === id) {
      state.toast = null
      renderToast()
    }
  }, delay)
}

function clearToast() {
  if (state.toastTimer) {
    clearTimeout(state.toastTimer)
    state.toastTimer = null
  }
  state.toast = null
  renderToast()
}

function renderToast() {
  const root = document.getElementById('toast-root')
  if (!root) return
  if (!state.toast) {
    root.replaceChildren()
    return
  }
  const tone = TOAST_TONES[state.toast.kind] || 'blue'
  root.replaceChildren(
    el(
      'div',
      { class: `toast tone-${tone}`, role: state.toast.kind === 'error' ? 'alert' : 'status' },
      el('span', { class: 'toast-message' }, state.toast.text),
      el('button', { type: 'button', class: 'toast-close', 'data-toast-close': '', 'aria-label': tr('关闭提示'), title: tr('关闭') }, '×')
    )
  )
}

// ── Formatting ─────────────────────────────────────────────────────────────

function fullTime(ts) {
  if (!Number.isFinite(ts)) return '—'
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString()
}

function formatShortTime(ts) {
  if (!Number.isFinite(ts)) return '—'
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  try {
    return date.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch {
    return date.toLocaleString()
  }
}

function shortId(id) {
  if (!id) return '—'
  const text = String(id)
  return text.length > 12 ? `${text.slice(0, 8)}…` : text
}

function resetDetailUi() {
  state.detailUi = { result: '', feedbackOpen: false, feedback: '', comment: '', sessionNotice: '' }
}

// ── Snapshot access ────────────────────────────────────────────────────────

function tasksList() {
  return state.snapshot && Array.isArray(state.snapshot.tasks) ? state.snapshot.tasks : []
}
function teamsList() {
  return state.snapshot && Array.isArray(state.snapshot.teams) ? state.snapshot.teams : []
}
function taskById(id) {
  return id ? tasksList().find(task => task.id === id) || null : null
}
function teamById(id) {
  return id ? teamsList().find(team => team.id === id) || null : null
}
function teamNameById(id) {
  const team = teamById(id)
  return team ? team.name : ''
}

// ── Worker requests: ui state & reference lists ────────────────────────────

async function updateUi(patch) {
  state.uiPending += 1
  try {
    return await request('ui.update', patch)
  } finally {
    if (state.uiPending > 0) state.uiPending -= 1
  }
}

async function loadWorkspaces() {
  const res = await request('workspaces.list')
  state.refs.projects = Array.isArray(res && res.projects) ? res.projects : []
  state.refs.workspaces = Array.isArray(res && res.workspaces) ? res.workspaces : []
  state.refs.focusedWorkspaceId = res && res.focusedWorkspaceId !== undefined ? res.focusedWorkspaceId : null
  return res
}

async function loadBots() {
  const res = await request('bots.list')
  state.refs.bots = Array.isArray(res && res.bots) ? res.bots : []
  return state.refs.bots
}

async function loadAgents() {
  const res = await request('agents.installed')
  state.refs.agents = Array.isArray(res && res.agents) ? res.agents : []
  return state.refs.agents
}

async function loadRefsInBackground() {
  await Promise.allSettled([loadWorkspaces(), loadBots(), loadAgents()])
  renderApp()
}

// ── Snapshot refresh ───────────────────────────────────────────────────────

async function refreshSnapshot() {
  const seq = ++state.snapshotSeq
  try {
    const snap = await request('app.snapshot')
    if (seq !== state.snapshotSeq) return
    applySnapshot(snap)
  } catch (error) {
    if (seq !== state.snapshotSeq) return
    const message = errorMessage(error)
    state.loading = false
    state.loadError = message
    showToast('error', tr`加载数据失败：${message}`)
    renderApp()
  }
}

function scheduleRefresh() {
  if (state.refreshTimer) clearTimeout(state.refreshTimer)
  state.refreshTimer = setTimeout(() => {
    state.refreshTimer = null
    void refreshSnapshot()
  }, 120)
}

function normalizeFilters() {
  if (state.projectFilter) {
    const ids = new Set(projectFilterOptions().map(o => o.value))
    if (!ids.has(state.projectFilter)) state.projectFilter = ''
  }
  if (state.teamFilter && state.teamFilter !== '__single__') {
    const ids = new Set(teamFilterOptions().map(o => o.value))
    if (!ids.has(state.teamFilter)) state.teamFilter = ''
  }
}

function applySnapshot(snap) {
  state.snapshot = snap
  state.loading = false
  state.loadError = null
  const uiState = snap.uiState || {}
  syncOrcaLocale()
  normalizeFilters()
  if (state.tabPending === 0) {
    state.tab = uiState.tab === 'teams' || uiState.tab === 'settings' ? uiState.tab : 'tasks'
  }
  if (state.viewPending === 0 && state.uiPending === 0) {
    const ui = snap.uiState || {}
    state.taskView = ui.inbox ? 'inbox' : ui.view === 'list' ? 'list' : 'board'
  }
  const teamAlive = new Set(teamsList().map(t => t.id))
  if (state.uiPending === 0) {
    const uiTeamId = snap.uiState && snap.uiState.teamId && teamAlive.has(snap.uiState.teamId) ? snap.uiState.teamId : null
    if (state.selectedTeamId && !teamAlive.has(state.selectedTeamId)) state.selectedTeamId = uiTeamId
    else if (uiTeamId) state.selectedTeamId = uiTeamId
  }
  const alive = new Set(tasksList().map(t => t.id))
  let reloadId = null
  const clearSelected = () => {
    state.selectedTaskId = null
    state.inlineDetailOpen = false
    state.detail = null
    state.detailLoading = false
    state.detailError = null
    state.detailSeq += 1
    resetDetailUi()
  }
  const uiTaskId = snap.uiState && snap.uiState.taskId && alive.has(snap.uiState.taskId) ? snap.uiState.taskId : null
  if (state.mode === 'board') {
    if (state.uiPending === 0) {
      if (uiTaskId !== state.selectedTaskId) {
        if (uiTaskId) {
          state.selectedTaskId = uiTaskId
          state.detail = null
          state.detailError = null
          state.detailLoading = true
          resetDetailUi()
          reloadId = uiTaskId
        } else {
          clearSelected()
        }
      } else if (uiTaskId) {
        reloadId = uiTaskId
      }
    } else if (state.selectedTaskId) {
      if (alive.has(state.selectedTaskId)) reloadId = state.selectedTaskId
      else clearSelected()
    }
  } else if (state.selectedTaskId) {
    if (!alive.has(state.selectedTaskId)) clearSelected()
    else if (state.inlineDetailOpen && state.uiPending === 0) reloadId = state.selectedTaskId
  }
  renderApp()
  if (reloadId) void loadDetail(reloadId)
}

// ── Task detail loading & selection ────────────────────────────────────────

async function loadDetail(id) {
  if (!id) return
  const seq = ++state.detailSeq
  const sameTask = Boolean(state.detail && state.detail.task.id === id)
  if (!sameTask) {
    state.detailLoading = true
    state.detailError = null
    renderApp()
  }
  try {
    const detail = await request('task.get', { id })
    if (seq !== state.detailSeq || state.selectedTaskId !== id) return
    state.detail = detail
    state.detailLoading = false
    state.detailError = null
  } catch (error) {
    if (seq !== state.detailSeq || state.selectedTaskId !== id) return
    state.detailLoading = false
    state.detailError = errorMessage(error)
  }
  renderApp()
}

async function selectTask(id, opts = {}) {
  if (!id) {
    closeDrawer()
    return
  }
  if (state.selectedTaskId !== id) {
    state.selectedTaskId = id
    state.detail = null
    state.detailError = null
    resetDetailUi()
  }
  if (state.mode === 'panel') state.inlineDetailOpen = opts.drawer !== false
  state.detailLoading = true
  renderApp()
  if (opts.uiSync !== false) {
    updateUi({ taskId: id, tab: 'tasks' }).catch(error => showToast('error', tr`保存选中任务失败：${errorMessage(error)}`))
  }
  await loadDetail(id)
}

function closeDrawer() {
  const hadSelection = Boolean(state.selectedTaskId)
  state.selectedTaskId = null
  state.inlineDetailOpen = false
  state.detail = null
  state.detailLoading = false
  state.detailError = null
  state.detailSeq += 1
  resetDetailUi()
  renderApp()
  if (hadSelection) {
    if (state.mode === 'board') updateUi({ taskId: null }).catch(error => showToast('error', tr`保存选中状态失败：${errorMessage(error)}`))
    else updateUi({ taskId: null }).catch(() => undefined)
  }
}

async function openTaskFromPanel(id) {
  if (state.selectedTaskId !== id) {
    state.selectedTaskId = id
    state.detail = null
    state.detailError = null
    resetDetailUi()
  }
  state.inlineDetailOpen = false
  renderApp()
  updateUi({ taskId: id, tab: 'tasks' }).catch(error => showToast('warn', tr`保存选中状态失败：${errorMessage(error)}`))
  try {
    await request('view.open', { kind: 'task', taskId: id })
  } catch (error) {
    showToast('error', tr`无法打开全宽看板：${errorMessage(error)}`)
    state.inlineDetailOpen = true
    state.detailLoading = true
    state.detailError = null
    renderApp()
    await loadDetail(id)
  }
}

// ── Render state preservation ──────────────────────────────────────────────

function captureFocus() {
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return null
  if (active.closest('#overlay-root') || active.closest('#toast-root')) return null
  if (!active.id) return null
  let selection = null
  try {
    if (typeof active.selectionStart === 'number' && typeof active.selectionEnd === 'number') {
      selection = { start: active.selectionStart, end: active.selectionEnd }
    }
  } catch {
    selection = null
  }
  return { id: active.id, selection }
}

function restoreFocus(saved) {
  if (!saved) return
  const node = document.getElementById(saved.id)
  if (!node || typeof node.focus !== 'function') return
  try {
    node.focus({ preventScroll: true })
    if (saved.selection && typeof node.setSelectionRange === 'function') {
      node.setSelectionRange(saved.selection.start, saved.selection.end)
    }
  } catch {
    // ignore
  }
}

function captureScroll() {
  const out = {}
  const board = document.querySelector('.board')
  if (board) out.boardLeft = board.scrollLeft
  const main = document.querySelector('.app-main')
  if (main) out.mainTop = main.scrollTop
  const drawerBody = document.getElementById('drawer-body')
  if (drawerBody) out.drawerTop = drawerBody.scrollTop
  const activities = document.getElementById('activity-list')
  if (activities) out.activityTop = activities.scrollTop
  return out
}

function restoreScroll(saved) {
  const set = (node, prop, value) => {
    if (node && typeof value === 'number') node[prop] = value
  }
  set(document.querySelector('.board'), 'scrollLeft', saved.boardLeft)
  set(document.querySelector('.app-main'), 'scrollTop', saved.mainTop)
  set(document.getElementById('drawer-body'), 'scrollTop', saved.drawerTop)
  set(document.getElementById('activity-list'), 'scrollTop', saved.activityTop)
}

function renderApp() {
  const app = document.getElementById('app')
  if (!app) return
  const focus = captureFocus()
  const scroll = captureScroll()
  app.className = `app mode-${state.mode} tab-${state.tab}`
  const parts = [renderHeader(), renderMain()]
  if (drawerVisible()) parts.push(...renderDrawer())
  app.replaceChildren()
  appendChildren(app, parts)
  restoreFocus(focus)
  restoreScroll(scroll)
}

// ── Header (V2 top bar + nav) ──────────────────────────────────────────────

function renderHelperBadge() {
  const helper = state.snapshot && state.snapshot.helper ? state.snapshot.helper : null
  const hasHelper = Boolean(helper)
  const available = Boolean(helper && helper.available)
  let label = tr('Helper 检测中…')
  let dotClass = 'pending'
  let title = tr('Helper 状态检测中')
  if (hasHelper) {
    label = available ? tr('Helper 可用') : tr('Helper 不可用')
    dotClass = available ? 'ok' : 'warn'
    title = available
      ? tr`Helper 可用${helper.nodePath ? tr`（Node：${helper.nodePath}）` : ''}${helper.scriptPath ? tr`\n脚本：${helper.scriptPath}` : ''}`
      : tr`Helper 不可用：${helper.issue || tr('未检测到可用的 Node 运行时')}\n点击重新检查`
  }
  if (state.helperChecking) label = tr('检查中…')
  return el(
    'button',
    {
      type: 'button',
      class: 'helper-badge',
      dataset: { action: 'helper-check' },
      disabled: state.helperChecking,
      title,
      'aria-label': tr`Helper 状态：${label}。点击重新检查`,
      'aria-busy': state.helperChecking ? 'true' : undefined
    },
    el('span', { class: `helper-dot ${dotClass}`, 'aria-hidden': 'true' }),
    el('span', { class: 'helper-text' }, label)
  )
}

function renderHeader() {
  const tasksTab = state.tab === 'tasks'
  const teamsTab = state.tab === 'teams'
  const settingsTab = state.tab === 'settings'
  return [
    el(
      'header',
      { class: 'top' },
      el(
        'div',
        { class: 'brand' },
        el('div', { class: 'logo', 'aria-hidden': 'true' }, 'O'),
        el(
          'div',
          { class: 'brand-title' },
          el('span', { class: 'brand-orca' }, 'Orca'),
          el('span', { class: 'brand-sep', 'aria-hidden': 'true' }, '/'),
          el('b', { class: 'brand-name' }, tr('任务与团队'))
        )
      ),
      el(
        'button',
        { type: 'button', class: 'btn btn-primary', dataset: { action: 'new-task' }, disabled: state.dialogOpening },
        tr('＋ 新建任务')
      )
    ),
    el(
      'nav',
      { class: 'nav', 'aria-label': tr('主导航') },
      el(
        'button',
        {
          type: 'button',
          class: `navbtn${tasksTab ? ' active' : ''}`,
          dataset: { action: 'tab', tab: 'tasks' },
          'aria-current': tasksTab ? 'page' : undefined
        },
        tr('▦ 任务')
      ),
      el(
        'button',
        {
          type: 'button',
          class: `navbtn${teamsTab ? ' active' : ''}`,
          dataset: { action: 'tab', tab: 'teams' },
          'aria-current': teamsTab ? 'page' : undefined
        },
        tr('♧ 团队')
      ),
      el(
        'button',
        {
          type: 'button',
          class: `navbtn${settingsTab ? ' active' : ''}`,
          dataset: { action: 'tab', tab: 'settings' },
          'aria-current': settingsTab ? 'page' : undefined
        },
        tr('⚙ 设置')
      ),
      el(
        'div',
        { class: 'nav-right' },
        state.mode === 'panel'
          ? el(
              'button',
              {
                type: 'button',
                class: 'btn btn-ghost btn-sm nav-action',
                dataset: { action: 'open-board' },
                disabled: state.busy.has('open-board'),
                title: tr('在编辑器标签页打开全宽看板')
              },
              state.busy.has('open-board') ? tr('打开中…') : tr('打开看板')
            )
          : null,
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-ghost btn-sm nav-action',
            dataset: { action: 'refresh-all' },
            disabled: state.busy.has('refresh-all'),
            title: tr('刷新数据')
          },
          state.busy.has('refresh-all') ? tr('刷新中…') : tr('刷新')
        ),
        renderHelperBadge(),
        el('span', { class: 'nav-note muted' }, tr('Orca 工作区'))
      )
    )
  ]
}

function setTab(tab) {
  if (tab !== 'tasks' && tab !== 'teams' && tab !== 'settings') return
  if (state.tab === tab) return
  const prev = state.tab
  state.tab = tab
  state.tabPending += 1
  const patch = { tab }
  if (tab === 'teams' && !state.selectedTeamId) {
    const firstTeam = teamsList()[0]
    if (firstTeam) {
      state.selectedTeamId = firstTeam.id
      patch.teamId = firstTeam.id
    }
  }
  renderApp()
  const main = document.querySelector('.app-main')
  if (main) main.scrollTop = 0
  updateUi(patch)
    .then(() => {
      state.tabPending = Math.max(0, state.tabPending - 1)
    })
    .catch(error => {
      state.tabPending = Math.max(0, state.tabPending - 1)
      if (state.tab === tab) {
        state.tab = prev
        showToast('error', tr`切换标签失败：${errorMessage(error)}`)
        renderApp()
      }
    })
}

function setTaskView(view) {
  if (view !== 'board' && view !== 'list' && view !== 'inbox') return
  if (state.taskView === view) return
  const prev = state.taskView
  state.taskView = view
  state.viewPending += 1
  renderApp()
  const main = document.querySelector('.app-main')
  if (main) main.scrollTop = 0
  updateUi({ view: view === 'inbox' ? 'list' : view, inbox: view === 'inbox' })
    .then(() => {
      state.viewPending = Math.max(0, state.viewPending - 1)
    })
    .catch(error => {
      state.viewPending = Math.max(0, state.viewPending - 1)
      if (state.taskView === view) {
        state.taskView = prev
        showToast('error', tr`切换视图失败：${errorMessage(error)}`)
        renderApp()
      }
    })
}

// ── Main & Tasks ───────────────────────────────────────────────────────────

function renderMain() {
  if (state.loading && !state.snapshot) {
    return el('main', { class: 'app-main' }, renderLoadingState())
  }
  if (state.loadError && !state.snapshot) {
    return el('main', { class: 'app-main' }, renderErrorState())
  }
  return el(
    'main',
    { class: 'app-main' },
    state.tab === 'teams' ? renderTeamsView() : state.tab === 'settings' ? renderSettingsView() : renderTasksView()
  )
}

function renderLoadingState() {
  return el('div', { class: 'loading-state' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), tr('加载中…'))
}

function renderErrorState() {
  return el(
    'div',
    { class: 'empty-state' },
    el('div', { class: 'empty-state-title' }, tr('加载失败')),
    el('div', { class: 'empty-state-text' }, state.loadError || tr('无法加载数据')),
    el(
      'div',
      { class: 'empty-actions' },
      el('button', { type: 'button', class: 'btn btn-primary', dataset: { action: 'refresh-all' } }, tr('重试'))
    )
  )
}

function projectFilterOptions() {
  const map = new Map()
  for (const p of state.refs.projects || []) map.set(p.id, p.name || p.id)
  for (const task of tasksList()) {
    if (task.projectId && !map.has(task.projectId)) map.set(task.projectId, task.projectName || task.projectId)
  }
  return [...map.entries()].map(([value, label]) => ({ value, label }))
}

function teamFilterOptions() {
  const map = new Map()
  for (const team of teamsList()) map.set(team.id, team.name)
  for (const task of tasksList()) {
    if (task.teamId && !map.has(task.teamId)) map.set(task.teamId, task.teamName || task.teamId)
  }
  return [...map.entries()].map(([value, label]) => ({ value, label }))
}

function hasActiveFilters() {
  return state.search.trim() !== '' || state.statusFilter !== 'all' || state.projectFilter !== '' || state.teamFilter !== ''
}

function filteredTasks() {
  const query = state.search.trim().toLowerCase()
  return tasksList().filter(task => {
    if (state.projectFilter && task.projectId !== state.projectFilter) return false
    if (state.statusFilter !== 'all' && task.status !== state.statusFilter) return false
    if (state.teamFilter === '__single__') {
      if (task.executionType !== 'single_bot') return false
    } else if (state.teamFilter && task.teamId !== state.teamFilter) return false
    if (state.taskView === 'inbox' && !INBOX_STATUSES.includes(task.status)) return false
    if (query) {
      const haystack = `${task.title || ''}\n${task.description || ''}`.toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })
}

function statCounts() {
  const filtered = filteredTasks()
  return {
    total: filtered.length,
    active: filtered.filter(task => task.status === 'in_progress').length,
    review: filtered.filter(task => task.status === 'pending_review').length
  }
}

function onSearchInput(event) {
  state.search = event.target.value
  updateStatNumbers()
  renderTaskContentOnly()
}

function renderTaskContentOnly() {
  const host = document.getElementById('task-content')
  if (!host) return
  const scroll = captureScroll()
  host.replaceChildren()
  appendChildren(host, renderTaskContent())
  restoreScroll(scroll)
}

function updateStatNumbers() {
  const counts = statCounts()
  const set = (id, value) => {
    const node = document.getElementById(id)
    if (node) node.textContent = String(value)
  }
  set('stat-total', counts.total)
  set('stat-active', counts.active)
  set('stat-review', counts.review)
}

function renderTasksPageHead() {
  return el(
    'div',
    { class: 'pagehead' },
    el(
      'div',
      { class: 'pagehead-title' },
      el('h2', null, tr('任务')),
      el('p', { class: 'muted' }, tr('集中管理任务与 Bot 执行进度'))
    ),
    el(
      'div',
      { class: 'pagehead-tools' },
      el('input', {
        id: 'task-search',
        type: 'search',
        class: 'input search-input',
        placeholder: tr('搜索标题或描述…'),
        'aria-label': tr('搜索任务'),
        value: state.search,
        onInput: onSearchInput
      }),
      el(
        'select',
        {
          id: 'filter-project',
          class: 'input',
          'aria-label': tr('按项目筛选'),
          title: tr('按项目筛选'),
          value: state.projectFilter,
          onChange: event => {
            state.projectFilter = event.target.value
            renderApp()
          }
        },
        el('option', { value: '' }, tr('全部项目')),
        projectFilterOptions().map(option => el('option', { value: option.value }, option.label))
      )
    )
  )
}

function renderStats() {
  const counts = statCounts()
  const card = (label, value, id) =>
    el('div', { class: 'panel stat' }, el('span', { class: 'muted' }, label), el('b', { id }, String(value)))
  return el(
    'div',
    { class: 'stats' },
    card(tr('全部任务'), counts.total, 'stat-total'),
    card(tr('执行中'), counts.active, 'stat-active'),
    card(tr('待验收'), counts.review, 'stat-review')
  )
}

function renderFilters() {
  const inbox = (state.snapshot && state.snapshot.inbox) || { pending: 0, active: 0, blocked: 0, pendingReview: 0, failed: 0 }
  const inboxCount = (inbox.pending || 0) + (inbox.blocked || 0) + (inbox.pendingReview || 0)
  const viewTab = (view, label) => {
    const active = state.taskView === view
    return el(
      'button',
      {
        type: 'button',
        class: `tab${active ? ' active' : ''}`,
        role: 'tab',
        'aria-selected': active ? 'true' : 'false',
        dataset: { action: 'task-view', view }
      },
      label
    )
  }
  return el(
    'div',
    { class: 'filters' },
    el(
      'div',
      { class: 'tabs', role: 'tablist', 'aria-label': tr('任务视图') },
      viewTab('board', tr('看板')),
      viewTab('list', tr('列表')),
      viewTab('inbox', tr`收件箱 · ${inboxCount}`)
    ),
    el(
      'div',
      { class: 'filter-selects' },
      el(
        'select',
        {
          id: 'filter-status',
          class: 'input',
          'aria-label': tr('按状态筛选'),
          title: tr('按状态筛选'),
          value: state.statusFilter,
          onChange: event => {
            state.statusFilter = event.target.value
            renderApp()
          }
        },
        el('option', { value: 'all' }, tr('全部状态')),
        STATUS_ORDER.map(status => el('option', { value: status }, STATUS_LABELS[status] || status))
      ),
      el(
        'select',
        {
          id: 'filter-team',
          class: 'input',
          'aria-label': tr('按团队筛选'),
          title: tr('按团队筛选'),
          value: state.teamFilter,
          onChange: event => {
            state.teamFilter = event.target.value
            renderApp()
          }
        },
        el('option', { value: '' }, tr('全部团队')),
        teamFilterOptions().map(option => el('option', { value: option.value }, option.label)),
        el('option', { value: '__single__' }, tr('单 Bot'))
      )
    )
  )
}

function renderTasksView() {
  return el(
    'section',
    { class: 'view tasks-view', id: 'tasks-view', role: 'tabpanel', 'aria-label': tr('任务') },
    renderTasksPageHead(),
    renderStats(),
    renderFilters(),
    el('div', { class: 'task-content', id: 'task-content' }, renderTaskContent())
  )
}

// ── Settings ───────────────────────────────────────────────────────────────

function applyDocumentLanguage() {
  document.documentElement.lang = getLanguage()
  document.title = state.mode === 'board' ? tr('任务与团队 · 看板') : tr('任务与团队')
}

function getOrcaLocale() {
  try {
    const orca = window.orca
    return orca && typeof orca.locale === 'string' ? orca.locale : ''
  } catch {
    return ''
  }
}

let reportedLocale = ''

/** Follow Orca's UI language (window.orca.locale) instead of keeping a plugin-specific setting. */
function syncOrcaLocale() {
  const locale = getOrcaLocale()
  const language = normalizeLanguage(locale)
  const changed = language !== getLanguage()
  setLanguage(language)
  if (changed) applyDocumentLanguage()
  if (locale && locale !== reportedLocale) {
    reportedLocale = locale
    request('ui.update', { locale }).catch(() => undefined)
  }
  return changed
}

function renderSettingsView() {
  return el(
    'section',
    { class: 'view settings-view', id: 'settings-view', role: 'tabpanel', 'aria-label': tr('设置') },
    el(
      'div',
      { class: 'pagehead' },
      el(
        'div',
        { class: 'pagehead-title' },
        el('h2', null, tr('设置')),
        el('p', { class: 'muted' }, tr('管理插件偏好设置'))
      )
    ),
    el(
      'div',
      { class: 'panel settings-panel' },
      el(
        'section',
        { class: 'settings-section' },
        el('h3', { class: 'settings-section-title' }, tr('通用')),
        el(
          'div',
          { class: 'field settings-field' },
          el('span', { class: 'field-label' }, tr('语言')),
          el('span', { class: 'settings-value' }, languageLabel(getLanguage())),
          el('span', { class: 'field-hint' }, tr('跟随 Orca 的语言设置；在 Orca 的设置中切换。'))
        )
      )
    )
  )
}

function renderTaskContent() {
  if (!state.snapshot) return []
  const all = tasksList()
  if (all.length === 0) {
    return [
      renderEmptyState({
        title: tr('还没有任务'),
        text: tr('点击右上角「＋ 新建任务」创建第一个任务，指派给 Orca Bot 或团队。'),
        actions: [{ label: tr('＋ 新建任务'), primary: true, dataset: { action: 'new-task' }, disabled: state.dialogOpening }]
      })
    ]
  }
  const filtered = filteredTasks()
  if (filtered.length === 0) {
    const actions = []
    if (hasActiveFilters()) actions.push({ label: tr('清除筛选'), dataset: { action: 'clear-filters' } })
    if (state.taskView === 'inbox') {
      actions.push({ label: tr('查看全部任务'), primary: actions.length === 0, dataset: { action: 'task-view', view: 'board' } })
    }
    const inboxEmpty = state.taskView === 'inbox' && !hasActiveFilters()
    return [
      renderEmptyState({
        title: inboxEmpty ? tr('收件箱是空的') : tr('没有匹配的任务'),
        text: inboxEmpty ? tr('当前没有待处理、阻塞或待验收的任务。') : tr('试试调整搜索关键词或筛选条件。'),
        actions
      })
    ]
  }
  return state.taskView === 'board' ? [renderBoard(filtered)] : [renderTaskList(filtered)]
}

function renderEmptyState({ title, text, actions = [] }) {
  return el(
    'div',
    { class: 'empty-state' },
    el('div', { class: 'empty-state-title' }, title),
    text ? el('div', { class: 'empty-state-text' }, text) : null,
    actions.length
      ? el(
          'div',
          { class: 'empty-actions' },
          actions.map(action =>
            el(
              'button',
              {
                type: 'button',
                class: `btn ${action.primary ? 'btn-primary' : 'btn-secondary'}`,
                dataset: action.dataset || undefined,
                disabled: Boolean(action.disabled),
                title: action.title || undefined
              },
              action.label
            )
          )
        )
      : null
  )
}

function boardStatusesFor(filtered) {
  const statuses = [...BOARD_STATUSES]
  if (filtered.some(task => task.status === 'failed')) statuses.push('failed')
  if (filtered.some(task => task.status === 'cancelled')) statuses.push('cancelled')
  return statuses
}

function taskProjectName(task) {
  return task.projectName || tr('未指定项目')
}

function taskExecutorLabel(task) {
  if (task.executionType === 'team') return `${task.teamName || teamNameById(task.teamId) || tr('团队')} · Leader`
  return task.assignedBotName || 'Bot'
}

function taskPriorityTag(task) {
  return tr`${PRIORITY_LABELS[task.priority] || task.priority}优先级`
}

function renderBoard(filtered) {
  const board = el('div', { class: 'board', 'aria-label': tr('任务看板') })
  for (const status of boardStatusesFor(filtered)) {
    const items = filtered.filter(task => task.status === status)
    const col = el(
      'div',
      { class: 'col', dataset: { status } },
      el('div', { class: 'col-head' }, `${STATUS_LABELS[status] || status} · ${items.length}`)
    )
    for (const task of items) col.append(renderTaskCard(task))
    board.append(col)
  }
  return board
}

function renderTaskList(filtered) {
  const panel = el('div', { class: 'panel list-panel' })
  panel.append(
    el(
      'div',
      { class: 'row row-head muted' },
      el('b', null, tr('任务')),
      el('b', null, tr('状态')),
      el('b', null, tr('优先级')),
      el('b', null, tr('执行者')),
      el('b', null, tr('所属团队 / 执行方式'))
    )
  )
  for (const task of filtered) {
    const selected = state.selectedTaskId === task.id
    const teamCell = task.executionType === 'team' ? task.teamName || teamNameById(task.teamId) || tr('团队') : tr('单 Bot')
    panel.append(
      el(
        'button',
        {
          type: 'button',
          class: `row row-btn${selected ? ' selected' : ''}`,
          dataset: { action: 'task-card', taskId: task.id },
          title: task.title,
          'aria-label': tr`打开任务：${task.title}`
        },
        el('div', { class: 'row-main' }, el('b', null, task.title), el('div', { class: 'muted small' }, taskProjectName(task))),
        el('div', { class: 'row-cell' }, STATUS_LABELS[task.status] || task.status),
        el('div', { class: 'row-cell' }, PRIORITY_LABELS[task.priority] || task.priority),
        el('div', { class: 'row-cell row-ellipsis' }, taskExecutorLabel(task)),
        el('div', { class: 'row-cell row-ellipsis' }, teamCell)
      )
    )
  }
  return panel
}

function renderTaskCard(task) {
  const selected = state.selectedTaskId === task.id
  return el(
    'button',
    {
      type: 'button',
      class: `task${selected ? ' selected' : ''}`,
      dataset: { action: 'task-card', taskId: task.id },
      title: task.title,
      'aria-label': tr`打开任务：${task.title}`
    },
    el('b', { class: 'task-title' }, task.title),
    el(
      'div',
      { class: 'task-tags' },
      el('span', { class: 'tag' }, STATUS_LABELS[task.status] || task.status),
      el('span', { class: 'tag' }, taskPriorityTag(task)),
      task.parentTaskId ? el('span', { class: 'tag' }, tr('子任务')) : null
    ),
    el('div', { class: 'task-project muted' }, taskProjectName(task)),
    el('div', { class: 'task-executor muted' }, taskExecutorLabel(task))
  )
}

// ── Teams ──────────────────────────────────────────────────────────────────

function renderTeamMembersInline(members) {
  const list = Array.isArray(members) ? members : []
  if (list.length === 0) return el('span', { class: 'muted small' }, tr('暂无成员'))
  const max = 6
  const shown = list.slice(0, max)
  const rest = list.length - shown.length
  return el(
    'div',
    { class: 'team-tags' },
    shown.map(member => el('span', { class: 'tag', title: member.roleNote || member.botName }, member.botName)),
    rest > 0 ? el('span', { class: 'tag' }, `+${rest}`) : null
  )
}

function teamProjectLabel(team) {
  const id = team.defaultProjectId
  if (!id) return tr('未指定')
  const row = (state.refs.projects || []).find(p => p.id === id)
  return row ? row.name || id : id
}

function teamLeaderLabel(team) {
  return [team.leaderAgent, team.leaderModel, team.leaderEffort].filter(Boolean).join(' · ') || '—'
}

function teamSurfaceLabel(team) {
  return team.leaderSurface === 'terminal' ? tr('终端（terminal）') : tr('会话优先（chat）')
}

function renderTeamCard(team, selected) {
  const description = typeof team.description === 'string' ? team.description.trim() : ''
  return el(
    'div',
    {
      class: `panel teamcard${selected ? ' selected' : ''}`,
      dataset: { action: 'team-card', teamId: team.id },
      role: 'button',
      tabindex: '0',
      'aria-pressed': selected ? 'true' : 'false',
      title: tr('查看团队详情'),
      onKeydown: event => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          event.currentTarget.click()
        }
      }
    },
    el(
      'button',
      {
        type: 'button',
        class: 'btn btn-secondary btn-sm teamcard-edit',
        dataset: { action: 'edit-team', teamId: team.id },
        title: tr('编辑团队'),
        'aria-label': tr`编辑：${team.name}`
      },
      tr('编辑')
    ),
    el('b', { class: 'teamcard-name' }, team.name),
    description ? el('p', { class: 'muted teamcard-desc' }, description) : null,
    renderTeamMembersInline(team.members),
    el('p', { class: 'muted teamcard-leader' }, tr`Leader：${teamLeaderLabel(team)}`)
  )
}

function selectTeam(id) {
  const team = teamById(id)
  if (!team || state.selectedTeamId === id) return
  state.selectedTeamId = id
  renderApp()
  updateUi({ tab: 'teams', teamId: id }).catch(error => showToast('warn', tr`保存选中团队失败：${errorMessage(error)}`))
}

function renderTeamDetail(team) {
  const members = Array.isArray(team.members) ? team.members : []
  const bots = state.refs.bots || []
  const legacyInstructions = typeof team.instructions === 'string' ? team.instructions.trim() : ''
  const memberNodes = members.map(member => {
    const bot = bots.find(b => (member.botId && b.id === member.botId) || (member.botName && b.name === member.botName))
    const specialty = bot && bot.specialty ? String(bot.specialty).trim() : ''
    return el(
      'div',
      { class: 'teamdetail-member' },
      el('span', { class: 'tag', title: member.roleNote || member.botName }, member.botName || member.botId || tr('未知 Bot')),
      specialty
        ? el('span', { class: 'muted small teamdetail-specialty', title: tr`来自 Bot 的 SOUL 简介：${specialty}` }, specialty)
        : null
    )
  })
  return el(
    'div',
    { class: 'panel teamdetail', id: 'team-detail' },
    el(
      'div',
      { class: 'teamdetail-head' },
      el('h3', null, team.name)
    ),
    el('div', { class: 'label' }, tr('Leader Agent（领队）')),
    el('p', { class: 'teamdetail-leader' }, el('b', null, team.leaderAgent || '—')),
    el(
      'p',
      { class: 'muted small' },
      tr`模型：${team.leaderModel || tr('默认')} · 推理强度：${team.leaderEffort || tr('默认')} · 会话方式：${teamSurfaceLabel(team)}`
    ),
    el('div', { class: 'label' }, tr('成员 Bot')),
    memberNodes.length ? el('div', { class: 'teamdetail-members' }, memberNodes) : el('p', { class: 'muted' }, tr('暂无成员')),
    el('div', { class: 'label' }, tr('默认项目')),
    el('p', null, teamProjectLabel(team)),
    el(
      'div',
      { class: 'flow-note' },
      el('div', { class: 'label' }, tr('协作流程')),
      el(
        'p',
        null,
        tr('内置 Leader 协作流程：分析任务、按需拆分子任务、通过 Orca 原生 Bot 请求协调成员，收集结果并通过 helper 提交验收。')
      )
    ),
    legacyInstructions
      ? el(
          'div',
          { class: 'teamdetail-legacy' },
          el('div', { class: 'label' }, tr('旧协作指令（保留）')),
          el('p', { class: 'muted small pre-wrap' }, legacyInstructions)
        )
      : null
  )
}

function renderTeamsView() {
  const list = teamsList()
  const selectedTeam = (state.selectedTeamId && teamById(state.selectedTeamId)) || list[0] || null
  return el(
    'section',
    { class: 'view teams-view', id: 'teams-view', role: 'tabpanel', 'aria-label': tr('团队') },
    el(
      'div',
      { class: 'pagehead' },
      el(
        'div',
        { class: 'pagehead-title' },
        el('h2', null, tr('团队|page')),
        el('p', { class: 'muted' }, tr('管理 Orca Bot 的团队组合'))
      ),
      el(
        'div',
        { class: 'pagehead-tools' },
        el(
          'button',
          { type: 'button', class: 'btn btn-primary', dataset: { action: 'new-team' }, disabled: state.dialogOpening },
          tr('＋ 创建团队')
        )
      )
    ),
    list.length === 0
      ? renderEmptyState({
          title: tr('还没有团队'),
          text: tr('创建一个团队，指定 Leader Agent（领队）和成员 Bot，即可在任务中一键指派协作。'),
          actions: [{ label: tr('＋ 创建团队'), primary: true, dataset: { action: 'new-team' }, disabled: state.dialogOpening }]
        })
      : el(
          'div',
          { class: 'teams-body' },
          el(
            'div',
            { class: 'teamgrid' },
            list.map(team => renderTeamCard(team, Boolean(selectedTeam && selectedTeam.id === team.id)))
          ),
          selectedTeam ? renderTeamDetail(selectedTeam) : null
        )
  )
}

// ── Task detail drawer ─────────────────────────────────────────────────────

function drawerVisible() {
  if (!state.selectedTaskId) return false
  return state.mode === 'board' || state.inlineDetailOpen
}

function renderDrawer() {
  const selectedId = state.selectedTaskId
  const detail = state.detail && state.detail.task.id === selectedId ? state.detail : null
  const task = taskById(selectedId) || (detail ? detail.task : null)
  const body = []
  if (state.detailError) {
    body.push(el('div', { class: 'inline-error tone-red' }, el('span', null, state.detailError)))
  }
  if (detail) {
    body.push(...renderDetailContent(detail))
  } else if (state.detailLoading) {
    body.push(el('div', { class: 'drawer-loading' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), tr('加载任务详情…')))
  } else if (!task) {
    body.push(el('div', { class: 'drawer-loading' }, tr('任务不存在或已删除')))
  } else if (!state.detailError) {
    body.push(el('div', { class: 'drawer-loading' }, tr('正在加载任务详情…')))
  }
  const executionTag = task
    ? task.executionType === 'team'
      ? task.teamName || teamNameById(task.teamId) || tr('团队')
      : tr('单 Bot')
    : null
  return [
    el('div', { class: 'drawerbg', dataset: { action: 'close-drawer' }, 'aria-hidden': 'true' }),
    el(
      'aside',
      { class: 'drawer', id: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('任务详情') },
      el(
        'div',
        { class: 'drawer-head' },
        el(
          'div',
          { class: 'drawer-top' },
          el('span', { class: 'muted small' }, tr`任务详情 / ${shortId(task ? task.id : selectedId)}`),
          el(
            'button',
            { type: 'button', class: 'btn drawer-close', dataset: { action: 'close-drawer' }, title: tr('关闭'), 'aria-label': tr('关闭任务详情') },
            '✕'
          )
        ),
        el('h2', { class: 'drawer-title' }, task ? task.title : tr('任务详情')),
        task
          ? el(
              'div',
              { class: 'drawer-tags' },
              el('span', { class: 'tag' }, STATUS_LABELS[task.status] || task.status),
              el('span', { class: 'tag' }, taskPriorityTag(task)),
              el('span', { class: 'tag' }, executionTag)
            )
          : null
      ),
      el('div', { class: 'drawer-body', id: 'drawer-body' }, body)
    )
  ]
}

function detailCard(title, ...children) {
  return el('section', { class: 'panel detail-card' }, el('div', { class: 'label' }, title), children)
}

function renderDetailContent(detail) {
  const task = detail.task
  const parts = [renderDetailActions(detail), renderExecutionSection(task)]
  if (task.blockReason) parts.push(renderBlockSection(task))
  parts.push(renderTextSection(tr('描述'), task.description, tr('（无描述）')))
  if (task.acceptanceCriteria && task.acceptanceCriteria.trim()) parts.push(renderTextSection(tr('验收标准'), task.acceptanceCriteria, tr('（无验收标准）')))
  if (task.result && task.result.trim()) parts.push(renderTextSection(tr('验收结果'), task.result, tr('（无验收结果）')))
  parts.push(renderSessionsSection(detail))
  if (detail.parent || (detail.subtasks && detail.subtasks.length > 0)) parts.push(renderRelationsSection(detail))
  parts.push(renderCommentsSection(detail))
  parts.push(renderActivitiesSection(detail))
  return parts
}

function renderDetailActions(detail) {
  const task = detail.task
  const id = task.id
  const d = state.detailUi
  const busyKey = key => state.busy.has(`${key}:${id}`)
  const makeBtn = (label, action, opts = {}) => {
    const busy = opts.busyKey ? busyKey(opts.busyKey) : false
    const variant = opts.variant === 'primary' ? 'btn-primary' : opts.variant === 'danger' ? 'btn-danger' : opts.variant === 'ghost' ? 'btn-ghost' : 'btn-secondary'
    return el(
      'button',
      {
        type: 'button',
        class: `btn ${variant}`,
        dataset: { action },
        disabled: Boolean(opts.disabled) || busy,
        title: opts.title || undefined,
        'aria-busy': busy ? 'true' : undefined
      },
      busy ? opts.busyLabel || `${label}…` : label
    )
  }
  const buttons = []
  const hasSubtasks = Array.isArray(detail.subtasks) && detail.subtasks.length > 0
  if (task.status === 'pending' || task.status === 'failed') {
    buttons.push(makeBtn(tr('启动任务'), 'start-task', { variant: 'primary', busyKey: 'start', busyLabel: tr('启动中…') }))
    buttons.push(makeBtn(tr('编辑'), 'edit-task'))
    buttons.push(
      makeBtn(tr('删除'), 'delete-task', {
        variant: 'danger',
        busyKey: 'delete',
        busyLabel: tr('删除中…'),
        disabled: hasSubtasks,
        title: hasSubtasks ? tr('该任务还有子任务，请先处理子任务') : tr('删除任务')
      })
    )
  } else if (task.status === 'in_progress' || task.status === 'blocked') {
    buttons.push(makeBtn(tr('提交验收'), 'submit-task', { variant: 'primary', busyKey: 'submit', busyLabel: tr('提交中…') }))
    buttons.push(makeBtn(tr('编辑'), 'edit-task'))
    buttons.push(makeBtn(tr('取消任务'), 'cancel-task', { busyKey: 'cancel', busyLabel: tr('取消中…') }))
    buttons.push(makeBtn(tr('删除'), 'delete-task', { variant: 'danger', disabled: true, title: tr('进行中或待验收的任务不能删除；请先取消或完成验收') }))
  } else if (task.status === 'pending_review') {
    buttons.push(makeBtn(tr('验收通过'), 'accept-task', { variant: 'primary', busyKey: 'accept', busyLabel: tr('处理中…') }))
    buttons.push(makeBtn(tr('退回并反馈'), 'toggle-reject', { disabled: busyKey('reject') }))
    buttons.push(makeBtn(tr('编辑'), 'edit-task'))
  } else {
    buttons.push(makeBtn(tr('编辑'), 'edit-task'))
  }
  buttons.push(el('span', { class: 'spacer' }))
  buttons.push(makeBtn(tr('刷新'), 'refresh-detail', { variant: 'ghost', busyKey: 'refresh', busyLabel: tr('刷新中…'), title: tr('刷新任务详情') }))

  const children = [el('div', { class: 'detail-actions' }, buttons)]
  if (task.status === 'in_progress' || task.status === 'blocked') {
    children.push(
      el(
        'label',
        { class: 'field' },
        el('span', { class: 'field-label' }, tr('验收结果（可选）')),
        el('textarea', {
          id: 'detail-result',
          class: 'input',
          rows: '3',
          placeholder: tr('留空时会尝试从执行会话读取结果'),
          value: d.result,
          onInput: event => {
            state.detailUi.result = event.target.value
          }
        })
      )
    )
  }
  if (task.status === 'pending_review' && d.feedbackOpen) {
    const rejectBusy = busyKey('reject')
    children.push(
      el(
        'div',
        { class: 'feedback-box' },
        el(
          'label',
          { class: 'field' },
          el('span', { class: 'field-label' }, tr('退回反馈 '), el('span', { class: 'req' }, '*')),
          el('textarea', {
            id: 'detail-feedback',
            class: 'input',
            rows: '3',
            placeholder: tr('说明未通过的原因和需要修改的内容（必填）'),
            value: d.feedback,
            onInput: event => {
              state.detailUi.feedback = event.target.value
              const confirmBtn = document.getElementById('confirm-reject-btn')
              if (confirmBtn) confirmBtn.disabled = !event.target.value.trim() || state.busy.has(`reject:${id}`)
            }
          })
        ),
        el(
          'div',
          { class: 'feedback-actions' },
          el('button', { type: 'button', class: 'btn btn-secondary', dataset: { action: 'cancel-reject' } }, tr('取消')),
          el(
            'button',
            {
              type: 'button',
              id: 'confirm-reject-btn',
              class: 'btn btn-danger',
              dataset: { action: 'confirm-reject' },
              disabled: !d.feedback.trim() || rejectBusy
            },
            rejectBusy ? tr('退回中…') : tr('确认退回')
          )
        )
      )
    )
  }
  return el('div', { class: 'panel detail-card detail-actions-card' }, children)
}

function infoBlock(label, value) {
  return el(
    'div',
    { class: 'info-block' },
    el('div', { class: 'label' }, label),
    el('div', { class: 'info-value' }, value)
  )
}

function renderExecutionSection(task) {
  const workspaceValue =
    task.workspaceName && task.workspacePath
      ? el('span', null, task.workspaceName, ' ', el('span', { class: 'mono muted' }, task.workspacePath))
      : task.workspaceName || task.workspacePath || '—'
  const blocks = [
    infoBlock(tr('执行方式'), EXEC_LABELS[task.executionType] || task.executionType),
    task.executionType === 'team'
      ? infoBlock(tr('团队'), task.teamName || teamNameById(task.teamId) || '—')
      : infoBlock(tr('执行 Bot'), task.assignedBotName || '—'),
    infoBlock(tr('项目'), task.projectName || tr('未指定项目')),
    infoBlock(tr('工作区'), workspaceValue),
    infoBlock(tr('锁模式'), LOCK_LABELS[task.lockMode] || task.lockMode),
    infoBlock(tr('创建时间'), fullTime(task.createdAt)),
    infoBlock(tr('更新时间'), fullTime(task.updatedAt))
  ]
  if (task.startedAt) blocks.push(infoBlock(tr('开始时间'), fullTime(task.startedAt)))
  if (task.submittedAt) blocks.push(infoBlock(tr('提交时间'), fullTime(task.submittedAt)))
  if (task.completedAt) blocks.push(infoBlock(tr('完成时间'), fullTime(task.completedAt)))
  return el(
    'section',
    { class: 'panel detail-card' },
    el('div', { class: 'label' }, tr('执行信息')),
    el(
      'div',
      { class: 'detail-grid' },
      blocks
    )
  )
}

function renderBlockSection(task) {
  const source = task.blockSource === 'helper' ? tr('Helper 写入') : task.blockSource === 'session' ? tr('会话状态') : tr('系统')
  return el(
    'div',
    { class: 'callout tone-amber' },
    el('div', { class: 'callout-title' }, tr`阻塞原因（来源：${source}）`),
    el('div', { class: 'pre-wrap' }, task.blockReason || '')
  )
}

function renderTextSection(title, text, emptyText) {
  const value = typeof text === 'string' ? text : ''
  const isEmpty = value.trim() === ''
  return el(
    'section',
    { class: 'detail-text-section' },
    el('div', { class: 'label' }, title),
    el('div', { class: `pre-wrap detail-text${isEmpty ? ' muted' : ''}` }, isEmpty ? emptyText || '—' : value)
  )
}

function renderSessionsSection(detail) {
  const d = state.detailUi
  const children = []
  if (d.sessionNotice) children.push(el('div', { class: 'inline-notice tone-blue' }, el('span', null, d.sessionNotice)))
  if (!detail.sessions || detail.sessions.length === 0) {
    children.push(el('div', { class: 'muted small' }, tr('暂无会话（任务启动后会出现）')))
  } else {
    children.push(
      el(
        'div',
        { class: 'session-list' },
        detail.sessions.map(session => {
          const busy = state.busy.has(`open-session:${session.id}`)
          return el(
            'div',
            { class: 'session-item' },
            el(
              'div',
              { class: 'session-head' },
              el('span', { class: 'tag' }, SESSION_KIND_LABELS[session.kind] || session.kind),
              el('span', { class: 'tag' }, SESSION_ROLE_LABELS[session.role] || session.role),
              session.agent ? el('span', { class: 'tag' }, session.agent) : null,
              el('span', { class: 'spacer' }),
              el(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-sm',
                  dataset: { action: 'open-session', sessionId: session.sessionId, sessionRowId: session.id },
                  disabled: busy,
                  title: tr('在 Orca 中打开该会话')
                },
                busy ? tr('打开中…') : tr('打开会话')
              )
            ),
            el(
              'div',
              { class: 'session-sub' },
              el('span', { class: 'mono', title: session.sessionId }, `ID ${shortId(session.sessionId)}`),
              session.state ? el('span', null, tr`状态：${session.state}`) : null,
              session.launchOutcome ? el('span', null, tr`启动：${session.launchOutcome}`) : null,
              el('span', { title: fullTime(session.createdAt) }, tr`创建于 ${formatShortTime(session.createdAt)}`)
            )
          )
        })
      )
    )
  }
  return detailCard(tr('执行会话'), children)
}

function renderRelationsSection(detail) {
  const children = []
  if (detail.parent) {
    const parent = detail.parent
    children.push(
      el(
        'div',
        { class: 'relation-row' },
        el('span', { class: 'relation-label muted' }, tr('父任务')),
        el(
          'button',
          { type: 'button', class: 'link-btn', dataset: { action: 'select-task', taskId: parent.id }, title: tr('查看父任务') },
          el('span', { class: 'link-text' }, parent.title),
          el('span', { class: 'tag' }, STATUS_LABELS[parent.status] || parent.status)
        )
      )
    )
  }
  if (detail.subtasks && detail.subtasks.length > 0) {
    children.push(el('div', { class: 'label' }, tr`子任务 · ${detail.subtasks.length} 项`))
    children.push(
      el(
        'div',
        { class: 'subtask-list' },
        detail.subtasks.map(subtask =>
          el(
            'button',
            { type: 'button', class: 'subtask-item', dataset: { action: 'select-task', taskId: subtask.id }, title: tr('查看子任务') },
            el('span', { class: 'subtask-title' }, subtask.title),
            el('span', { class: 'tag' }, STATUS_LABELS[subtask.status] || subtask.status)
          )
        )
      )
    )
  }
  return detailCard(tr('关联任务'), children)
}

function renderCommentsSection(detail) {
  const task = detail.task
  const d = state.detailUi
  const busy = state.busy.has(`comment:${task.id}`)
  const children = []
  if (!detail.comments || detail.comments.length === 0) {
    children.push(el('div', { class: 'muted small' }, tr('暂无评论')))
  } else {
    children.push(
      el(
        'div',
        { class: 'comment-list' },
        detail.comments.map(comment =>
          el(
            'div',
            { class: 'comment-item' },
            el(
              'div',
              { class: 'comment-head' },
              el('span', { class: 'tag' }, SENDER_LABELS[comment.senderType] || comment.senderType),
              comment.senderId ? el('span', { class: 'mono' }, comment.senderId) : null,
              el('span', { class: 'spacer' }),
              el('span', { title: fullTime(comment.createdAt) }, fullTime(comment.createdAt))
            ),
            el('div', { class: 'comment-content pre-wrap' }, comment.content)
          )
        )
      )
    )
  }
  children.push(
    el(
      'div',
      { class: 'comment-form' },
      el('textarea', {
        id: 'detail-comment',
        class: 'input',
        rows: '3',
        placeholder: tr('添加评论…'),
        value: d.comment,
        onInput: event => {
          state.detailUi.comment = event.target.value
          const btn = document.getElementById('comment-submit-btn')
          if (btn) btn.disabled = !event.target.value.trim() || state.busy.has(`comment:${task.id}`)
        }
      }),
      el(
        'div',
        { class: 'comment-form-actions' },
        el(
          'button',
          {
            type: 'button',
            id: 'comment-submit-btn',
            class: 'btn btn-primary btn-sm',
            dataset: { action: 'comment-submit' },
            disabled: !d.comment.trim() || busy
          },
          busy ? tr('发送中…') : tr('发布评论')
        )
      )
    )
  )
  return detailCard(tr('评论与 Bot 交接'), children)
}

function activityAvatar(activity) {
  const actor = activity.actor ? SENDER_LABELS[activity.actor] || activity.actor : ''
  const source = String(actor || activity.summary || tr('动')).trim()
  return source.charAt(0).toUpperCase() || tr('动')
}

function renderActivitiesSection(detail) {
  const activities = detail.activities || []
  const children = []
  if (activities.length === 0) {
    children.push(el('div', { class: 'muted small' }, tr('暂无活动记录')))
  } else {
    children.push(
      el(
        'div',
        { class: 'activity-list', id: 'activity-list' },
        activities.map(activity =>
          el(
            'div',
            { class: 'activity-item', title: fullTime(activity.createdAt) },
            el('span', { class: 'avatar', 'aria-hidden': 'true' }, activityAvatar(activity)),
            el(
              'div',
              { class: 'activity-main' },
              el('div', { class: 'activity-summary' }, activity.summary),
              el(
                'div',
                { class: 'muted small activity-meta' },
                [activity.actor ? SENDER_LABELS[activity.actor] || activity.actor : '', formatShortTime(activity.createdAt)]
                  .filter(Boolean)
                  .join(' · ')
              )
            )
          )
        )
      )
    )
  }
  return detailCard(tr('协作动态'), children)
}

// ── Modal helpers ──────────────────────────────────────────────────────────

function openModal(node, kind, onRequestClose) {
  state.modal = { kind, onRequestClose }
  const root = document.getElementById('overlay-root')
  if (!root) return
  root.replaceChildren(el('div', { class: 'modal-backdrop', id: 'modal-backdrop' }, node))
}

function closeModal() {
  state.modal = null
  const root = document.getElementById('overlay-root')
  if (root) root.replaceChildren()
}

// Native window.confirm / window.prompt are blocked in sandboxed frames, so confirmations and
// optional text prompts use a small in-app layer. Resolves boolean (no input) or string|null.
function askUser(opts) {
  return new Promise(resolve => {
    const inputConfig = opts && opts.input ? opts.input : null
    if (activePrompt) {
      resolve(inputConfig ? null : false)
      return
    }
    const root = document.getElementById('overlay-root')
    if (!root) {
      resolve(inputConfig ? null : false)
      return
    }
    let settled = false
    const confirmBtn = el(
      'button',
      { type: 'button', class: `btn ${opts && opts.danger ? 'btn-danger' : 'btn-primary'}`, id: 'confirm-layer-ok' },
      (opts && opts.confirmLabel) || tr('确定')
    )
    const cancelBtn = el(
      'button',
      { type: 'button', class: 'btn btn-secondary', id: 'confirm-layer-cancel' },
      (opts && opts.cancelLabel) || tr('取消')
    )
    let inputEl = null
    if (inputConfig) {
      const inputProps = {
        id: 'confirm-input',
        class: 'input',
        placeholder: inputConfig.placeholder || '',
        value: inputConfig.value || '',
        onInput: () => {
          confirmBtn.disabled = Boolean(inputConfig.required) && !inputEl.value.trim()
        }
      }
      inputEl = inputConfig.multiline
        ? el('textarea', { ...inputProps, rows: '3' })
        : el('input', { ...inputProps, type: 'text' })
      if (inputConfig.required) confirmBtn.disabled = !inputEl.value.trim()
    }
    const layer = el(
      'div',
      { class: 'confirm-layer', id: 'confirm-layer' },
      el(
        'div',
        { class: 'confirm-box', role: 'dialog', 'aria-modal': 'true', 'aria-label': (opts && opts.title) || tr('请确认') },
        el('div', { class: 'confirm-head' }, el('h3', { class: 'confirm-title' }, (opts && opts.title) || tr('请确认'))),
        (opts && opts.message) || inputConfig
          ? el(
              'div',
              { class: 'confirm-body' },
              opts && opts.message ? el('div', { class: 'confirm-message pre-wrap' }, opts.message) : null,
              inputConfig
                ? el(
                    'label',
                    { class: 'field' },
                    el('span', { class: 'field-label' }, inputConfig.label || ''),
                    inputEl
                  )
                : null
            )
          : null,
        el('div', { class: 'confirm-foot' }, cancelBtn, confirmBtn)
      )
    )
    const finish = value => {
      if (settled) return
      settled = true
      activePrompt = null
      layer.remove()
      resolve(value)
    }
    const cancel = () => finish(inputConfig ? null : false)
    const confirm = () => {
      if (confirmBtn.disabled) return
      finish(inputConfig ? inputEl.value.trim() : true)
    }
    layer.addEventListener('click', event => {
      if (event.target === layer) cancel()
    })
    cancelBtn.addEventListener('click', cancel)
    confirmBtn.addEventListener('click', confirm)
    if (inputEl) {
      inputEl.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !inputConfig.multiline) {
          event.preventDefault()
          confirm()
        }
      })
    }
    activePrompt = { cancel }
    root.append(layer)
    if (inputEl) {
      inputEl.focus()
      try {
        inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length)
      } catch {
        // ignore
      }
    } else {
      confirmBtn.focus()
    }
  })
}

// ── Task create/edit dialog ────────────────────────────────────────────────

async function openTaskDialog(taskId = null) {
  if (state.dialogOpening) return
  state.dialogOpening = true
  renderApp()
  let refWarning = ''
  try {
    const results = await Promise.allSettled([loadWorkspaces(), loadBots()])
    const failed = results.find(result => result.status === 'rejected')
    if (failed) refWarning = tr`加载项目/Bot 选项失败：${errorMessage(failed.reason)}`
  } finally {
    state.dialogOpening = false
    renderApp()
  }
  const existing = taskId ? taskById(taskId) || (state.detail && state.detail.task.id === taskId ? state.detail.task : null) : null
  if (taskId && !existing) {
    showToast('error', tr('任务不存在'))
    return
  }
  buildTaskDialog(existing, refWarning)
}

function descendantIdsOf(rootId) {
  const ids = new Set([rootId])
  let changed = true
  while (changed) {
    changed = false
    for (const task of tasksList()) {
      if (task.parentTaskId && ids.has(task.parentTaskId) && !ids.has(task.id)) {
        ids.add(task.id)
        changed = true
      }
    }
  }
  return ids
}

function buildTaskDialog(existing, refWarning) {
  const isEdit = Boolean(existing)
  const active = isEdit && (existing.status === 'in_progress' || existing.status === 'pending_review')
  const projects = state.refs.projects || []
  const workspaces = state.refs.workspaces || []
  const bots = state.refs.bots || []
  const allTeams = teamsList()
  let busy = false

  const projectRows = projects.map(p => ({ value: p.id, label: p.name || p.id }))
  if (existing && existing.projectId && !projectRows.some(o => o.value === existing.projectId)) {
    projectRows.push({ value: existing.projectId, label: tr`${existing.projectName || existing.projectId}（当前）` })
  }
  const workspaceRows = workspaces.map(w => ({ value: w.id, label: `${w.name} — ${w.path}` }))
  if (existing && existing.workspaceId && !workspaceRows.some(o => o.value === existing.workspaceId)) {
    workspaceRows.push({
      value: existing.workspaceId,
      label: tr`${existing.workspaceName || tr('当前工作区')}${existing.workspacePath ? ` — ${existing.workspacePath}` : ''}（当前）`
    })
  }
  const teamRows = allTeams.map(t => ({ value: t.id, label: t.name }))
  if (existing && existing.teamId && !teamRows.some(o => o.value === existing.teamId)) {
    teamRows.push({ value: existing.teamId, label: tr`${existing.teamName || existing.teamId}（当前）` })
  }
  const botNameMap = new Map(bots.map(b => [b.id, b.name]))
  const botRows = bots.map(b => ({ value: b.id, label: botOptionLabel(b) }))
  let initialBotId = existing && existing.assignedBotId ? existing.assignedBotId : ''
  if (!initialBotId && existing && existing.assignedBotName) {
    const byName = bots.find(b => b.name === existing.assignedBotName)
    if (byName) initialBotId = byName.id
  }
  if (existing && (existing.assignedBotId || existing.assignedBotName) && !botRows.some(o => o.value === initialBotId)) {
    const fallbackValue = initialBotId || `__current__:${existing.assignedBotName || ''}`
    initialBotId = fallbackValue
    botRows.push({ value: fallbackValue, label: tr`${existing.assignedBotName || existing.assignedBotId}（当前）` })
    botNameMap.set(fallbackValue, existing.assignedBotName || existing.assignedBotId || '')
  }
  const excluded = existing ? descendantIdsOf(existing.id) : new Set()
  const parentRows = tasksList()
    .filter(task => !excluded.has(task.id))
    .map(task => ({ value: task.id, label: tr`${task.title}（${STATUS_LABELS[task.status] || task.status}）` }))
  if (existing && existing.parentTaskId && !parentRows.some(o => o.value === existing.parentTaskId)) {
    const parent = taskById(existing.parentTaskId)
    parentRows.push({
      value: existing.parentTaskId,
      label: parent ? tr`${parent.title}（${STATUS_LABELS[parent.status] || parent.status}）` : existing.parentTaskId
    })
  }

  const initialProject = existing ? existing.projectId || '' : ''
  const initialWorkspace = existing ? existing.workspaceId || '' : ''
  const initialExec = existing && existing.executionType === 'team' ? 'team' : 'single_bot'
  const initialTeam = existing ? existing.teamId || '' : ''
  const initialPriority = existing && PRIORITY_LABELS[existing.priority] ? existing.priority : 'medium'
  const initialLock = existing && existing.lockMode === 'write' ? 'write' : 'none'
  const initialParent = existing ? existing.parentTaskId || '' : ''

  const makeSelect = (id, options, value, attrs = {}) =>
    el(
      'select',
      { id, class: 'input', value, ...attrs },
      options.map(option => el('option', { value: option.value }, option.label))
    )

  const titleInput = el('input', {
    id: 'task-title',
    type: 'text',
    class: 'input',
    maxlength: '200',
    placeholder: tr('简短描述要完成的事情'),
    value: existing ? existing.title || '' : '',
    required: true,
    'aria-required': 'true'
  })
  const descInput = el('textarea', {
    id: 'task-desc',
    class: 'input',
    rows: '5',
    maxlength: '20000',
    placeholder: tr('详细说明任务背景、范围与期望结果'),
    value: existing ? existing.description || '' : '',
    required: true,
    'aria-required': 'true'
  })
  const acInput = el('textarea', {
    id: 'task-ac',
    class: 'input',
    rows: '3',
    maxlength: '10000',
    placeholder: tr('怎样算完成？列出可验证的验收条件（可选）'),
    value: existing ? existing.acceptanceCriteria || '' : ''
  })

  const projectSelect = makeSelect('task-project', [{ value: '', label: tr('不指定') }, ...projectRows], initialProject, {
    disabled: active,
    onChange: () => {
      const projectId = projectSelect.value
      if (projectId && workspaceSelect.value) {
        const ws = workspaces.find(w => w.id === workspaceSelect.value)
        if (ws && ws.projectId && ws.projectId !== projectId) workspaceSelect.value = ''
      }
    }
  })
  const workspaceSelect = makeSelect('task-workspace', [{ value: '', label: tr('不指定') }, ...workspaceRows], initialWorkspace, {
    disabled: active,
    onChange: () => {
      if (projectSelect.value) return
      const ws = workspaces.find(w => w.id === workspaceSelect.value)
      if (ws && ws.projectId && [...projectSelect.options].some(o => o.value === ws.projectId)) {
        projectSelect.value = ws.projectId
      }
    }
  })
  const botSelect = makeSelect(
    'task-bot',
    [{ value: '', label: bots.length ? tr('选择 Bot…') : tr('未检测到 Bot') }, ...botRows],
    initialBotId,
    { disabled: active }
  )
  const teamSelect = makeSelect(
    'task-team',
    [{ value: '', label: allTeams.length ? tr('选择团队…') : tr('尚未创建团队') }, ...teamRows],
    initialTeam,
    {
      disabled: active,
      onChange: () => {
        if (isEdit || projectSelect.value) return
        const team = allTeams.find(t => t.id === teamSelect.value)
        if (team && team.defaultProjectId && [...projectSelect.options].some(o => o.value === team.defaultProjectId)) {
          projectSelect.value = team.defaultProjectId
        }
      }
    }
  )
  const prioritySelect = makeSelect(
    'task-priority',
    [
      { value: 'high', label: tr('高') },
      { value: 'medium', label: tr('中') },
      { value: 'low', label: tr('低') }
    ],
    initialPriority
  )
  const lockSelect = makeSelect(
    'task-lock',
    [
      { value: 'none', label: LOCK_LABELS.none },
      { value: 'write', label: LOCK_LABELS.write }
    ],
    initialLock
  )
  const parentSelect = makeSelect('task-parent', [{ value: '', label: tr('无（顶层任务）') }, ...parentRows], initialParent, {
    disabled: active
  })
  const startNowCheckbox = isEdit ? null : el('input', { id: 'task-start-now', type: 'checkbox', checked: true })

  const botField = el(
    'label',
    { class: 'field', id: 'field-bot' },
    el('span', { class: 'field-label' }, tr('执行 Bot '), el('span', { class: 'req' }, '*')),
    botSelect,
    bots.length === 0 ? el('span', { class: 'field-hint' }, tr('未检测到 Orca Bot，请先在 Orca 中创建 Bot。')) : null
  )
  const teamField = el(
    'label',
    { class: 'field', id: 'field-team' },
    el('span', { class: 'field-label' }, tr('团队 '), el('span', { class: 'req' }, '*')),
    teamSelect,
    allTeams.length === 0 ? el('span', { class: 'field-hint' }, tr('还没有团队，请先到「团队」标签页创建。')) : null
  )

  const errorEl = el('div', { class: 'form-error tone-red', role: 'alert', hidden: true })
  const saveBtn = el('button', { type: 'submit', class: 'btn btn-primary', id: 'task-save-btn' }, isEdit ? tr('保存修改') : tr('创建任务'))
  const cancelBtn = el('button', { type: 'button', class: 'btn btn-secondary', id: 'task-cancel-btn' }, tr('取消'))
  const closeBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': tr('关闭对话框'), title: tr('关闭') }, '×')

  function setBusy(next) {
    busy = next
    saveBtn.disabled = next
    saveBtn.textContent = next ? tr('保存中…') : isEdit ? tr('保存修改') : tr('创建任务')
    cancelBtn.disabled = next
    closeBtn.disabled = next
  }
  function showError(message) {
    errorEl.textContent = message
    errorEl.hidden = false
    try {
      errorEl.scrollIntoView({ block: 'nearest' })
    } catch {
      // ignore
    }
  }
  function clearError() {
    errorEl.hidden = true
    errorEl.textContent = ''
  }
  const requestClose = () => {
    if (!busy) closeModal()
  }
  closeBtn.addEventListener('click', requestClose)
  cancelBtn.addEventListener('click', requestClose)

  function currentExecType() {
    const checked = form.querySelector('input[name="task-exec-type"]:checked')
    return checked && checked.value === 'team' ? 'team' : 'single_bot'
  }
  function syncExecTarget() {
    const exec = currentExecType()
    botField.hidden = exec !== 'single_bot'
    teamField.hidden = exec !== 'team'
  }
  function onExecChange() {
    const exec = currentExecType()
    syncExecTarget()
    if (isEdit) return
    lockSelect.value = exec === 'team' ? 'write' : 'none'
    if (exec === 'team' && !projectSelect.value) {
      const team = allTeams.find(t => t.id === teamSelect.value)
      if (team && team.defaultProjectId && [...projectSelect.options].some(o => o.value === team.defaultProjectId)) {
        projectSelect.value = team.defaultProjectId
      }
    }
  }

  const execRadios = ['single_bot', 'team'].map(value =>
    el(
      'label',
      { class: `radio-option${active ? ' disabled' : ''}` },
      el('input', {
        type: 'radio',
        name: 'task-exec-type',
        value,
        checked: initialExec === value,
        disabled: active,
        onChange: onExecChange
      }),
      el('span', null, EXEC_LABELS[value])
    )
  )

  const form = el(
    'form',
    { class: 'modal', id: 'task-form', novalidate: 'novalidate' },
    el(
      'div',
      { class: 'modal-head' },
      el('h2', { class: 'modal-title', id: 'modal-title' }, isEdit ? tr('编辑任务') : tr('新建任务')),
      closeBtn
    ),
    el(
      'div',
      { class: 'modal-body' },
      errorEl,
      refWarning ? el('div', { class: 'inline-note tone-amber' }, refWarning) : null,
      active ? el('div', { class: 'inline-note' }, tr('任务进行中，只能修改标题、描述、验收标准、优先级和锁模式。')) : null,
      el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('标题 '), el('span', { class: 'req' }, '*')), titleInput),
      el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('描述 '), el('span', { class: 'req' }, '*')), descInput),
      el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('验收标准')), acInput),
      el(
        'div',
        { class: 'field-grid' },
        el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('项目')), projectSelect),
        el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('工作区')), workspaceSelect)
      ),
      el(
        'fieldset',
        { class: 'fieldset' },
        el('legend', null, tr('执行方式')),
        el('div', { class: 'radio-group' }, execRadios)
      ),
      el(
        'div',
        { class: 'field-grid' },
        botField,
        teamField,
        el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('优先级')), prioritySelect),
        el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('锁模式')), lockSelect)
      ),
      el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('父任务')), parentSelect),
      !isEdit
        ? el(
            'label',
            { class: 'check-field' },
            startNowCheckbox,
            el(
              'span',
              { class: 'check-field-main' },
              el('span', { class: 'check-field-title' }, tr('保存后立即启动任务')),
              el(
                'span',
                { class: 'field-hint' },
                tr('启动后会在项目工作区创建 Leader 会话（团队）或向 Bot 发请求（单 Bot），由执行者自动处理。')
              )
            )
          )
        : null
    ),
    el('div', { class: 'modal-foot' }, el('span', { class: 'spacer' }), cancelBtn, saveBtn)
  )

  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (busy) return
    clearError()
    const title = titleInput.value.trim()
    const description = descInput.value
    if (!title) {
      showError(tr('任务标题不能为空'))
      return
    }
    if (!description.trim()) {
      showError(tr('任务描述不能为空'))
      return
    }
    const execType = currentExecType()
    const input = {
      title,
      description,
      executionType: execType,
      priority: prioritySelect.value,
      lockMode: lockSelect.value
    }
    const ac = acInput.value.trim()
    if (ac) input.acceptanceCriteria = ac
    if (execType === 'team') {
      if (!teamSelect.value) {
        showError(tr('团队任务必须选择一个团队'))
        return
      }
      input.teamId = teamSelect.value
    } else {
      if (!botSelect.value) {
        showError(tr('单 Bot 任务必须选择一个 Bot'))
        return
      }
      input.assignedBotId = botSelect.value
      input.assignedBotName = botNameMap.get(botSelect.value) || ''
    }
    if (projectSelect.value) {
      const projectId = projectSelect.value
      const row = projects.find(p => p.id === projectId)
      let projectName = row ? row.name || '' : ''
      if (!projectName && existing && existing.projectId === projectId) projectName = existing.projectName || ''
      if (!projectName) projectName = (projectSelect.selectedOptions[0]?.textContent || '').replace(/（当前）$/, '')
      input.projectId = projectId
      if (projectName) input.projectName = projectName
    }
    if (workspaceSelect.value) {
      const workspaceId = workspaceSelect.value
      const row = workspaces.find(w => w.id === workspaceId)
      input.workspaceId = workspaceId
      if (row) {
        input.workspaceName = row.name
        input.workspacePath = row.path
      } else if (existing && existing.workspaceId === workspaceId) {
        if (existing.workspaceName) input.workspaceName = existing.workspaceName
        if (existing.workspacePath) input.workspacePath = existing.workspacePath
      }
    }
    if (parentSelect.value) input.parentTaskId = parentSelect.value
    if (existing) input.id = existing.id
    const startNow = Boolean(startNowCheckbox && startNowCheckbox.checked)

    setBusy(true)
    let savedTask = null
    try {
      const res = await request('task.save', input)
      savedTask = res && res.task ? res.task : null
      if (!savedTask) throw new Error(tr('保存任务失败：响应缺少任务数据'))
    } catch (error) {
      setBusy(false)
      showError(errorMessage(error))
      return
    }
    closeModal()
    showToast('success', isEdit ? tr('任务已保存') : tr('任务已创建'))
    await refreshSnapshot()
    await selectTask(savedTask.id, { drawer: true })
    if (startNow) {
      await startTaskWithBusy(savedTask.id, {
        startingMessage: tr('正在启动任务…'),
        successMessage: tr('任务已启动')
      })
    }
  })

  syncExecTarget()
  openModal(form, 'task', requestClose)
  titleInput.focus()
  try {
    titleInput.setSelectionRange(titleInput.value.length, titleInput.value.length)
  } catch {
    // ignore
  }
}

// ── Team create/edit dialog ────────────────────────────────────────────────

function botOptionLabel(bot) {
  return `${bot.name}${bot.agent ? ` · ${bot.agent}` : ''}${bot.paused ? tr('（已暂停）') : ''}`
}

function agentLabel(agent) {
  return agent.name && agent.name !== agent.id ? `${agent.name} (${agent.id})` : agent.id
}

function modelOptionLabel(model) {
  const base = model.label && model.label !== model.id ? `${model.label} (${model.id})` : model.id
  return model.isDefault ? tr`${base} · 默认` : base
}

async function openTeamDialog(teamId = null) {
  if (state.dialogOpening) return
  state.dialogOpening = true
  renderApp()
  let refWarning = ''
  let botsError = ''
  try {
    const [botsFailure, otherResults] = await Promise.all([
      loadBots().then(
        () => '',
        error => errorMessage(error)
      ),
      Promise.allSettled([loadAgents(), loadWorkspaces()])
    ])
    botsError = botsFailure
    const failedOther = otherResults.find(result => result.status === 'rejected')
    if (failedOther) refWarning = tr`加载 Leader/项目选项失败：${errorMessage(failedOther.reason)}`
  } finally {
    state.dialogOpening = false
    renderApp()
  }
  const existing = teamId ? teamById(teamId) : null
  if (teamId && !existing) {
    showToast('error', tr('团队不存在'))
    return
  }
  if (existing) {
    state.selectedTeamId = existing.id
    renderApp()
  }
  buildTeamDialog(existing, refWarning, botsError)
  if (existing) updateUi({ tab: 'teams', teamId: existing.id }).catch(() => undefined)
  else updateUi({ tab: 'teams' }).catch(() => undefined)
}

function buildTeamDialog(existing, refWarning, initialBotsError = '') {
  const isEdit = Boolean(existing)
  const agents = state.refs.agents || []
  const projects = state.refs.projects || []
  let busy = false

  const agentRows = agents.map(agent => ({ value: agent.id, label: agentLabel(agent) }))
  let initialAgent = existing && existing.leaderAgent ? existing.leaderAgent : ''
  if (initialAgent && !agentRows.some(o => o.value === initialAgent)) {
    agentRows.unshift({ value: initialAgent, label: tr`${initialAgent}（当前）` })
  }
  if (!initialAgent) {
    const fallback = agents.find(agent => agent.isDefault) || agents[0]
    initialAgent = fallback ? fallback.id : ''
  }
  const agentSelect = el(
    'select',
    { id: 'team-leader-agent', class: 'input', value: initialAgent },
    agentRows.length
      ? agentRows.map(o => el('option', { value: o.value }, o.label))
      : el('option', { value: '' }, tr('未检测到已安装 Agent'))
  )
  const surfaceSelect = el(
    'select',
    { id: 'team-leader-surface', class: 'input', value: existing && existing.leaderSurface === 'terminal' ? 'terminal' : 'chat' },
    el('option', { value: 'chat' }, tr('会话优先（chat）')),
    el('option', { value: 'terminal' }, tr('终端（terminal）'))
  )
  const modelSelect = el(
    'select',
    { id: 'team-leader-model', class: 'input', disabled: true },
    el('option', { value: '' }, initialAgent ? tr('加载模型列表…') : tr('默认模型'))
  )
  const effortSelect = el(
    'select',
    { id: 'team-leader-effort', class: 'input', disabled: true },
    el('option', { value: '' }, tr('默认'))
  )
  const modelHint = el('span', { class: 'field-hint', id: 'team-model-hint', hidden: true })

  const nameInput = el('input', {
    id: 'team-name',
    type: 'text',
    class: 'input',
    maxlength: '100',
    placeholder: tr('例如：发布准备小组'),
    value: existing ? existing.name || '' : '',
    required: true,
    'aria-required': 'true'
  })

  const projectRows = projects.map(p => ({ value: p.id, label: p.name || p.id }))
  if (existing && existing.defaultProjectId && !projectRows.some(o => o.value === existing.defaultProjectId)) {
    projectRows.push({ value: existing.defaultProjectId, label: tr`${existing.defaultProjectId}（当前）` })
  }
  const projectSelect = el(
    'select',
    { id: 'team-project', class: 'input', value: existing ? existing.defaultProjectId || '' : '' },
    el('option', { value: '' }, tr('不指定')),
    projectRows.map(o => el('option', { value: o.value }, o.label))
  )

  // Batch member picker: pick from Orca's bots; each Bot keeps its own SOUL/memory/model.
  let bots = initialBotsError ? [] : state.refs.bots || []
  let botsError = initialBotsError || ''
  let botsLoading = false
  const selectedMembers = new Map()
  const legacyMembers = new Map()
  const preservedRoleNotes = new Map()

  function botKeyOf(bot) {
    return String((bot && (bot.id || bot.name)) || '').toLowerCase()
  }
  function botEntry(bot) {
    const entry = { botId: bot.id || '', botName: bot.name || '' }
    const roleNote = preservedRoleNotes.get(botKeyOf(bot))
    if (roleNote) entry.roleNote = roleNote
    return entry
  }
  for (const member of existing && Array.isArray(existing.members) ? existing.members : []) {
    if (!member || (!member.botId && !member.botName)) continue
    const matched = bots.find(bot => (member.botId && bot.id === member.botId) || (member.botName && bot.name === member.botName))
    if (matched) {
      const key = botKeyOf(matched)
      if (member.roleNote) preservedRoleNotes.set(key, member.roleNote)
      if (selectedMembers.has(key)) continue
      selectedMembers.set(key, botEntry(matched))
    } else {
      const key = String(member.botId || member.botName).toLowerCase()
      if (legacyMembers.has(key)) continue
      const entry = { botId: member.botId || '', botName: member.botName || '' }
      if (member.roleNote) entry.roleNote = member.roleNote
      legacyMembers.set(key, entry)
      selectedMembers.set(key, entry)
    }
  }
  function reconcileMembersWithBots() {
    for (const [key, entry] of [...legacyMembers.entries()]) {
      const matched = bots.find(bot => (entry.botId && bot.id === entry.botId) || (entry.botName && bot.name === entry.botName))
      if (!matched) continue
      const wasSelected = selectedMembers.has(key)
      legacyMembers.delete(key)
      if (!wasSelected) continue
      selectedMembers.delete(key)
      const nextKey = botKeyOf(matched)
      if (entry.roleNote) preservedRoleNotes.set(nextKey, entry.roleNote)
      if (selectedMembers.has(nextKey)) continue
      selectedMembers.set(nextKey, botEntry(matched))
    }
    for (const [key, entry] of [...selectedMembers.entries()]) {
      if (legacyMembers.has(key)) continue
      const stillListed = bots.some(
        bot => botKeyOf(bot) === key || (entry.botId && bot.id === entry.botId) || (entry.botName && bot.name === entry.botName)
      )
      if (!stillListed) legacyMembers.set(key, entry)
    }
  }

  const memberSearchInput = el('input', {
    id: 'member-search',
    type: 'search',
    class: 'input member-search',
    placeholder: tr('搜索 Bot 名称 / agent / 擅长领域…'),
    'aria-label': tr('搜索成员 Bot'),
    value: ''
  })
  const memberCountEl = el('span', { class: 'members-selected-count', id: 'member-selected-count', 'aria-live': 'polite' }, tr('已选 0'))
  const selectVisibleBtn = el(
    'button',
    { type: 'button', class: 'btn btn-secondary btn-sm', id: 'member-select-visible', title: tr('全选当前筛选结果') },
    tr('全选')
  )
  const clearMembersBtn = el(
    'button',
    { type: 'button', class: 'btn btn-secondary btn-sm', id: 'member-clear', title: tr('清空全部已选成员') },
    tr('清空选择')
  )
  const botsErrorText = el('span', { class: 'members-error-text' }, '')
  const retryBotsBtn = el(
    'button',
    { type: 'button', class: 'btn btn-secondary btn-sm', id: 'team-refresh-bots' },
    tr('刷新 Bot 列表')
  )
  const botsErrorBox = el(
    'div',
    { class: 'members-error tone-red', id: 'team-bots-error', role: 'alert', hidden: true },
    botsErrorText,
    retryBotsBtn
  )
  const memberPicker = el('div', { class: 'member-picker', id: 'member-picker', role: 'group', 'aria-label': tr('成员 Bot 列表') })

  function filteredBots() {
    const query = String(memberSearchInput.value || '').trim().toLowerCase()
    return bots.filter(bot => {
      if (!query) return true
      return [bot.name, bot.agent, bot.specialty].some(value => String(value || '').toLowerCase().includes(query))
    })
  }

  function updateMemberToolbar() {
    const visible = filteredBots()
    memberCountEl.textContent = tr`已选 ${selectedMembers.size}`
    selectVisibleBtn.disabled = visible.length === 0 || visible.every(bot => selectedMembers.has(botKeyOf(bot)))
    selectVisibleBtn.title = visible.length === 0 ? tr('当前筛选结果中没有 Bot') : tr('全选当前筛选结果（不影响被筛选隐藏的已选成员）')
    clearMembersBtn.disabled = selectedMembers.size === 0
  }

  function syncBotsError() {
    botsErrorBox.hidden = !botsError
    botsErrorText.textContent = botsError ? tr`加载 Bot 列表失败：${botsError}` : ''
    retryBotsBtn.disabled = botsLoading
    retryBotsBtn.textContent = botsLoading ? tr('刷新中…') : tr('刷新 Bot 列表')
  }

  function renderMemberOption({ key, name, agent, paused, specialty, missing, checked, entry }) {
    const checkbox = el('input', { type: 'checkbox', class: 'member-check', checked })
    const badges = []
    if (missing) {
      badges.push(el('span', { class: 'badge tone-amber' }, tr('未找到')))
    } else {
      if (agent) badges.push(el('span', { class: 'badge tone-gray' }, agent))
      if (paused) badges.push(el('span', { class: 'badge tone-amber' }, tr('已暂停')))
    }
    const detailNode = missing
      ? el(
          'span',
          { class: 'member-option-specialty' },
          botsError && bots.length === 0
            ? tr('Bot 列表加载失败，暂未核对；取消勾选后保存将不再包含')
            : tr('未在 Orca Bot 列表中找到；取消勾选后保存将不再包含')
        )
      : specialty
        ? el('span', { class: 'member-option-specialty', title: tr`来自 Bot 的 SOUL 简介：${specialty}` }, tr`SOUL 简介：${specialty}`)
        : null
    const pausedNode =
      !missing && paused
        ? el('span', { class: 'member-option-note tone-amber' }, tr('已暂停：仍可勾选，启动任务前请先恢复该 Bot'))
        : null
    const row = el(
      'label',
      {
        class: `member-option${checked ? ' is-selected' : ''}${missing ? ' is-legacy' : ''}`,
        title: missing ? tr('该成员未在当前 Orca Bot 列表中找到') : undefined
      },
      checkbox,
      el(
        'span',
        { class: 'member-option-main' },
        el(
          'span',
          { class: 'member-option-head' },
          el('span', { class: 'member-option-name' }, name),
          badges
        ),
        detailNode,
        pausedNode
      )
    )
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) {
        if (!selectedMembers.has(key)) selectedMembers.set(key, entry)
      } else {
        selectedMembers.delete(key)
      }
      row.classList.toggle('is-selected', checkbox.checked)
      updateMemberToolbar()
    })
    return row
  }

  function renderMemberList() {
    const nodes = []
    if (legacyMembers.size > 0) {
      nodes.push(
        el(
          'div',
          { class: 'member-legacy-head' },
          botsError && bots.length === 0
            ? tr('已保留成员（Bot 列表加载失败，暂未核对；保存时保留勾选成员）')
            : tr('已保留成员（未在 Orca Bot 列表中找到；保存时保留勾选成员）')
        )
      )
      for (const [key, entry] of legacyMembers) {
        nodes.push(
          renderMemberOption({
            key,
            name: entry.botName || entry.botId || tr('未知 Bot'),
            missing: true,
            checked: selectedMembers.has(key),
            entry
          })
        )
      }
    }
    const visible = filteredBots()
    if (visible.length === 0) {
      if (bots.length === 0) {
        nodes.push(
          el(
            'div',
            { class: 'member-empty' },
            botsError
              ? tr('Bot 列表加载失败，暂无法选择新成员。请点击上方「刷新 Bot 列表」重试。')
              : tr('未检测到 Orca Bot。请先在 Orca 中创建 Bot，再重新打开此窗口选择成员。')
          )
        )
      } else if (String(memberSearchInput.value || '').trim()) {
        nodes.push(el('div', { class: 'member-empty' }, tr('没有匹配的 Bot，试试其他关键词。')))
      }
    }
    for (const bot of visible) {
      const key = botKeyOf(bot)
      nodes.push(
        renderMemberOption({
          key,
          name: bot.name || bot.id || tr('未命名 Bot'),
          agent: bot.agent,
          paused: Boolean(bot.paused),
          specialty: bot.specialty ? String(bot.specialty).trim() : '',
          missing: false,
          checked: selectedMembers.has(key),
          entry: botEntry(bot)
        })
      )
    }
    memberPicker.replaceChildren(...nodes)
    updateMemberToolbar()
  }

  async function refreshBotsList() {
    if (botsLoading) return
    botsLoading = true
    syncBotsError()
    try {
      await loadBots()
      bots = state.refs.bots || []
      botsError = ''
      reconcileMembersWithBots()
    } catch (error) {
      botsError = errorMessage(error)
    } finally {
      botsLoading = false
      syncBotsError()
      renderMemberList()
    }
  }

  function collectMembers() {
    const members = []
    const pushEntry = entry => {
      if (!entry || (!entry.botId && !entry.botName)) return
      const item = { botId: entry.botId || '', botName: entry.botName || '' }
      if (entry.roleNote) item.roleNote = entry.roleNote
      members.push(item)
    }
    for (const [key, entry] of legacyMembers) {
      if (selectedMembers.has(key)) pushEntry(entry)
    }
    for (const bot of bots) {
      const key = botKeyOf(bot)
      if (selectedMembers.has(key)) pushEntry(botEntry(bot))
    }
    return members
  }

  memberSearchInput.addEventListener('input', () => {
    renderMemberList()
  })
  selectVisibleBtn.addEventListener('click', () => {
    for (const bot of filteredBots()) {
      const key = botKeyOf(bot)
      if (!selectedMembers.has(key)) selectedMembers.set(key, botEntry(bot))
    }
    renderMemberList()
  })
  clearMembersBtn.addEventListener('click', () => {
    selectedMembers.clear()
    renderMemberList()
  })
  retryBotsBtn.addEventListener('click', () => {
    void refreshBotsList()
  })

  const membersBox = el(
    'div',
    { class: 'members-box', id: 'team-members-box' },
    el(
      'div',
      { class: 'members-head' },
      el('span', { class: 'members-head-title' }, tr('成员')),
      el('span', { class: 'members-sub' }, tr('从 Orca 的 Bot 中勾选可协作成员。'))
    ),
    botsErrorBox,
    el('div', { class: 'members-toolbar' }, memberSearchInput, memberCountEl),
    el(
      'div',
      { class: 'members-actions' },
      selectVisibleBtn,
      clearMembersBtn,
      el('span', { class: 'members-hint' }, tr('全选仅作用于当前筛选结果'))
    ),
    memberPicker
  )

  // Models & efforts
  let modelRows = []
  let modelRequestSeq = 0
  function populateEfforts(initialEffort) {
    const model = modelRows.find(m => m.id === modelSelect.value) || null
    const efforts = model && Array.isArray(model.efforts) ? model.efforts : []
    const desired = initialEffort || ''
    const options = [el('option', { value: '' }, tr('默认'))]
    for (const effort of efforts) options.push(el('option', { value: effort.value }, effort.label || effort.value))
    if (desired && !efforts.some(e => e.value === desired)) options.push(el('option', { value: desired }, tr`${desired}（当前）`))
    effortSelect.replaceChildren(...options)
    effortSelect.value = desired && [...effortSelect.options].some(o => o.value === desired) ? desired : ''
    effortSelect.disabled = efforts.length === 0 && !desired
  }
  async function loadModelsForAgent(agent, initialModel, initialEffort) {
    const seq = ++modelRequestSeq
    modelRows = []
    modelHint.hidden = true
    modelHint.textContent = ''
    effortSelect.replaceChildren(el('option', { value: '' }, tr('默认')))
    effortSelect.value = ''
    effortSelect.disabled = true
    if (!agent) {
      modelSelect.replaceChildren(el('option', { value: '' }, tr('默认模型')))
      modelSelect.value = ''
      modelSelect.disabled = true
      return
    }
    modelSelect.disabled = true
    modelSelect.replaceChildren(el('option', { value: '' }, tr('加载模型列表…')))
    modelSelect.value = ''
    try {
      const res = await request('agents.models', { agent })
      if (seq !== modelRequestSeq) return
      modelRows = res && Array.isArray(res.models) ? res.models : []
    } catch (error) {
      if (seq !== modelRequestSeq) return
      modelRows = []
      modelHint.textContent = tr`加载模型列表失败：${errorMessage(error)}`
      modelHint.hidden = false
    }
    if (seq !== modelRequestSeq) return
    const options = [el('option', { value: '' }, tr('默认模型'))]
    for (const model of modelRows) options.push(el('option', { value: model.id }, modelOptionLabel(model)))
    if (initialModel && !modelRows.some(m => m.id === initialModel)) {
      options.push(el('option', { value: initialModel }, tr`${initialModel}（当前）`))
    }
    modelSelect.replaceChildren(...options)
    modelSelect.disabled = false
    modelSelect.value = initialModel && [...modelSelect.options].some(o => o.value === initialModel) ? initialModel : ''
    populateEfforts(initialEffort)
  }
  agentSelect.addEventListener('change', () => {
    void loadModelsForAgent(agentSelect.value, '', '')
  })
  modelSelect.addEventListener('change', () => {
    populateEfforts('')
  })

  const errorEl = el('div', { class: 'form-error tone-red', role: 'alert', hidden: true })
  const saveBtn = el('button', { type: 'submit', class: 'btn btn-primary', id: 'team-save-btn' }, isEdit ? tr('保存') : tr('创建团队'))
  const cancelBtn = el('button', { type: 'button', class: 'btn btn-secondary' }, tr('取消'))
  const deleteBtn = isEdit
    ? el('button', { type: 'button', class: 'btn btn-danger', id: 'team-delete-btn' }, tr('删除团队'))
    : null
  const closeBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': tr('关闭对话框'), title: tr('关闭') }, '×')

  function setBusy(next) {
    busy = next
    saveBtn.disabled = next
    saveBtn.textContent = next ? tr('保存中…') : isEdit ? tr('保存') : tr('创建团队')
    cancelBtn.disabled = next
    closeBtn.disabled = next
    if (deleteBtn) deleteBtn.disabled = next
  }
  function showError(message) {
    errorEl.textContent = message
    errorEl.hidden = false
    try {
      errorEl.scrollIntoView({ block: 'nearest' })
    } catch {
      // ignore
    }
  }
  function clearError() {
    errorEl.hidden = true
    errorEl.textContent = ''
  }
  const requestClose = () => {
    if (!busy) closeModal()
  }
  closeBtn.addEventListener('click', requestClose)
  cancelBtn.addEventListener('click', requestClose)

  if (deleteBtn) {
    deleteBtn.addEventListener('click', async () => {
      if (!existing || busy) return
      const confirmed = await askUser({
        title: tr('删除团队'),
        message: tr`确定删除团队「${existing.name}」吗？此操作不可恢复。`,
        confirmLabel: tr('删除'),
        cancelLabel: tr('取消'),
        danger: true
      })
      if (!confirmed) return
      clearError()
      setBusy(true)
      try {
        await request('team.delete', { id: existing.id })
        closeModal()
        showToast('success', tr('团队已删除'))
        if (state.selectedTeamId === existing.id) state.selectedTeamId = null
        await refreshSnapshot()
        updateUi({ tab: 'teams', teamId: null }).catch(() => undefined)
      } catch (error) {
        setBusy(false)
        showError(errorMessage(error))
      }
    })
  }

  const form = el(
    'form',
    { class: 'modal', id: 'team-form', novalidate: 'novalidate' },
    el(
      'div',
      { class: 'modal-head' },
      el('h2', { class: 'modal-title' }, isEdit ? tr('编辑团队') : tr('新建团队')),
      closeBtn
    ),
    el(
      'div',
      { class: 'modal-body' },
      errorEl,
      refWarning ? el('div', { class: 'inline-note tone-amber' }, refWarning) : null,
      el(
        'div',
        { class: 'inline-note' },
        tr('团队只保存 Leader 与成员关系；成员 Bot 的 SOUL / 记忆 / 模型保持不变；Leader 会按内置流程自动拆解、协调成员并提交验收。')
      ),
      el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('团队名称 '), el('span', { class: 'req' }, '*')), nameInput),
      el(
        'div',
        { class: 'field-grid' },
        el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('Leader Agent（领队） '), el('span', { class: 'req' }, '*')), agentSelect),
        el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('Leader 会话方式')), surfaceSelect)
      ),
      el(
        'div',
        { class: 'field-grid' },
        el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('Leader 模型')), modelSelect, modelHint),
        el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('推理强度')), effortSelect)
      ),
      el('label', { class: 'field' }, el('span', { class: 'field-label' }, tr('默认项目')), projectSelect),
      membersBox
    ),
    el('div', { class: 'modal-foot' }, deleteBtn, el('span', { class: 'spacer' }), cancelBtn, saveBtn)
  )

  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (busy) return
    clearError()
    const name = nameInput.value.trim()
    if (!name) {
      showError(tr('团队名称不能为空'))
      return
    }
    const leaderAgent = agentSelect.value
    if (!leaderAgent) {
      showError(tr('请选择 Leader Agent（领队）'))
      return
    }
    const members = collectMembers()
    const input = {
      name,
      leaderAgent,
      leaderModel: modelSelect.value || null,
      leaderEffort: effortSelect.value || null,
      leaderSurface: surfaceSelect.value === 'terminal' ? 'terminal' : 'chat',
      defaultProjectId: projectSelect.value || null,
      members
    }
    if (existing) input.id = existing.id
    setBusy(true)
    try {
      const res = await request('team.save', input)
      closeModal()
      showToast('success', isEdit ? tr('团队已保存') : tr('团队已创建'))
      state.selectedTeamId = res.team.id
      updateUi({ tab: 'teams', teamId: res.team.id }).catch(() => undefined)
      await refreshSnapshot()
    } catch (error) {
      setBusy(false)
      showError(errorMessage(error))
    }
  })

  renderMemberList()
  syncBotsError()
  openModal(form, 'team', requestClose)
  nameInput.focus()
  try {
    nameInput.setSelectionRange(nameInput.value.length, nameInput.value.length)
  } catch {
    // ignore
  }
  void loadModelsForAgent(initialAgent, existing ? existing.leaderModel || '' : '', existing ? existing.leaderEffort || '' : '')
}

// ── Task actions ───────────────────────────────────────────────────────────

function currentDetail() {
  if (!state.detail || !state.selectedTaskId) return null
  return state.detail.task.id === state.selectedTaskId ? state.detail : null
}

async function runTaskAction(key, taskId, fn, opts = {}) {
  const busyKey = `${key}:${taskId}`
  if (state.busy.has(busyKey)) return
  state.busy.add(busyKey)
  renderApp()
  try {
    await fn()
    if (opts.onSuccess) opts.onSuccess()
    if (opts.successMessage) showToast('success', opts.successMessage)
  } catch (error) {
    showToast('error', errorMessage(error))
  } finally {
    state.busy.delete(busyKey)
    await refreshSnapshot()
  }
}

async function startTaskWithBusy(id, opts = {}) {
  const busyKey = `start:${id}`
  if (state.busy.has(busyKey)) return false
  state.busy.add(busyKey)
  if (opts.startingMessage) showToast('info', opts.startingMessage)
  renderApp()
  try {
    await request('task.start', { id }, { timeoutMs: 130000 })
    if (opts.successMessage) showToast('success', opts.successMessage)
    return true
  } catch (error) {
    showToast('error', tr`启动任务失败：${errorMessage(error)}`)
    return false
  } finally {
    state.busy.delete(busyKey)
    await refreshSnapshot()
  }
}

async function doStartTask() {
  const detail = currentDetail()
  if (!detail) return
  await startTaskWithBusy(detail.task.id, {
    startingMessage: tr('正在启动任务…'),
    successMessage: tr('任务已启动')
  })
}

async function doSubmitTask() {
  const detail = currentDetail()
  if (!detail) return
  const id = detail.task.id
  const input = { id }
  const result = state.detailUi.result.trim()
  if (result) input.result = result
  await runTaskAction('submit', id, () => request('task.submit', input), {
    successMessage: tr('已提交验收'),
    onSuccess: () => {
      state.detailUi.result = ''
    }
  })
}

async function doAcceptTask() {
  const detail = currentDetail()
  if (!detail) return
  const task = detail.task
  const id = task.id
  const comment = await askUser({
    title: tr('验收通过'),
    message: tr`确定通过任务「${task.title}」的验收吗？`,
    input: { label: tr('验收说明（可选）'), placeholder: tr('可填写验收备注（可选）') },
    confirmLabel: tr('验收通过'),
    cancelLabel: tr('取消')
  })
  if (comment === null) return
  const input = { id }
  if (comment) input.comment = comment
  await runTaskAction('accept', id, () => request('task.accept', input), {
    successMessage: tr('验收通过，任务已完成')
  })
}

async function doCancelTask() {
  const detail = currentDetail()
  if (!detail) return
  const task = detail.task
  const id = task.id
  const reason = await askUser({
    title: tr('取消任务'),
    message: tr`确定取消任务「${task.title}」吗？`,
    input: { label: tr('取消原因（可选）'), placeholder: tr('可选：说明取消原因') },
    confirmLabel: tr('取消任务'),
    cancelLabel: tr('返回'),
    danger: true
  })
  if (reason === null) return
  const input = { id }
  if (reason) input.reason = reason
  await runTaskAction('cancel', id, () => request('task.cancel', input), {
    successMessage: tr('任务已取消')
  })
}

async function doDeleteTask() {
  const detail = currentDetail()
  if (!detail) return
  const task = detail.task
  if (detail.subtasks && detail.subtasks.length > 0) {
    showToast('error', tr('该任务还有子任务，请先处理子任务'))
    return
  }
  if (task.status === 'in_progress' || task.status === 'pending_review') {
    showToast('error', tr('进行中或待验收的任务不能删除；请先取消或完成验收'))
    return
  }
  const confirmed = await askUser({
    title: tr('删除任务'),
    message: tr`确定删除任务「${task.title}」吗？此操作不可恢复。`,
    confirmLabel: tr('删除'),
    cancelLabel: tr('取消'),
    danger: true
  })
  if (!confirmed) return
  await runTaskAction('delete', task.id, () => request('task.delete', { id: task.id }), {
    successMessage: tr('任务已删除'),
    onSuccess: () => {
      state.selectedTaskId = null
      state.inlineDetailOpen = false
      state.detail = null
      state.detailError = null
      state.detailLoading = false
      state.detailSeq += 1
      resetDetailUi()
      updateUi({ taskId: null }).catch(() => undefined)
    }
  })
}

function toggleRejectFeedback() {
  state.detailUi.feedbackOpen = true
  renderApp()
  const box = document.getElementById('detail-feedback')
  if (box) box.focus()
}

function cancelRejectFeedback() {
  state.detailUi.feedbackOpen = false
  state.detailUi.feedback = ''
  renderApp()
}

async function doRejectTask() {
  const detail = currentDetail()
  if (!detail) return
  const id = detail.task.id
  const feedback = state.detailUi.feedback.trim()
  if (!feedback) {
    showToast('error', tr('请填写退回反馈'))
    return
  }
  await runTaskAction('reject', id, () => request('task.reject', { id, feedback }, { timeoutMs: 60000 }), {
    successMessage: tr('已退回并发送反馈'),
    onSuccess: () => {
      state.detailUi.feedbackOpen = false
      state.detailUi.feedback = ''
    }
  })
}

async function doAddComment() {
  const detail = currentDetail()
  if (!detail) return
  const id = detail.task.id
  const text = state.detailUi.comment.trim()
  if (!text) {
    showToast('error', tr('评论内容不能为空'))
    return
  }
  await runTaskAction('comment', id, () => request('task.comment', { taskId: id, text }), {
    successMessage: tr('评论已添加'),
    onSuccess: () => {
      state.detailUi.comment = ''
    }
  })
}

async function doOpenSession(sessionId, rowId) {
  const taskId = state.selectedTaskId
  if (!taskId) return
  const busyKey = `open-session:${rowId || sessionId}`
  if (state.busy.has(busyKey)) return
  state.busy.add(busyKey)
  renderApp()
  try {
    const res = await request('task.openSession', { taskId, sessionId }, { timeoutMs: 60000 })
    const message = (res && res.message) || (res && res.opened ? tr('已打开会话') : tr('未能打开会话'))
    state.detailUi.sessionNotice = message
    showToast(res && res.opened ? 'success' : 'warn', message)
  } catch (error) {
    const message = tr`打开会话失败：${errorMessage(error)}`
    state.detailUi.sessionNotice = message
    showToast('error', message)
  } finally {
    state.busy.delete(busyKey)
    renderApp()
  }
}

async function refreshDetail() {
  const id = state.selectedTaskId
  if (!id) return
  const busyKey = `refresh:${id}`
  if (state.busy.has(busyKey)) return
  state.busy.add(busyKey)
  renderApp()
  try {
    await refreshSnapshot()
  } finally {
    state.busy.delete(busyKey)
    renderApp()
  }
}

// ── Header/toolbar actions ─────────────────────────────────────────────────

async function checkHelper() {
  if (state.helperChecking) return
  state.helperChecking = true
  renderApp()
  try {
    const helper = await request('helper.status')
    if (state.snapshot) state.snapshot.helper = helper
    if (helper && helper.available) {
      showToast('success', tr`Helper 可用${helper.nodePath ? tr`（Node：${helper.nodePath}）` : ''}`)
    } else {
      showToast('error', tr`Helper 不可用：${(helper && helper.issue) || tr('未检测到可用的 Node 运行时')}`)
    }
  } catch (error) {
    showToast('error', tr`检查 Helper 失败：${errorMessage(error)}`)
  } finally {
    state.helperChecking = false
    renderApp()
  }
}

async function openBoardView() {
  if (state.busy.has('open-board')) return
  state.busy.add('open-board')
  renderApp()
  try {
    await request('view.open', { kind: 'board' })
  } catch (error) {
    showToast('error', tr`无法打开看板：${errorMessage(error)}`)
  } finally {
    state.busy.delete('open-board')
    renderApp()
  }
}

async function manualRefresh() {
  if (state.busy.has('refresh-all')) return
  state.busy.add('refresh-all')
  if (!state.snapshot) state.loading = true
  renderApp()
  try {
    const results = await Promise.allSettled([refreshSnapshot(), loadWorkspaces(), loadBots(), loadAgents()])
    const failedRef = results.slice(1).find(result => result.status === 'rejected')
    if (failedRef) showToast('warn', tr`部分选项加载失败：${errorMessage(failedRef.reason)}`)
  } finally {
    state.busy.delete('refresh-all')
    renderApp()
  }
}

function clearFilters() {
  state.search = ''
  state.statusFilter = 'all'
  state.projectFilter = ''
  state.teamFilter = ''
  renderApp()
}

// ── Events ────────────────────────────────────────────────────────────────

function onToastClick(event) {
  const target = event.target instanceof Element ? event.target.closest('[data-toast-close]') : null
  if (target) clearToast()
}

function onOverlayClick(event) {
  if (event.target instanceof Element && event.target.classList.contains('modal-backdrop')) {
    if (state.modal && typeof state.modal.onRequestClose === 'function') state.modal.onRequestClose()
  }
}

function onGlobalKeydown(event) {
  if (event.key !== 'Escape') return
  if (activePrompt) {
    event.preventDefault()
    activePrompt.cancel()
    return
  }
  if (state.modal && typeof state.modal.onRequestClose === 'function') {
    event.preventDefault()
    state.modal.onRequestClose()
    return
  }
  if (drawerVisible()) {
    event.preventDefault()
    closeDrawer()
  }
}

async function onAppClick(event) {
  const target = event.target instanceof Element ? event.target.closest('[data-action]') : null
  if (!target) return
  const action = target.dataset.action
  switch (action) {
    case 'tab':
      setTab(target.dataset.tab)
      break
    case 'helper-check':
      void checkHelper()
      break
    case 'open-board':
      void openBoardView()
      break
    case 'refresh-all':
      void manualRefresh()
      break
    case 'new-task':
      void openTaskDialog(null)
      break
    case 'new-team':
      void openTeamDialog(null)
      break
    case 'task-view':
      setTaskView(target.dataset.view)
      break
    case 'clear-filters':
      clearFilters()
      break
    case 'task-card': {
      const id = target.dataset.taskId
      if (!id) break
      if (state.mode === 'board') void selectTask(id)
      else void openTaskFromPanel(id)
      break
    }
    case 'team-card': {
      const id = target.dataset.teamId
      if (id) selectTeam(id)
      break
    }
    case 'edit-team': {
      const id = target.dataset.teamId
      if (id) void openTeamDialog(id)
      break
    }
    case 'close-drawer':
      closeDrawer()
      break
    case 'select-task': {
      const id = target.dataset.taskId
      if (id) void selectTask(id)
      break
    }
    case 'edit-task':
      if (state.selectedTaskId) void openTaskDialog(state.selectedTaskId)
      break
    case 'start-task':
      void doStartTask()
      break
    case 'submit-task':
      void doSubmitTask()
      break
    case 'cancel-task':
      void doCancelTask()
      break
    case 'accept-task':
      void doAcceptTask()
      break
    case 'delete-task':
      void doDeleteTask()
      break
    case 'toggle-reject':
      toggleRejectFeedback()
      break
    case 'cancel-reject':
      cancelRejectFeedback()
      break
    case 'confirm-reject':
      void doRejectTask()
      break
    case 'comment-submit':
      void doAddComment()
      break
    case 'refresh-detail':
      void refreshDetail()
      break
    case 'open-session': {
      const sessionId = target.dataset.sessionId
      if (sessionId) void doOpenSession(sessionId, target.dataset.sessionRowId || sessionId)
      break
    }
    default:
      break
  }
}

function bindGlobalEvents() {
  const app = document.getElementById('app')
  if (app) app.addEventListener('click', event => void onAppClick(event))
  const toastRoot = document.getElementById('toast-root')
  if (toastRoot) toastRoot.addEventListener('click', onToastClick)
  const overlayRoot = document.getElementById('overlay-root')
  if (overlayRoot) overlayRoot.addEventListener('click', onOverlayClick)
  document.addEventListener('keydown', onGlobalKeydown)
}

// ── Bootstrap ──────────────────────────────────────────────────────────────

export async function startApp(options = {}) {
  if (started) return
  started = true
  state.mode = options.mode === 'board' ? 'board' : 'panel'
  syncOrcaLocale()
  if (state.mode === 'board') {
    const doc = window.orca && window.orca.document
    if (doc && typeof doc.get === 'function') void doc.get().catch(() => undefined)
  }
  bindGlobalEvents()
  renderApp()
  try {
    if (window.orca && window.orca.plugin && typeof window.orca.plugin.on === 'function') {
      window.orca.plugin.on('app.changed', () => scheduleRefresh())
    }
  } catch {
    // ignore subscription errors; manual refresh still works
  }
  await refreshSnapshot()
  void loadRefsInBackground()
}
