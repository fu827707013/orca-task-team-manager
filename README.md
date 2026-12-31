# Task & Team Manager (Orca plugin)

**Task & Team Manager for Orca** — plan tasks, assign an Orca Bot or a Bot team, launch a Leader session in a project workspace, coordinate members through Orca's native Bot requests, and accept results.

Manage tasks and Bot teams inside Orca: create tasks, hand them to a single Orca Bot or a team, start a Leader session in the project workspace, coordinate members through native Orca Bot requests, track progress, and keep a human in the acceptance loop.

[中文说明](README.zh-CN.md)

![Task board](assets/screenshot-board.png)

![Teams](assets/screenshot-teams.png)

> The screenshots show the Chinese UI. The plugin ships with **English** as its default language; switch to Chinese under **Settings → General → Language**.

## Features

### Tasks
- Board, list and inbox views; status columns, search, project/team/status filters.
- Create/edit tasks: title, description, acceptance criteria, project, workspace, execution mode (single Bot / team), Bot or team, priority, lock mode (write lock / no lock), parent task, and acceptance requirements.
- New tasks can start immediately after saving: the plugin creates a Leader session (team) or sends a native request to the Bot (single Bot). Uncheck the option to save as pending and start later. Editing an existing task does not show this option.
- Task details: execution info, sessions, parent/subtasks, comments, collaboration activity timeline, and result summary. Actions: start, submit for review, accept, send back with feedback, cancel, delete, open the linked session.
- Single-Bot tasks: send a new native Bot request to the target Bot (`orca orchestration send --to bot:<name> --chat new --type handoff`). The plugin creates a terminal named `Task & Team Manager Outbox` in the local workspace as the sending identity (`--from` needs a terminal handle) and reads the Bot's native reply from its mailbox; the outbox is closed automatically when no single-Bot task is active. Bots can also submit acceptance directly through the helper.
- Team tasks: through `orca agent launch --surface chat` (falling back to terminal), start a Leader session in the **local project workspace** selected for the task. The Leader reads the task brief and coordinates team members through native Orca Bot requests (`orca orchestration send --to bot:<name> ...`); answers return to the Leader session, which writes subtasks, blockers and acceptance back through the helper.
- Review: only the user (or an explicit helper `task submit`) moves a task to **pending review**. A session ending only records activity and never auto-submits.

### Teams
- Create/edit/delete a team: name, Leader Agent (`orca agent installed`), model/reasoning effort (`orca agent models`), Leader session surface (chat first / terminal), default project, and members. Teams no longer require a description or collaboration instructions: saving only records the Leader/member relationship, and team tasks use the built-in Leader flow (analyze, split as needed, coordinate members through native Bot requests, summarize and submit for acceptance). Legacy `description`/`instructions` data stays compatible but is no longer edited in the UI.
- Member picker: loads every Bot from `orca bot list` into a **multi-select list** (search by name/agent/specialty, select all filtered, clear selection). Each row shows the Bot name, agent, paused state and `specialty` (from the Bot's SOUL). No per-member role notes are needed.
- Member Bots keep their own SOUL, memory, model, skills and tools in Orca: the Leader reaches them through native Bot requests, and each member works with its own Bot configuration. The plugin only stores `botId`/`botName` (legacy `roleNote` stays compatible), and the worker writes the latest `specialty` into the Leader brief to help with delegation.
- Starting a task validates that member Bots exist and are not paused.

### Settings and language
- A **Settings** tab (third tab after Tasks and Teams) contains general plugin preferences; currently it shows the active interface language as read-only information.
- The plugin has **no separate language setting**: it follows Orca's UI language (`window.orca.locale`). English (default) and 简体中文 language packs are included; when Orca runs in Chinese, the panel, full-width board, toasts, notifications, status bar text, helper messages, and worker-generated Leader/Bot briefs switch to Chinese automatically. Other Orca languages fall back to English until a language pack is added.
- The panel/board reports Orca's locale to the worker (`ui.update` with `locale`) so worker-generated messages and briefs use the same language. Nothing is stored as a plugin preference.
- Language packs live in `src/ui/locales/en.js`, `src/ui/locales/zh-CN.js` and `src/shared/locales/en.ts`, `src/shared/locales/zh-CN.ts`.
- Orca-level manifest strings (plugin name, panel/editor/command titles, settings labels shown in Orca's Settings) remain English, because Orca resolves the manifest before the plugin UI runs.

### UI
- Full-width board layout: header brand row (`Orca / Task & Team Manager` + `+ New task`), `Tasks` / `Teams` / `Settings` navigation, task page head (title, subtitle, search, project filter), three stat cards (all / in progress / pending review), `Board / List / Inbox` tabs with status/team filters, V2-style board columns and task cards (status/priority tags, project, executor), and a list view.
- Teams page: a responsive team-card grid (two cards per row, 250px minimum card width, single column below 540px) with an **Edit** button on each card; below it, the selected team's detail panel (Leader Agent, member Bots, default project, built-in collaboration flow).
- A right-sidebar panel `Task & Team Manager`: Tasks / Teams / Settings tabs, filters, board/list, task detail drawer, create/edit dialogs.
- A full-width custom editor tab: `contributes.customEditors` opens `.taskmgr.json` with this editor by default; clicking **Open board** in the panel or the `Task & Team Manager: Open board` command creates:
  - `.orca-task-team/Board.taskmgr.json` — empty marker with `{"board":true}`.
  - `.orca-task-team/.gitignore` — generated unless it already exists.
  - View state and selection are stored in plugin storage, not in the marker file.
- Full-width boards work for local workspaces only; remote/SSH/WSL workspaces prompt you to use the sidebar panel.
- Colors follow Orca's `--orca-*` theme variables and `light`/`dark` classes.

### Status bar and commands
- Status bar item `Tasks`: shows a count when tasks are awaiting review/blocked/failed (for example `Tasks 2!`); click it to open the board.
- Command `Task & Team Manager: Open board`.

### Settings in Orca (Settings → Plugins → Task & Team Manager)
- `Notify when a task is ready for review` (default on): show a desktop notification when a Leader or Bot submits a task for acceptance.
- `Node path for the task helper` (default empty): automatically detect `node` on PATH; set an absolute path to override.

## Installation

- **Published**: install from Orca's **Settings → Plugins** (community catalog) by searching for **Task & Team Manager**, or use [Open in Orca](https://orca.dev/plugins/fu827707013.task-team-manager?catalog=community).
- **Local development**: `orca plugin dev load . --json` (approve the fingerprint on first load), then iterate with `orca plugin dev watch .`.

- Plugin id: `task-team-manager` (loaded locally as `local.task-team-manager`).
- Type: `trusted-worker` (worker + right-sidebar HTML panel + full-width custom editor).
- Minimum Orca: `1.4.327`.
- Data stays in Orca's local plugin storage (`storage:own`); nothing is uploaded.

## Language packs

Default/fallback language: **English**. The plugin follows Orca's UI locale (`en` → English, `zh` / `zh-*` → Simplified Chinese); other locales fall back to English. Language files:

- UI strings: `src/ui/locales/en.js`, `src/ui/locales/zh-CN.js` (plain ES modules, no build step).
- Worker strings, briefs and notifications: `src/shared/locales/en.ts`, `src/shared/locales/zh-CN.ts`.

Keys are the existing Chinese source strings; templates use numbered placeholders such as `{0}`, `{1}` (for example `Inbox · {0}`). To add a language:

1. Copy `src/ui/locales/en.js` and translate the values (keep the keys).
2. Copy `src/shared/locales/en.ts` and translate the values.
3. Add the language to `PACKS` in `src/ui/i18n.js` and `src/shared/i18n.ts`.
4. Extend `normalizeLanguage` (UI) and `normalizeLocale` (worker) to map Orca's locale tag to the new pack. Currently any `zh` / `zh-*` tag maps to `zh-CN`, and every other language falls back to English.
5. Run `orca plugin validate .`, `orca plugin check .`, and `orca plugin test .`.

## Local development

```powershell
# Types (generated by Orca; do not edit .orca/ by hand)
orca plugin types <dir>

# Load locally (first load needs --approve <fingerprint>)
orca plugin dev load <dir> --json

# Tests / validation / static checks
orca plugin test <dir> --json
orca plugin validate <dir> --json
orca plugin check <dir> --json

# Screenshots during development
orca plugin shot local.task-team-manager --panel manager --theme light --width 380 --out .orca/shots/panel.png
orca plugin shot local.task-team-manager --editor <workspace>/.orca-task-team/Board.taskmgr.json --width 1280 --height 820 --out .orca/shots/board.png
```

## Data storage

All business data is stored in Orca's official `storage:own`: JSON shards (one item ≤256 KiB, total ≤5 MiB, ≤1024 keys; written by the worker only). Collections are split per item; a write creates a new generation and removes the old one.

- Collections: `tasks`, `teams`, `sessions`, `comments`, `activities`, `events` (deduplicated), `locks`, `uiState`, `meta`; `mailbox` stores the outbox terminal handle for single-Bot tasks.
- Caps: activities ≤1200, comments ≤1500, event dedupe ≤600. Full session transcripts are not stored; only result summaries and events.
- Uninstalling the plugin deletes its `plugins-data/<key>` data.

Runtime helper files (outside plugin data):
- `~/.orca-task-team/runtime.json`: local loopback port/token for helper IPC (0600, written at startup, removed on stop).
- `~/.orca-task-team/briefs/<taskId>.md`: task brief for single-Bot tasks.
- `~/.orca-task-team/results/<taskId>.md`: fallback result file (Leader/Bot writes it when the helper is unavailable).

## Helper commands (Leader / Bot write-back)

Leaders or Bots run `bin/task-team.cjs` (single-file Node script, built-in modules only, no npm dependencies; Node 14+ works, 18+ recommended). It reads `~/.orca-task-team/runtime.json`, calls the worker over `127.0.0.1` loopback TCP, and authenticates with the task token (the token and absolute path are in the task brief and never exposed to the UI).

```text
node bin/task-team.cjs status --task <id> --token <token>
node bin/task-team.cjs subtask add --task <id> --token <token> --title "<title>" [--description "<text>" | --description-file <file>] [--bot "<Bot name>"] [--priority high|medium|low]
node bin/task-team.cjs task update --task <id> --token <token> --status in_progress|blocked|done|pending_review [--reason "<reason>"]
node bin/task-team.cjs task submit --task <id> --token <token> [--result "<result>" | --result-file <file>]
node bin/task-team.cjs comment add --task <id> --token <token> --text "<text>" | --text-file <file>
```

Notes:

- `done` is only for subtasks; submit the main task with `task submit`.
- A parent task's token also works for its subtasks.
- When the result is empty, the worker falls back to `~/.orca-task-team/results/<taskId>.md`, the Bot mailbox reply (single-Bot tasks), or the latest assistant message in the session (filtering `NO_REPLY`).
- **The plugin itself does not need system Node**: the worker runs on Orca's bundled runtime (Bun AOT or Electron Node); only the helper script needs `node`. If `node` is missing, the helper is unavailable but core CRUD/start/manual acceptance still work; the task brief tells the Leader to write the result to the fallback result file.
- The brief tells the Leader not to use tools that wait forever. Waiting for a Bot answer can end the turn (the answer arrives as new mail and wakes the next turn), or wait in a shell with `orca orchestration check --wait --timeout-ms 120000`.

## Permissions

`trusted-worker` capabilities:

- `workspace:read`: read projects/workspaces/agent status.
- `workspace:write`: `editor.open`, `workspace.open`, `terminal.focus`.
- `agent:read`: receive `agent.status.changed`.
- `storage:own`: the plugin's own storage.
- `settings:own`: the plugin's own settings.
- `notifications:show`: desktop notifications (for example, ready for review).

No hooks and no `mcpServers`. Starting sessions, Bot lists/requests, mailbox reads and the outbox terminal all go through the official `orca` CLI (the worker's PATH includes Orca's CLI).

## Known limitations

- Team tasks and the full-width board only support local workspaces; SSH / WSL / paired remote workspaces are not supported.
- Single-Bot tasks create a visible terminal tab named `Task & Team Manager Outbox` in the target workspace as the sending identity; it closes when no single-Bot task is active and is recreated if closed manually.
- Orca CLI cannot focus an existing workspace chat session yet; **Open session** for chat-style Leader sessions shows the session ID so you can open it from Orca's session list/history. Bot chats and terminal sessions can be opened/focused.
- Cancelling a task does not stop an already running Orca session; stop it in Orca if needed.
- Bot Group rooms and in-room @mention handoffs are out of scope.
- Storage limits: 5 MiB / 1024 keys; manifest operations error and ask you to clean up when exceeded.
- Task deletion: tasks in progress or awaiting review cannot be deleted (cancel or accept first); tasks with subtasks need their subtasks handled first.
- Single-Bot tasks depend on the target Bot's native replies/helper; a Bot without tool access may require manual acceptance.

## Development and verification

```powershell
orca plugin types <dir>
orca plugin dev load <dir> --json
orca plugin test <dir> --json
orca plugin validate <dir> --json
orca plugin check <dir> --json
```

Verification on the development machine: `orca plugin test` 9/9 passing; `validate`/`check` pass. Exercised flows:

- Team task: Leader chat session → native request to the `test` Bot → helper marks in progress/submits → review rejection (feedback returned to the Leader and re-submitted) → accept.
- Single-Bot task: outbox terminal `--from` → new Bot chat → Bot uses the helper to submit (result `pong`).
- Full-width board marker and `.gitignore` creation, `editor.open`, panel/Teams/board screenshots.
- Helper CLI `status` / `subtask add` / `comment add` / `task submit` and token checks (unit tests + manual).
- Following Orca's locale: UI and worker use English for `en` and Chinese for `zh` / `zh-*`; worker locale updates are covered by unit tests.

## Source structure

```text
orca-plugin.json          manifest (contributions + capabilities)
src/worker.ts             worker entry: requests, task/team logic, execution, events, helper server
src/cli.ts                official `orca` CLI wrapper (execFile + --json, no shell)
src/helper.ts             loopback TCP helper server + node detection + runtime file
src/store.ts              official storage:own sharded storage (writeArray/readArray/cleanJson)
src/protocol.ts           panel/editor ↔ worker request/event types
src/shared/types.ts       task/team/session/comment/activity/project models
src/shared/i18n.ts        worker-side translation (language packs)
src/shared/locales/       worker-side en / zh-CN language packs
src/ui/panel.html|js      right-sidebar panel entry
src/ui/board.html|js      full-width custom editor entry
src/ui/app.js|css         shared UI and styles
src/ui/i18n.js            UI translation and Orca-locale mapping
src/ui/locales/           UI en / zh-CN language packs
bin/task-team.cjs         Node helper CLI (built-in modules only)
src/store.test.ts|worker.test.ts  unit tests (orca/testing)
```

## License

MIT — see [LICENSE](LICENSE).
