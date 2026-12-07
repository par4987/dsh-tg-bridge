/**
 * The Telegram command surface: everything a message starting with `/` can
 * do, resolved against the harness services the bridge already holds.
 *
 * Commands act on the session the writing thread belongs to, or on the chat
 * root's target session — the same routing a plain prompt takes. The
 * surface mirrors opencode-tg's: commands that exist there keep their name
 * and intent; where the harness owns a better mechanism (Schedule records,
 * session/title renames, the compaction seam, agent/request route pins) the
 * command drives that mechanism instead of a bridge-private imitation.
 */
import { rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { cpus, freemem, loadavg, tmpdir, totalmem } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
// Side-effect type imports: the session-title event the rename appends and
// the compaction seam /compact drives.
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-compaction'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import type { Telegram } from './telegram.ts'
import type { BridgeState } from './state.ts'
import type { Config } from './config.ts'
import { rebuildCandidates, scanSessionActivity, sessionsRoot, type RebuildCandidate } from './rebuild.ts'
import { type FileSystemLike, type FsTargetLike, findEntries } from './fsbrowse.ts'
import { cancelTask, listTasks, startWizard } from './wizard.ts'
import { parseModelArg } from './parsing.ts'
import { dangerousCommand, explainCommand, type DangerMatch } from './dangerous.ts'
import { parseGitStatus, parseWorktrees, runGit, runShell, validWorktreeName, type ShellLike, type ShellOutcome } from './shellrun.ts'
import type { MacroStore } from './macros.ts'
import type { RecentEntry, RecentStore } from './recent.ts'
import { renderDashboard, type DashboardFacts, type DashboardStore } from './dashboard.ts'
import { renderQueue, type InboxLike, type QueueItem } from './queue.ts'
import { fetchRuns, formatRuns, DEFAULT_REPO } from './ci.ts'
import { parseCiWatchArg } from './ciwatch.ts'
import { DEFAULT_UPDATE_BRANCH, DEFAULT_UPDATE_REPO, fetchUpdate } from './update.ts'
import { formatGoal, formatTodoList, type GoalServiceLike, type TodoItemLike } from './goals.ts'
import { UNARCHIVE_PAGE, renderUnarchive, type ArchivedRow } from './unarchive.ts'
import { hunkPatch, splitDiff, type DiffHunk } from './diff.ts'
import { manualToHtml, parseManualSections, readManual } from './manual.ts'
import type { RemoteAnswererStatus } from './remoteclient.ts'
import { escapeHtml, fmtBytes, shortPath } from './render.ts'
import { setLocale, locale, t } from './locale.ts'
import { safe } from './log.ts'

// The bridge's own message-source kind. The harness's vocabulary is
// merge-extensible: each producer declares its own kind and consumers fall
// through unknowns — there is no shared catch-all.
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'tg-bridge': { kind: 'tg-bridge' }
  }
}

/** Resolution of a session lookup: its live agent, or why it is unavailable. */
export interface ResolvedAgent {
  agent?: Agent
  /** Localized reason the session cannot be driven (foreign profile, nothing found). */
  refusal?: string
}

/** One model route the `/models` picker offers. */
export interface ModelRoute {
  provider: string
  model: string
}

/** One button of a card: its label and the callback payload a tap sends back. */
export interface CardButton {
  text: string
  callback: string
}

/** One entry the `/files` browser shows: its name, its kind, and the target that continues navigation or reads it. */
export interface FsCardEntry {
  name: string
  type: 'file' | 'directory' | 'other'
  size?: number
  target: FsTargetLike
}

/** What `/fork` can come back with: the child id, a refusal, or a source without a completed turn. */
export type ForkOutcome =
  | { id: string }
  | { refusal: string }
  | { error: 'no-turn' }

/**
 * State bound to one card's message: what its buttons mean. A tap only ever
 * addresses the card it lives in, so every variant carries the data its own
 * callbacks index into, plus the buttons to redraw after a rebind.
 */
export type CardPayload =
  | { kind: 'menu', buttons: CardButton[] }
  | { kind: 'projects', buttons: CardButton[], paths: string[] }
  | { kind: 'skills', buttons: CardButton[], names: string[], cwd: string }
  | { kind: 'agents', buttons: CardButton[], ids: string[] }
  | { kind: 'perms', buttons: CardButton[], values: string[] }
  | { kind: 'commands', buttons: CardButton[], lines: string[] }
  | { kind: 'files', buttons: CardButton[], entries: FsCardEntry[] }
  | { kind: 'help', buttons: CardButton[], commands: string[] }
  | { kind: 'sh', buttons: CardButton[], items: Array<{ command: string, cwd: string }> }
  | { kind: 'gitdiff', buttons: CardButton[], session: string }
  | { kind: 'worktrees', buttons: CardButton[], paths: string[] }
  | { kind: 'recent', buttons: CardButton[], entries: RecentEntry[] }
  | { kind: 'queue', buttons: CardButton[], items: QueueItem[] }
  | { kind: 'unarchive', buttons: CardButton[], candidates: string[], page: number, query: string }
  | { kind: 'newsession', buttons: CardButton[], paths: string[], title: string }
  | { kind: 'diff', buttons: CardButton[], hunks: DiffHunk[], session: string }

/** What the command handlers need from the bridge. */
export interface CommandDeps {
  ctx: Context
  config: Config
  state: BridgeState
  telegram: Telegram
  chatId: number
  /** Live agent for a session, resumed from persistence when needed; refuses foreign live profiles. */
  resolveAgent: (sessionId: string) => Promise<ResolvedAgent>
  /** Create a fresh session in a directory; returns its id. */
  createSession: (cwd: string) => Promise<string>
  /** The directory /new uses when the argument is absent. */
  workspaceDir: () => string
  /** Create (or reuse) the forum thread for a session. */
  ensureThread: (sessionId: string) => Promise<number | undefined>
  /** Send coalescing buffers for every session now; returns how many. */
  flushAll: () => number
  /** Whether the live runtime reports the session running. */
  isLive: (sessionId: string) => boolean
  /** Sessions with a turn in flight in this process. */
  runningSessions: () => string[]
  /** Send the `/models` route picker for a session (or the chat root); `default` pins the profile default instead. */
  sendModelPicker: (sessionId: string | undefined, current: string | undefined, routes: ModelRoute[], purpose?: 'session' | 'default') => Promise<void>
  /** Send the reasoning-level picker for the session's current model; a string is the refusal to show instead. */
  sendReasoningPicker: (sessionId: string) => Promise<string | undefined>
  /** Feed a free-text answer to the armed question; false when none is armed. */
  answerFreeText: (sessionId: string, text: string) => boolean
  /** Deliver one text prompt to a session (followup/steer by its status). */
  deliverPromptText: (sessionId: string, text: string) => Promise<void>
  /** Tag the session as driven by this profile. */
  claimSession: (sessionId: string) => void
  /** The session's creation working directory, from its persisted header. */
  sessionCwd: (sessionId: string) => Promise<string | undefined>
  /** Send one text message into a session's thread (or the chat root). */
  sendText: (sessionId: string | undefined, html: string) => Promise<void>
  /** Send one button card and bind its state to the message that carries it. */
  sendCard: (sessionId: string | undefined, text: string, payload: CardPayload) => Promise<void>
  /** Replace one card's message: new text, new buttons, new bound state. */
  rebindCard: (messageId: number, text: string, payload: CardPayload) => Promise<void>
  /** Bridge self-report for `/status`. */
  bridgeStatus: () => {
    mode: string
    leading: boolean
    profile: string
    mapped: number
    running: number
    /** The parallel remote client's accounting, present only in that mode. */
    remote?: RemoteAnswererStatus
  }
  /** Fork a session at its last completed turn; returns the child identity or why not. */
  forkSession: (sessionId: string) => Promise<ForkOutcome>
  /** The harness shell executor `/sh`, `/git` and `/worktree` run through; undefined when the profile composes none. */
  shell: () => ShellLike | undefined
  /** Named prompts, persisted under the state directory. */
  macros: MacroStore
  /** Prompts this phone sent, for `/recent` replay. */
  recents: RecentStore
  /** The pinned dashboard panels, one per session thread. */
  dashboards: DashboardStore
  /** The facts one dashboard panel renders from. */
  dashboardFacts: (sessionId: string) => Promise<DashboardFacts>
  /** Whether a turn is running in this process right now. */
  isSessionRunning: (sessionId: string) => boolean
  /** Arm the next thread message to replace a pending inbox item (`/queue` ✏️). */
  armInboxReplace: (sessionId: string, messageId: string) => void
  /** Arm `/new` without a title: the next message in the same scope names it. */
  armTitleAsk: () => void
  /** The installed package version, for `/update`. */
  installedVersion: string
}

/** The session-query surface `/rebuild` and `/export` read (base mounts it). */
interface SessionQueryLike {
  listSessions(signal?: AbortSignal): Promise<Array<{ header: { id: string, cwd?: string, origin?: string, parentSession?: string } }>>
  readTitle(sessionId: SessionId, signal?: AbortSignal): Promise<{ title: string } | undefined>
  readSession(sessionId: SessionId, signal?: AbortSignal): Promise<{ events: ReadonlyArray<unknown> }>
}

/** The workspace-registry surface `/projects` reads. */
interface WorkspaceRegistryLike {
  list(): Array<{ path: string, title: string, sessionIds: ReadonlyArray<string>, updatedAt: string }>
}

/** The commands surface `/commands` lists and runs. */
interface CommandsLike {
  list(agent: unknown): ReadonlyArray<{ name: string, description: string }>
  execute(
    agent: unknown,
    line: string,
    submittedAttachments: ReadonlyArray<never>,
    signal: AbortSignal,
  ): Promise<{ result: { kind: 'success', text?: string } | { kind: 'error', text: string } } | undefined>
}

/** The permission-preset surface `/perms` reads and one-tap buttons apply. */
interface PermissionPresetsLike {
  catalog(): { options: ReadonlyArray<{ value: string, name: string, description?: string }> }
  current(session: unknown): string
  set(session: unknown, name: string): void
}

/** The skill-registry surface `/skills` and `/skill` read. */
interface SkillsLike {
  list(options?: { cwd?: string }): Promise<ReadonlyArray<{ name: string, description: string, whenToUse?: string }>>
  get(name: string, options?: { cwd?: string }): Promise<{ name: string, description: string, whenToUse?: string, content: string } | undefined>
}

/** The agent-preset surface `/agents` lists and one-tap buttons select. */
interface AgentPresetsLike {
  list(): Promise<ReadonlyArray<{ id: string, name?: string, description?: string }>>
  select(agent: unknown, agentPreset: string): Promise<string>
}

const DOTS = ['\u{1F534}', '\u{1F7E0}', '\u{1F7E1}', '\u{1F7E2}', '\u{1F535}', '\u{1F7E3}', '\u{1F7E4}', '\u{26AB}']

function dotFor(sessionId: string): string {
  let hash = 0
  for (let i = 0; i < sessionId.length; i++) hash = (hash * 31 + sessionId.charCodeAt(i)) >>> 0
  return DOTS[hash % DOTS.length] ?? '\u{26AB}'
}

/** The stderr (or stdout) tail of a failed git run, for an honest receipt. */
function shellError(result: ShellOutcome): string {
  return (result.stderr.length > 0 ? result.stderr : result.stdout).trim().slice(0, 200)
}

/** The confirm/blocked card's command list: each command as it will run, with its explanation. */
function explainedCommands(danger: DangerMatch): string {
  if (danger.commands.length === 0) return ''
  const blocks = danger.commands.map((cmd) => {
    const shown = cmd.resolved ?? cmd.asWritten ?? cmd.raw
    const args = cmd.args.length > 0 ? ` ${cmd.args.slice(0, 8).join(' ')}` : ''
    return `<code>${escapeHtml((shown + args).slice(0, 200))}</code>\n${escapeHtml(explainCommand(cmd))}`
  })
  return t('sh_explained_header') + blocks.join('\n\n')
}

/** Timestamp → "hace un momento" / "hace 3 min" / "hace 2 h" / "hace 5 d". */
function fmtAgo(at: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000))
  if (seconds < 60) return t('ago_now')
  if (seconds < 3600) return t('ago_min', { n: Math.floor(seconds / 60) })
  if (seconds < 86_400) return t('ago_hour', { n: Math.floor(seconds / 3600) })
  return t('ago_day', { n: Math.floor(seconds / 86_400) })
}

/**
 * The archived sessions behind the `/unarchive` picker, freshest first and
 * filtered by title or id when the command named something.
 */
function archivedRows(deps: CommandDeps, query: string): ArchivedRow[] {
  const state = deps.state
  return state.entries()
    .filter(([, mapping]) => mapping.archived === true)
    .filter(([id, mapping]) => query.length === 0
      || (mapping.title ?? '').toLowerCase().includes(query)
      || id.toLowerCase().includes(query))
    .sort(([, a], [, b]) => (b.lastIdle ?? 0) - (a.lastIdle ?? 0))
    .map(([id, mapping]) => ({
      id,
      title: (mapping.title ?? id.slice(0, 18)).slice(0, 40),
      ago: mapping.lastIdle === undefined ? '' : fmtAgo(mapping.lastIdle),
    }))
}

/**
 * The project picker behind `/new <title>`: one button per recent workspace
 * (the configured workspace always first). A single choice skips the card:
 * the session is created and named on the spot.
 */
async function newSessionPicker(
  deps: CommandDeps,
  session: string | undefined,
  title: string,
): Promise<string | undefined> {
  const registry = deps.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
  const workspace = resolve(deps.workspaceDir())
  const paths = registry === undefined ? [workspace]
    : [workspace, ...registry.list()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 9)
      .map((entry) => entry.path)]
  if (paths.length === 1) {
    try {
      const sessionId = await deps.createSession(workspace)
      deps.state.setTitle(sessionId, title.slice(0, 60))
      void deps.ensureThread(sessionId)
      return t('new_done', { id: sessionId, dir: escapeHtml(shortPath(workspace, 46)) })
    } catch (error) {
      return t('new_fail', { detail: escapeHtml(safe(error)) })
    }
  }
  const buttons = paths.map((path, index) => ({
    text: `＋ ${basename(path)}`.slice(0, 60),
    callback: `n:${index}`,
  }))
  await deps.sendCard(session, `${t('new_pick', { title: escapeHtml(title.slice(0, 60)) })}`, {
    kind: 'newsession',
    buttons,
    paths,
    title,
  })
  return undefined
}

/** One run's receipt: exit code, sandbox denial, and the output tail. */
function formatShellOutput(result: ShellOutcome): string {
  if (result.timedOut) return t('sh_timeout')
  if (result.denied) return t('sh_denied')
  const raw = result.stdout.length > 0 ? result.stdout : result.stderr
  const tail = raw.length > 900 ? `…${raw.slice(-900)}` : raw.length > 0 ? raw : t('sh_no_output')
  return `${t('sh_done', { exit: result.exitCode ?? '?' })}\n<pre>${escapeHtml(tail)}</pre>`
}

/**
 * Run one command through the shell service and deliver its receipt to the
 * session's thread (or the chat root when none is resolved).
 */
async function runShellCommand(
  deps: CommandDeps,
  command: string,
  cwd: string,
  session: string | undefined,
): Promise<string | undefined> {
  const result = await runShell(deps.shell(), command, cwd, deps.config.shellTimeoutMs)
  if (result.kind === 'unavailable') return t('shell_unavailable')
  const receipt = formatShellOutput(result)
  // The harness shell on Windows is PowerShell: `&&` exits 1 there, and the
  // warning says so before the person blames the command.
  const note = command.includes('&&') ? `\n\n⚠️ ${t('sh_ps_note')}` : ''
  await deps.sendText(session, `${receipt}${note}`)
  return undefined
}

/**
 * Dispatch one command.
 * @returns the HTML reply for the thread, or undefined when the command
 *   already answered (or needs no answer).
 */
export async function handleCommand(
  deps: CommandDeps,
  command: string,
  args: string,
  targetSession: string | undefined,
): Promise<string | undefined> {
  const { ctx, state } = deps
  const label = (sessionId: string | undefined): string =>
    sessionId === undefined ? '?' : (state.titleOf(sessionId) ?? sessionId.slice(0, 18))

  switch (command) {
    case 'start':
    case 'help': {
      // One tappable entry per command, the manual's own section behind each.
      // When the shipped manual cannot be read, the static list still answers.
      const manual = readManual(locale())
      const sections = manual !== undefined ? parseManualSections(manual) : []
      if (sections.length === 0) {
        return t('help_body', { workspace: escapeHtml(shortPath(deps.workspaceDir(), 40)) })
      }
      const buttons = sections.map((section, index) => ({
        text: `/${section.command}`.slice(0, 60),
        callback: `h:${index}`,
      }))
      await deps.sendCard(targetSession, t('help_pick'), {
        kind: 'help',
        buttons,
        commands: sections.map((section) => section.command),
      })
      return undefined
    }

    case 'new': {
      const raw = args.trim()
      // An absolute path keeps the direct semantics: the session is created
      // in that folder at once, exactly as before.
      if (raw.length > 0 && isAbsolute(raw)) {
        try {
          const cwd = resolve(raw)
          const sessionId = await deps.createSession(cwd)
          void deps.ensureThread(sessionId)
          return t('new_done', { id: sessionId, dir: escapeHtml(shortPath(cwd, 46)) })
        } catch (error) {
          return t('new_fail', { detail: escapeHtml(safe(error)) })
        }
      }
      // No argument at all: the next message in this scope names the session.
      if (raw.length === 0) {
        deps.armTitleAsk()
        return t('new_ask_title', { workspace: escapeHtml(shortPath(deps.workspaceDir(), 40)) })
      }
      // Anything else is the session's title: pick the folder next.
      return newSessionPicker(deps, targetSession, raw)
    }

    case 'rebuild': {
      const days = Math.min(Math.max(Number(args.trim()) || deps.config.rebuildDays, 1), 365)
      const sessionQuery = ctx.get('sessionQuery') as SessionQueryLike | undefined
      if (sessionQuery === undefined) return t('rebuild_fail', { detail: 'sessionQuery is not mounted' })
      let roots: RebuildCandidate[]
      let skipped = 0
      try {
        const records = await sessionQuery.listSessions()
        const unfiltered = records.filter((record) =>
          record.header.origin !== 'subagent' && record.header.parentSession === undefined)
        for (const record of unfiltered) {
          if (state.has(record.header.id)) skipped += 1
        }
        const activity = scanSessionActivity(sessionsRoot())
        roots = unfiltered
          .filter((record) => !state.has(record.header.id))
          .map((record) => {
            const mtime = activity.get(record.header.id)
            return {
              id: record.header.id,
              ...(record.header.cwd === undefined ? {} : { cwd: record.header.cwd }),
              ...(mtime === undefined ? {} : { mtime }),
            }
          })
      } catch (error) {
        return t('rebuild_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
      }
      const picked = rebuildCandidates(roots, Date.now(), days)
      if (picked.length === 0) {
        return skipped > 0 ? t('rebuild_none') + ` (${skipped})` : t('rebuild_none')
      }
      const lines: string[] = [t('rebuild_header', { n: picked.length, days })]
      for (const candidate of picked) {
        let title = candidate.id.slice(0, 24)
        try {
          title = (await sessionQuery.readTitle(brandString<SessionId>(candidate.id)))?.title ?? title
        } catch {
          /* an unreadable title falls back to the id prefix */
        }
        if (title === candidate.id.slice(0, 24) && candidate.cwd !== undefined) {
          title = `${basename(candidate.cwd)} · ${candidate.id.slice(0, 8)}`
        }
        state.setTitle(candidate.id, title.slice(0, 60))
        deps.claimSession(candidate.id)
        state.touchIdle(candidate.id, candidate.mtime)
        void deps.ensureThread(candidate.id)
        lines.push(t('rebuild_entry', { title: escapeHtml(title.slice(0, 48)) }))
      }
      if (skipped > 0) lines.push(`(${skipped})`)
      return lines.join('')
    }

    case 'ls': {
      const entries = state.entries()
      if (entries.length === 0) return t('ls_none')
      const lines = entries
        .sort((a, b) => (b[1].lastIdle ?? 0) - (a[1].lastIdle ?? 0))
        .slice(0, 20)
        .map(([id, mapping]) => t('ls_entry', {
          dot: dotFor(id),
          id: id.slice(0, 18),
          live: deps.isLive(id) ? t('ls_live') : '',
          archived: mapping.archived === true ? t('ls_archived') : '',
          title: escapeHtml((mapping.title ?? '').slice(0, 40)),
        }))
      return `${t('ls_header', { n: entries.length })}\n${lines.join('\n')}`
    }

    case 'running': {
      const running = deps.runningSessions()
      if (running.length === 0) return t('running_none')
      const lines = running.map((id) => t('ls_entry', {
        dot: dotFor(id),
        id: id.slice(0, 18),
        live: t('ls_live'),
        archived: '',
        title: escapeHtml((state.titleOf(id) ?? '').slice(0, 40)),
      }))
      return `${t('running_header', { n: running.length })}\n${lines.join('\n')}`
    }

    case 'use': {
      const prefix = args.trim()
      if (prefix.length === 0) return t('use_usage')
      const id = state.sessionByPrefix(prefix)
      if (id === undefined) return t('use_not_found')
      state.setRootSession(id)
      state.touchIdle(id)
      return t('use_done', { id })
    }

    case 'detach': {
      if (state.rootSession() === undefined) return t('detach_none')
      state.setRootSession(undefined)
      return t('detach_done')
    }

    case 'reasoning': {
      const id = targetSession
      if (id === undefined) return t('reasoning_needs_session')
      return deps.sendReasoningPicker(id)
    }

    case 'model':
    case 'models': {
      try {
        const routes: ModelRoute[] = []
        for (const provider of ctx.llm.listProviders()) {
          for (const model of await ctx.llm.listModels(provider.id)) {
            routes.push({ provider: provider.id, model: model.id })
          }
        }
        const filter = args.trim().toLowerCase()
        const shown = filter.length === 0
          ? routes
          : routes.filter((route) => `${route.provider}/${route.model}`.toLowerCase().includes(filter))
        if (shown.length === 0) return t('models_no_match', { q: escapeHtml(args.trim()) })
        let current: string | undefined
        if (targetSession !== undefined) {
          const resolved = await deps.resolveAgent(targetSession)
          const header = resolved.agent?.session.requestHeader()
          if (header !== undefined) {
            current = t('models_current', {
              provider: escapeHtml(header.config.provider),
              model: escapeHtml(header.config.model),
            })
          } else if (resolved.refusal !== undefined) {
            return resolved.refusal
          }
        }
        if (targetSession !== undefined) {
          await deps.sendModelPicker(targetSession, current, shown)
          return undefined
        }
        // At the chat root, the same paginated picker; picks then need a
        // session (thread or /use) and say so.
        await deps.sendModelPicker(undefined, current, shown)
        return undefined
      } catch (error) {
        return t('models_fail', { detail: escapeHtml(safe(error)) })
      }
    }

    case 'usagestats': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const usage = state.usageOf(id)
      const parts: string[] = [t('usage_header', { label: escapeHtml(label(id)) })]
      if (usage.total !== undefined) {
        parts.push(t('usage_total', {
          in: usage.total.inputTokens,
          out: usage.total.outputTokens,
          total: usage.total.totalTokens,
        }))
      }
      if (usage.last !== undefined) {
        parts.push(t('usage_last', {
          in: usage.last.inputTokens,
          out: usage.last.outputTokens,
          total: usage.last.totalTokens,
        }))
      }
      try {
        const resolved = await deps.resolveAgent(id)
        const meter = ctx.get('tokenMeter') as { measure: (session: unknown) => { totalTokens: number } } | undefined
        const window = resolved.agent?.session.requestContext()?.contextWindow
        if (resolved.agent !== undefined && meter !== undefined) {
          const used = meter.measure(resolved.agent.session).totalTokens
          if (window !== undefined) parts.push(t('usage_ctx', { used, size: window }))
        }
      } catch {
        /* occupancy is a nicety; totals still answer the command */
      }
      if (parts.length === 1) return t('usage_none')
      return parts.join('')
    }

    case 'queue': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('queue_none')
      const rendered = renderQueue(resolved.agent.inbox as InboxLike)
      if (rendered === undefined) return t('queue_none')
      await deps.sendCard(targetSession, rendered.text, {
        kind: 'queue',
        buttons: rendered.buttons,
        items: rendered.items,
      })
      return undefined
    }

    case 'dashboard': {
      const id = targetSession
      const sub = args.trim().toLowerCase()
      if (id === undefined) return t('msg_no_target')
      const thread = state.threadOf(id)
      if (thread === undefined) return t('dashboard_thread')
      if (sub === 'off') {
        const pin = deps.dashboards.of(id)
        if (pin !== undefined) {
          await deps.telegram.deleteMessage(deps.chatId, pin.messageId).catch(() => undefined)
          deps.dashboards.remove(id)
        }
        return t('dashboard_off')
      }
      if (sub.length > 0 && sub !== 'on' && sub !== 'refresh') return t('dashboard_usage')
      const pin = deps.dashboards.of(id)
      if (sub === 'refresh' && pin === undefined) return t('dashboard_refresh_none')
      const text = renderDashboard(await deps.dashboardFacts(id))
      if (pin !== undefined) {
        const edited = await deps.telegram.editMessageText(deps.chatId, pin.messageId, text, { parseMode: 'HTML' })
          .catch(() => false)
        if (edited) {
          deps.dashboards.rememberText(id, text)
          return t('dashboard_on')
        }
        // The message is gone (thread deleted by hand): drop the pin and re-pin.
        deps.dashboards.remove(id)
      }
      const messageId = await deps.telegram.sendMessage(deps.chatId, text, { parseMode: 'HTML', messageThreadId: thread })
      if (messageId !== null) deps.dashboards.set(id, messageId)
      return t('dashboard_on')
    }

    case 'flush': {
      const text = args.trim()
      // With text, it is a direct steer into the running turn, like opencode.
      if (text.length > 0 && targetSession !== undefined) {
        await deps.deliverPromptText(targetSession, text)
        state.touchIdle(targetSession)
        return t('flush_text_done')
      }
      const flushed = deps.flushAll()
      return flushed > 0 ? t('flush_done', { n: flushed }) : t('flush_none')
    }

    case 'load': {
      const cwd = targetSession !== undefined
        ? (await deps.sessionCwd(targetSession)) ?? deps.workspaceDir()
        : deps.workspaceDir()
      const parts: string[] = [t('load_header', { cpus: cpus().length })]
      try {
        const stats = statfsSync(cwd)
        parts.push(t('load_disk', {
          free: fmtBytes(stats.bavail * stats.bsize),
          total: fmtBytes(stats.blocks * stats.bsize),
          path: escapeHtml(shortPath(cwd, 40)),
        }))
      } catch {
        /* the disk of an unreadable path is a missing line, not a failed command */
      }
      parts.push(t('load_mem', { free: fmtBytes(freemem()), total: fmtBytes(totalmem()) }))
      const [one, five, fifteen] = loadavg()
      parts.push(t('load_cpu', { one: one?.toFixed(2) ?? '?', five: five?.toFixed(2) ?? '?', fifteen: fifteen?.toFixed(2) ?? '?' }))
      return parts.join('')
    }

    case 'subir': {
      const raw = args.trim()
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      if (raw.toLowerCase() === 'off') {
        state.setUploadTarget(id, undefined)
        return t('upload_off')
      }
      if (raw.length === 0) {
        const current = state.uploadTargetOf(id)
        if (current === undefined) return t('upload_none', { dir: escapeHtml(shortPath(deps.workspaceDir(), 40)) })
        return t('upload_show', { dir: escapeHtml(shortPath(current, 50)) })
      }
      const cwd = (await deps.sessionCwd(id)) ?? deps.workspaceDir()
      const dir = isAbsolute(raw) ? raw : resolve(cwd, raw)
      try {
        if (!statSync(dir).isDirectory()) return t('upload_not_dir', { dir: escapeHtml(dir) })
      } catch {
        return t('upload_not_dir', { dir: escapeHtml(dir) })
      }
      state.setUploadTarget(id, dir)
      return t('upload_set', { dir: escapeHtml(shortPath(dir, 50)) })
    }

    case 'find': {
      const query = args.trim().toLowerCase()
      if (query.length === 0) return t('find_usage')
      const hits = state.entries()
        .filter(([id, mapping]) =>
          (mapping.title ?? '').toLowerCase().includes(query) || id.toLowerCase().includes(query))
        .slice(0, 12)
        .map(([id, mapping]) => t('ls_entry', {
          dot: dotFor(id),
          id: id.slice(0, 18),
          live: deps.isLive(id) ? t('ls_live') : '',
          archived: mapping.archived === true ? t('ls_archived') : '',
          title: escapeHtml((mapping.title ?? '').slice(0, 40)),
        }))
      if (hits.length === 0) return t('find_none', { query: escapeHtml(args.trim()) })
      return `${t('find_header', { n: hits.length })}\n${hits.join('\n')}`
    }

    case 'history': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('history_none')
      const wanted = Math.min(Math.max(Number(args.trim()) || 8, 1), 30)
      const entries: Array<{ role: 'user' | 'assistant', text: string }> = []
      for (const event of resolved.agent.session.snapshotEvents()) {
        if (event.type === 'user/message' && event.data.source.kind === 'user') {
          const text = event.data.content
            .filter((block): block is { type: 'text', text: string } => block.type === 'text')
            .map((block) => block.text)
            .join('')
          if (text.trim().length > 0) entries.push({ role: 'user', text })
        } else if (event.type === 'assistant/message') {
          const text = event.data.message.content
            .filter((block): block is { type: 'text', text: string } => block.type === 'text')
            .map((block) => block.text)
            .join('')
          if (text.trim().length > 0) entries.push({ role: 'assistant', text })
        }
      }
      const tail = entries.slice(-wanted)
      if (tail.length === 0) return t('history_none')
      const lines = tail.map((entry) => `${entry.role === 'user' ? '🧑' : '🤖'} ${escapeHtml(entry.text.slice(0, 240))}`)
      return `${t('history_header', { n: tail.length })}\n${lines.join('\n\n')}`
    }

    case 'export': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const sessionQuery = ctx.get('sessionQuery') as SessionQueryLike | undefined
      if (sessionQuery === undefined) return t('export_fail', { detail: 'sessionQuery is not mounted' })
      try {
        const snapshot = await sessionQuery.readSession(brandString<SessionId>(id))
        const name = `${id.slice(0, 12)}.jsonl`
        const path = join(tmpdir(), `tg-export-${Date.now()}-${name}`)
        writeFileSync(path, snapshot.events.map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf-8')
        const thread = state.threadOf(id)
        await deps.telegram.sendDocument(deps.chatId, path, {
          ...(thread === undefined ? {} : { messageThreadId: thread }),
        })
        return t('export_done', { name: escapeHtml(name) })
      } catch (error) {
        return t('export_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
      }
    }

    case 'rename': {
      const title = args.trim()
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('history_none')
      // No argument: regenerate instead of suggest — the harness refresh
      // unpins the title and re-derives one; opencode's three suggestions
      // have no counterpart here.
      if (title.length === 0) {
        const titles = ctx.get('sessionTitle') as
          | { refresh: (session: unknown, signal?: AbortSignal) => Promise<{ title: string } | undefined> }
          | undefined
        if (titles === undefined) return t('rename_suggest_none')
        const snapshot = await titles.refresh(resolved.agent.session, AbortSignal.timeout(90_000))
          .catch(() => undefined)
        if (snapshot === undefined || snapshot.title.trim().length === 0) return t('rename_suggest_none')
        state.setTitle(id, snapshot.title.slice(0, 60))
        const thread = state.threadOf(id)
        if (thread !== undefined) {
          await deps.telegram.editForumTopic(deps.chatId, thread, snapshot.title.slice(0, 60))
        }
        return t('rename_suggested', { title: escapeHtml(snapshot.title.slice(0, 60)) })
      }
      // The harness's own explicit-rename record: pins the title and stops
      // automatic scheduling — the web UI reads the same event.
      resolved.agent.session.append('session/title', {
        title: title.slice(0, 200),
        messageSeqs: [],
        source: { kind: 'user' },
      })
      state.setTitle(id, title.slice(0, 60))
      const thread = state.threadOf(id)
      if (thread !== undefined) {
        await deps.telegram.editForumTopic(deps.chatId, thread, title.slice(0, 60))
      }
      return t('rename_done', { title: escapeHtml(title.slice(0, 60)) })
    }

    case 'note': {
      const text = args.trim()
      if (text.length === 0) return t('note_usage')
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('history_none')
      resolved.agent.inject(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'tg-bridge' },
      }))
      state.touchIdle(id)
      return t('note_added')
    }

    case 'txt': {
      const text = args.trim()
      if (text.length === 0) return t('txt_usage')
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      if (!deps.answerFreeText(id, text)) return t('txt_none')
      return t('txt_done', { text: escapeHtml(text.slice(0, 120)) })
    }

    case 'sh': {
      const cmdText = args.trim()
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      if (cmdText.length === 0) return t('sh_usage')
      const shell = deps.shell()
      if (shell === undefined) return t('shell_unavailable')
      const cwd = (await deps.sessionCwd(id)) ?? deps.workspaceDir()
      // The guard: what can kill the harness process or the machine never
      // runs on first sight; forbidden tiers never run at all.
      const danger = dangerousCommand(cmdText, cwd)
      if (danger.level === 'forbidden') {
        return t('sh_blocked_title')
          + t('sh_blocked_body', { reason: escapeHtml(danger.reason) })
          + explainedCommands(danger)
          + `\n\n<code>${escapeHtml(cmdText.slice(0, 300))}</code>\n\n`
          + t('sh_blocked_foot')
      }
      if (danger.level === 'confirm') {
        await deps.sendCard(targetSession,
          t('sh_confirm_title', { reason: escapeHtml(danger.reason) })
            + t('sh_confirm_body')
            + explainedCommands(danger)
            + `\n\n<code>${escapeHtml(cmdText.slice(0, 400))}</code>`,
          {
            kind: 'sh',
            buttons: [
              { text: t('btn_confirm_exec'), callback: 'shok:0' },
              { text: t('btn_cancel'), callback: 'shno:0' },
            ],
            items: [{ command: cmdText, cwd }],
          })
        return undefined
      }
      await deps.sendText(targetSession, t('sh_sent'))
      return runShellCommand(deps, cmdText, cwd, targetSession)
    }

    case 'git': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const shell = deps.shell()
      if (shell === undefined) return t('shell_unavailable')
      const cwd = (await deps.sessionCwd(id)) ?? deps.workspaceDir()
      const status = await runGit(shell, cwd, ['status', '--porcelain=v1'])
      if (status.kind === 'unavailable') return t('shell_unavailable')
      if (status.exitCode !== 0) {
        return t('git_fail', { detail: escapeHtml(shellError(status)) })
      }
      const numstat = await runGit(shell, cwd, ['diff', '--numstat'])
      const rows = parseGitStatus(status.stdout, numstat.kind === 'ran' ? numstat.stdout : '')
      if (rows.length === 0) return t('vcs_clean')
      const shown = rows.slice(0, 25)
      const lines = [t('git_changes_header', { n: rows.length })]
      for (const row of shown) {
        const mark = row.status === 'added' ? '+' : row.status === 'deleted' ? '−' : '~'
        lines.push(t('git_row', {
          mark,
          file: escapeHtml(row.file),
          add: row.additions ?? '?',
          del: row.deletions ?? '?',
        }))
      }
      if (rows.length > 25) lines.push(t('and_more', { n: rows.length - 25 }))
      await deps.sendCard(targetSession, lines.join(''), {
        kind: 'gitdiff',
        buttons: [{ text: t('btn_view_diff'), callback: 'gd:0' }],
        session: id,
      })
      return undefined
    }

    case 'diff': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const shell = deps.shell()
      if (shell === undefined) return t('shell_unavailable')
      const cwd = (await deps.sessionCwd(id)) ?? deps.workspaceDir()
      const diff = await runGit(shell, cwd, ['diff'])
      if (diff.kind === 'unavailable') return t('shell_unavailable')
      if (diff.exitCode !== 0) return t('git_fail', { detail: escapeHtml(shellError(diff)) })
      const filter = args.trim().toLowerCase()
      const hunks = splitDiff(diff.stdout)
        .filter((hunk) => filter.length === 0 || hunk.file.toLowerCase().includes(filter))
      if (hunks.length === 0) return t('gitdiff_clean')
      const shown = hunks.slice(0, 10)
      const files = new Set(hunks.map((hunk) => hunk.file)).size
      const lines = [t('diff_header', { n: hunks.length, files })]
      shown.forEach((hunk, index) => {
        const range = /^@@ -[^ ]+ \+([^ ]+) @@/.exec(hunk.hunk)?.[1] ?? ''
        lines.push(t('diff_row', {
          i: index + 1,
          file: escapeHtml(shortPath(hunk.file, 40)),
          range: escapeHtml(range),
          add: hunk.added,
          del: hunk.removed,
        }))
      })
      if (hunks.length > shown.length) lines.push(t('and_more', { n: hunks.length - shown.length }))
      const buttons: CardButton[] = []
      for (const hunk of shown) {
        const name = hunk.file.split(/[\\/]/).pop() ?? hunk.file
        buttons.push(
          { text: `↩️ ${name}`.slice(0, 60), callback: `dr:${hunk.hash}` },
          { text: `📝 ${name}`.slice(0, 60), callback: `de:${hunk.hash}` },
        )
      }
      await deps.sendCard(targetSession, lines.join(''), { kind: 'diff', buttons, hunks: shown, session: id })
      return undefined
    }

    case 'worktree': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const shell = deps.shell()
      if (shell === undefined) return t('shell_unavailable')
      const cwd = (await deps.sessionCwd(id)) ?? deps.workspaceDir()
      const sub = (args.split(/\s+/)[0] ?? '').toLowerCase()
      if (sub === 'new') {
        const name = args.trim().slice(3).trim()
        if (name.length === 0) return t('worktree_needs_name')
        // The name joins a shell command line: anything outside a branch-name
        // charset is refused here, not escaped — no injection reaches git.
        if (!validWorktreeName(name)) return t('worktree_bad_name')
        const created = await runGit(shell, cwd, ['worktree', 'add', name])
        if (created.kind === 'unavailable') return t('shell_unavailable')
        if (created.exitCode !== 0) {
          return t('worktree_fail', { detail: escapeHtml(shellError(created)) })
        }
        return t('worktree_created', { name: escapeHtml(name) })
      }
      const list = await runGit(shell, cwd, ['worktree', 'list', '--porcelain'])
      if (list.kind === 'unavailable') return t('shell_unavailable')
      if (list.exitCode !== 0) return t('git_fail', { detail: escapeHtml(shellError(list)) })
      const trees = parseWorktrees(list.stdout)
      if (trees.length === 0) return t('worktrees_none')
      const shown = trees.slice(0, 20)
      const buttons = shown.map((dir, index) => {
        const name = dir.split(/[\\/]/).filter(Boolean).pop() ?? dir
        return { text: `🌿 ${name}`.slice(0, 60), callback: `w:${index}` }
      })
      await deps.sendCard(targetSession, t('worktree_header', { n: trees.length }), {
        kind: 'worktrees',
        buttons,
        paths: shown,
      })
      return undefined
    }

    case 'compact': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('history_none')
      try {
        const result = await ctx.compaction.compactNow(resolved.agent, AbortSignal.timeout(180_000))
        if (result === null) return t('compact_noop')
        return t('compact_done', { n: result.shadowedSeqs.length, tokens: result.shadowedTokenCount })
      } catch (error) {
        if (error instanceof ManualCompactionError) {
          return t('compact_fail', { detail: escapeHtml(error.code) })
        }
        return t('compact_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
      }
    }

    case 'archive': {
      const id = args.trim().length > 0 ? state.sessionByPrefix(args.trim()) : targetSession
      if (id === undefined) return t('archive_usage')
      state.setArchived(id, true)
      const thread = state.threadOf(id)
      if (thread !== undefined) {
        await deps.telegram.deleteForumTopic(deps.chatId, thread)
        state.clearThread(id)
      }
      return t('archive_done')
    }

    case 'unarchive': {
      const raw = args.trim()
      // An id or prefix resolves and wakes the session directly.
      if (raw.length > 0) {
        const id = state.sessionByPrefix(raw)
        if (id !== undefined) {
          state.setArchived(id, false)
          await deps.ensureThread(id)
          return t('unarchive_recreated')
        }
      } else if (targetSession !== undefined && state.isArchived(targetSession)) {
        state.setArchived(targetSession, false)
        await deps.ensureThread(targetSession)
        return t('unarchive_recreated')
      }
      // Nothing resolved: the picker of the archived, filtered when asked.
      const rows = archivedRows(deps, raw.toLowerCase())
      if (rows.length === 0) return t('unarchive_none')
      const rendered = renderUnarchive(rows, 0)
      await deps.sendCard(targetSession, `${t('unarchive_pick')}${rendered.text}`, rendered.payload)
      return undefined
    }

    case 'log': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const sessionQuery = ctx.get('sessionQuery') as SessionQueryLike | undefined
      if (sessionQuery === undefined) return t('log_unavailable')
      try {
        const snapshot = await sessionQuery.readSession(brandString<SessionId>(id))
        const events = [...snapshot.events].slice(-10)
        if (events.length === 0) return t('log_none')
        const lines = events.map((event) => {
          const record = event as { seq?: number, type?: string }
          return t('log_entry', { seq: record.seq ?? '?', type: escapeHtml(record.type ?? '?') })
        })
        return `${t('log_header', { n: events.length })}${lines.join('')}`
      } catch (error) {
        return t('log_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
      }
    }

    case 'ci': {
      const raw = args.trim()
      const repo = deps.config.ci?.repo ?? DEFAULT_REPO
      // A bare number is the run count; anything else filters by workflow.
      const count = Math.min(Math.max(Number(raw) || 6, 1), 30)
      const filter = raw.length > 0 && Number.isNaN(Number(raw)) ? raw.toLowerCase() : undefined
      try {
        const runs = await fetchRuns(repo, count, process.env.GITHUB_TOKEN)
        const shown = filter !== undefined
          ? runs.filter((run) => run.name.toLowerCase().includes(filter))
          : runs
        if (shown.length === 0 && filter !== undefined) {
          return t('ci_no_match', { filter: escapeHtml(raw) })
        }
        return formatRuns(shown, repo)
      } catch (error) {
        return t('ci_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
      }
    }

    case 'update': {
      const repo = deps.config.update?.repo ?? DEFAULT_UPDATE_REPO
      const branch = deps.config.update?.branch ?? DEFAULT_UPDATE_BRANCH
      const current = deps.installedVersion
      try {
        const info = await fetchUpdate(repo, branch, current, process.env.GITHUB_TOKEN)
        if (!info.behind) return t('update_current', { version: escapeHtml(current) })
        const ref = info.sha ?? branch
        return t('update_behind', {
          current: escapeHtml(current),
          latest: escapeHtml(info.latest),
          cmd: escapeHtml(`github:${repo}#${ref}`),
        })
      } catch (error) {
        return t('update_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
      }
    }

    case 'ciwatch': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const parsed = parseCiWatchArg(args)
      const repo = deps.config.ci?.repo ?? DEFAULT_REPO
      if (parsed.kind === 'bad') return t('ciwatch_bad')
      if (parsed.kind === 'off') {
        state.setCiWatch(id, undefined)
        return t('ciwatch_off')
      }
      if (parsed.kind === 'show') {
        const watch = state.ciWatchOf(id)
        return watch === undefined
          ? t('ciwatch_none', { repo: escapeHtml(repo) })
          : t('ciwatch_show', { repo: escapeHtml(repo), n: watch.minutes })
      }
      // The cursor starts now: only runs published after the subscription.
      state.setCiWatch(id, { minutes: parsed.minutes, since: Date.now() })
      return t('ciwatch_on', { repo: escapeHtml(repo), n: parsed.minutes })
    }

    case 'goal': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const goal = ctx.get('goal') as GoalServiceLike | undefined
      if (goal === undefined) return t('goal_unavailable')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('resume_none')
      const arg = args.trim()
      try {
        const current = goal.get(resolved.agent)
        if (arg.length === 0) return formatGoal(current)
        const space = arg.indexOf(' ')
        const verb = (space === -1 ? arg : arg.slice(0, space)).toLowerCase()
        const rest = space === -1 ? '' : arg.slice(space + 1).trim()
        if (verb === 'done' || verb === 'complete') {
          if (current === undefined) return t('goal_none')
          goal.complete(resolved.agent, current)
          return t('goal_done_msg')
        }
        if (verb === 'pause' || verb === 'resume' || verb === 'clear') {
          if (current === undefined) return t('goal_none')
          if (verb === 'pause') {
            goal.pause(resolved.agent, current)
            return t('goal_paused')
          }
          if (verb === 'resume') {
            goal.resume(resolved.agent, current)
            return t('goal_resumed')
          }
          goal.clear(resolved.agent, current)
          return t('goal_cleared')
        }
        if (verb === 'edit') {
          if (current === undefined) return t('goal_none')
          if (rest.length === 0) return t('goal_usage')
          goal.edit(resolved.agent, current, { objective: rest })
          return t('goal_edited')
        }
        if (current !== undefined) return t('goal_exists')
        const created = goal.create(resolved.agent, { objective: arg })
        return t('goal_created', { objective: escapeHtml(created.objective.slice(0, 200)) })
      } catch (error) {
        return t('goal_fail', { detail: escapeHtml(safe(error).slice(0, 200)) })
      }
    }

    case 'todo': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('resume_none')
      let latest: TodoItemLike[] | undefined
      for (const event of resolved.agent.session.snapshotEvents()) {
        // `todo/write` is merge-extensible, declared by the todo tool: read it
        // structurally so the bridge needs no runtime dependency on it.
        const record = event as { type: string, data?: { todos?: TodoItemLike[] } }
        if (record.type === 'todo/write' && Array.isArray(record.data?.todos)) latest = record.data.todos
      }
      return formatTodoList(latest ?? [])
    }

    case 'kill': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('kill_none')
      resolved.agent.cancel({ kind: 'user' })
      return t('kill_done')
    }

    case 'tasks': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      return listTasks(deps, id)
    }

    case 'newtask': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      return startWizard(deps, id, args.trim())
    }

    case 'taskcancel': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      return cancelTask(deps, id, args.trim())
    }

    case 'send': {
      const trimmed = args.trim()
      const space = trimmed.indexOf(' ')
      const prefix = space === -1 ? trimmed : trimmed.slice(0, space)
      const text = space === -1 ? '' : trimmed.slice(space + 1).trim()
      if (prefix.length === 0 || text.length === 0) return t('send_usage')
      const id = state.sessionByPrefix(prefix)
      if (id === undefined) return t('use_not_found')
      await deps.deliverPromptText(id, text)
      state.touchIdle(id)
      return t('send_done', { id: id.slice(0, 18), text: escapeHtml(text.slice(0, 90)) })
    }

    case 'sessions': {
      const sessionQuery = ctx.get('sessionQuery') as SessionQueryLike | undefined
      if (sessionQuery === undefined) return t('rebuild_fail', { detail: 'sessionQuery is not mounted' })
      let records: Array<{ header: { id: string } }>
      try {
        records = (await sessionQuery.listSessions())
          .filter((record) => record.header.origin !== 'subagent' && record.header.parentSession === undefined)
      } catch (error) {
        return t('rebuild_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
      }
      if (records.length === 0) return t('sessions_none')
      const liveIds = new Set(ctx.agents.list().map((agent): string => agent.session.id))
      const rowOf = (id: string, mapping: { archived?: boolean, title?: string } | undefined) => t('ls_entry', {
        dot: dotFor(id),
        id: id.slice(0, 18),
        live: liveIds.has(id) ? t('ls_live') : '',
        archived: mapping?.archived === true ? t('ls_archived') : '',
        title: escapeHtml((mapping?.title ?? '').slice(0, 40)),
      })
      const mapped = state.entries().sort((a, b) => (b[1].lastIdle ?? 0) - (a[1].lastIdle ?? 0)).slice(0, 15)
        .map(([id, mapping]) => rowOf(id, mapping))
      const rest: string[] = []
      for (const record of records) {
        if (rest.length >= 10) break
        if (state.has(record.header.id)) continue
        let title = ''
        try {
          title = (await sessionQuery.readTitle(brandString<SessionId>(record.header.id)))?.title.slice(0, 40) ?? ''
        } catch {
          /* an unreadable title stays blank; the id row still answers */
        }
        rest.push(rowOf(record.header.id, { title }))
      }
      const lines = [t('sessions_header', { total: records.length })]
      if (mapped.length > 0) lines.push(t('sessions_mapped', { n: mapped.length }), ...mapped)
      if (rest.length > 0) lines.push(t('sessions_rest', { n: records.length - state.size() }), ...rest)
      return lines.join('\n')
    }

    case 'projects': {
      const registry = ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
      if (registry === undefined) return t('projects_unavailable')
      const workspaces = [...registry.list()]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 12)
      if (workspaces.length === 0) return t('projects_none')
      const lines = workspaces.map((workspace) => t('projects_entry', {
        title: escapeHtml(workspace.title.slice(0, 40)),
        n: workspace.sessionIds.length,
        path: escapeHtml(shortPath(workspace.path, 44)),
      }))
      const buttons = workspaces.map((workspace, index) => ({
        text: `＋ ${workspace.title}`.slice(0, 60),
        callback: `p:${index}`,
      }))
      await deps.sendCard(targetSession, `${t('projects_header', { n: workspaces.length })}${lines.join('')}\n${t('projects_pick')}`, {
        kind: 'projects',
        buttons,
        paths: workspaces.map((workspace) => workspace.path),
      })
      return undefined
    }

    case 'context': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const meter = ctx.get('tokenMeter') as { measure: (session: unknown) => { totalTokens: number } } | undefined
      if (meter === undefined) return t('context_unavailable')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('history_none')
      const used = meter.measure(resolved.agent.session).totalTokens
      const window = resolved.agent.session.requestContext()?.contextWindow
      const compactions = resolved.agent.session.snapshotEvents()
        .filter((event) => event.type === 'compaction/summary')
      const lines = [t('context_header', { label: escapeHtml(label(id)) })]
      lines.push(t('context_tokens', {
        used,
        size: window ?? '?',
        pct: window === undefined ? '' : t('context_pct', { pct: Math.round((used / window) * 100) }),
      }))
      if (compactions.length > 0) {
        lines.push(t('context_compactions', { n: compactions.length }))
        const last = compactions[compactions.length - 1]
        if (last !== undefined) {
          const summaryText = last.data.summary
            .filter((block): block is { type: 'text', text: string } => block.type === 'text')
            .map((block) => block.text)
            .join('')
          lines.push(t('context_last_summary', { summary: escapeHtml(summaryText.slice(0, 220)) }))
        }
      }
      if (window !== undefined && used > window * 0.5) lines.push(t('context_hint'))
      return lines.join('')
    }

    case 'clearqueue': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('queue_none')
      resolved.agent.inbox.clear()
      return t('clearqueue_done')
    }

    case 'usage': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('usage_none')
      const agent = resolved.agent
      const header = agent.session.requestHeader()
      const parts: string[] = [t('usage_now_header', { label: escapeHtml(label(id)) })]
      if (header !== undefined) {
        parts.push(t('usage_route', { provider: escapeHtml(header.config.provider), model: escapeHtml(header.config.model) }))
      }
      parts.push(t('usage_status', {
        status: agent.status === 'running' ? t('usage_running') : t('usage_idle'),
      }))
      const usage = state.usageOf(id)
      if (usage.total !== undefined) {
        parts.push(t('usage_total', {
          in: usage.total.inputTokens,
          out: usage.total.outputTokens,
          total: usage.total.totalTokens,
        }))
      }
      if (usage.last !== undefined) {
        parts.push(t('usage_last', {
          in: usage.last.inputTokens,
          out: usage.last.outputTokens,
          total: usage.last.totalTokens,
        }))
      }
      try {
        const meter = ctx.get('tokenMeter') as { measure: (session: unknown) => { totalTokens: number } } | undefined
        const window = agent.session.requestContext()?.contextWindow
        if (meter !== undefined) {
          parts.push(t('usage_ctx', { used: meter.measure(agent.session).totalTokens, size: window ?? '?' }))
        }
      } catch {
        /* occupancy is a nicety; totals still answer the command */
      }
      return parts.join('')
    }

    case 'commands': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const commands = ctx.get('commands') as CommandsLike | undefined
      if (commands === undefined) return t('commands_unavailable')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('history_none')
      if (args.trim().startsWith('run')) {
        const rest = args.trim().slice(3).trim()
        const [name, ...tail] = rest.split(/\s+/)
        if (name === undefined || name.length === 0) return t('commands_run_usage')
        const line = `/${name}${tail.length > 0 ? ` ${tail.join(' ')}` : ''}`
        try {
          const execution = await commands.execute(resolved.agent, line, [], AbortSignal.timeout(180_000))
          if (execution === undefined) return t('commands_not_found', { name: escapeHtml(name) })
          if (execution.result.kind === 'error') {
            return t('commands_error', { text: escapeHtml(execution.result.text.slice(0, 400)) })
          }
          const text = execution.result.text ?? ''
          return text.length > 0
            ? t('commands_ok', { text: escapeHtml(text.slice(0, 1500)) })
            : t('commands_ok_plain')
        } catch (error) {
          return t('commands_error', { text: escapeHtml(safe(error).slice(0, 300)) })
        }
      }
      const list = commands.list(resolved.agent)
      if (list.length === 0) return t('commands_none')
      const shown = list.slice(0, 25)
      const lines = shown.map((descriptor) => t('commands_entry', {
        name: escapeHtml(descriptor.name.slice(0, 40)),
        desc: escapeHtml(descriptor.description.slice(0, 80)),
      }))
      const buttons = shown.map((descriptor, index) => ({
        text: `/${descriptor.name}`.slice(0, 60),
        callback: `r:${index}`,
      }))
      await deps.sendCard(targetSession, `${t('commands_header', { n: list.length })}${lines.join('')}\n${t('commands_pick')}`, {
        kind: 'commands',
        buttons,
        lines: shown.map((descriptor) => `/${descriptor.name}`),
      })
      return undefined
    }

    case 'perms': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const presets = ctx.get('permissionPresets') as PermissionPresetsLike | undefined
      if (presets === undefined) return t('perms_unavailable')
      const resolved = await deps.resolveAgent(id)
      if (resolved.agent === undefined) return resolved.refusal ?? t('history_none')
      const approval = ctx.get('approval') as { overrideOf: (session: unknown) => string | undefined } | undefined
      const sandbox = ctx.get('sandboxPolicy') as { overrideOf: (session: unknown) => string | undefined } | undefined
      const options = presets.catalog().options.slice(0, 12)
      const lines = [
        t('perms_header', { label: escapeHtml(label(id)) }),
        t('perms_current', { name: escapeHtml(presets.current(resolved.agent.session)) }),
        t('perms_approval', { policy: approval?.overrideOf(resolved.agent.session) ?? 'ask' }),
        t('perms_sandbox', { mode: sandbox?.overrideOf(resolved.agent.session) ?? 'default' }),
      ]
      if (options.length > 0) lines.push(t('perms_pick'))
      const buttons = options.map((option, index) => ({
        text: option.name.slice(0, 60),
        callback: `x:${index}`,
      }))
      await deps.sendCard(targetSession, lines.join(''), {
        kind: 'perms',
        buttons,
        values: options.map((option) => option.value),
      })
      return undefined
    }

    case 'skills': {
      const cwd = targetSession !== undefined
        ? (await deps.sessionCwd(targetSession)) ?? deps.workspaceDir()
        : deps.workspaceDir()
      const skills = ctx.get('skills') as SkillsLike | undefined
      if (skills === undefined) return t('skills_unavailable')
      const list = await skills.list({ cwd })
      if (list.length === 0) return t('skills_none')
      const shown = list.slice(0, 30)
      const lines = shown.map((skill) => t('skills_entry', {
        name: escapeHtml(skill.name.slice(0, 44)),
        desc: escapeHtml(skill.description.slice(0, 70)),
      }))
      const buttons = shown.map((skill, index) => ({
        text: skill.name.slice(0, 60),
        callback: `k:${index}`,
      }))
      await deps.sendCard(targetSession, `${t('skills_header', { n: list.length })}${lines.join('')}\n${t('skills_pick')}`, {
        kind: 'skills',
        buttons,
        names: shown.map((skill) => skill.name),
        cwd,
      })
      return undefined
    }

    case 'skill': {
      const trimmed = args.trim()
      const space = trimmed.indexOf(' ')
      const name = (space === -1 ? trimmed : trimmed.slice(0, space)).trim()
      const text = space === -1 ? '' : trimmed.slice(space + 1).trim()
      if (name.length === 0) return t('skill_usage')
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const skills = ctx.get('skills') as SkillsLike | undefined
      if (skills === undefined) return t('skills_unavailable')
      const cwd = (await deps.sessionCwd(id)) ?? deps.workspaceDir()
      const definition = await skills.get(name, { cwd })
      if (definition === undefined) return t('skill_not_found', { name: escapeHtml(name) })
      await deps.deliverPromptText(id, t('skill_frame', {
        name,
        content: definition.content,
        text: text.length > 0 ? text : t('skill_default_task'),
      }))
      state.touchIdle(id)
      return t('skill_sent', { name: escapeHtml(name) })
    }

    case 'agent':
    case 'agents': {
      const presets = ctx.get('agentPresets') as AgentPresetsLike | undefined
      if (presets === undefined) return t('agents_unavailable')
      const list = await presets.list()
      if (list.length === 0) return t('agents_none')
      const shown = list.slice(0, 15)
      const lines = shown.map((preset) => t('agents_entry', {
        name: escapeHtml((preset.name ?? preset.id).slice(0, 40)),
        desc: escapeHtml((preset.description ?? '').slice(0, 80)),
      }))
      const buttons = shown.map((preset, index) => ({
        text: (preset.name ?? preset.id).slice(0, 60),
        callback: `a:${index}`,
      }))
      await deps.sendCard(targetSession, `${t('agents_header', { n: list.length })}${lines.join('')}\n${t('agents_pick')}`, {
        kind: 'agents',
        buttons,
        ids: shown.map((preset) => preset.id),
      })
      return undefined
    }

    case 'menu': {
      const entries: Array<[string, string]> = [
        ['🧭', 'running'], ['📂', 'sessions'], ['📁', 'projects'], ['🧠', 'models'],
        ['📊', 'usage'], ['🧮', 'context'], ['📚', 'skills'], ['⏰', 'tasks'],
        ['📥', 'queue'], ['❓', 'help'],
      ]
      const buttons = entries.map(([emoji, command]) => ({
        text: `${emoji} ${command}`.slice(0, 60),
        callback: `c:${command}`,
      }))
      await deps.sendCard(targetSession, t('menu_header'), { kind: 'menu', buttons })
      return undefined
    }

    case 'status': {
      const report = deps.bridgeStatus()
      const root = state.rootSession()
      const lines = [
        t('status_header'),
        t('status_mode', { mode: escapeHtml(report.mode), profile: escapeHtml(report.profile) }),
        t('status_leader', { leader: report.leading ? t('status_yes') : t('status_no') }),
        t('status_mapped', { mapped: report.mapped, running: report.running }),
        t('status_root', { root: root !== undefined ? root.slice(0, 18) : t('status_root_none') }),
      ]
      if (deps.config.decisions === 'parallel' && report.remote !== undefined) {
        const remote = report.remote
        lines.push(t('status_remote', {
          stage: t(`remote_${remote.stage}`),
          handled: remote.handled,
          answered: remote.answered,
          delegated: remote.delegated,
          cancelled: remote.cancelled,
          error: remote.stage === 'reconnecting' && remote.lastError !== undefined
            ? t('status_remote_error', { error: escapeHtml(remote.lastError) })
            : '',
        }))
      }
      return lines.join('')
    }

    case 'delthread': {
      const id = args.trim().length > 0 ? state.sessionByPrefix(args.trim()) : targetSession
      if (id === undefined) return t('archive_usage')
      const thread = state.threadOf(id)
      if (thread !== undefined) {
        await deps.telegram.deleteForumTopic(deps.chatId, thread)
        state.clearThread(id)
      }
      return t('delthread_done')
    }

    case 'files': {
      const fs = ctx.get('fs') as FileSystemLike | undefined
      if (fs === undefined) return t('files_unavailable')
      const raw = args.trim()
      const cwd = targetSession !== undefined
        ? (await deps.sessionCwd(targetSession)) ?? deps.workspaceDir()
        : deps.workspaceDir()
      const absolute = raw.length === 0 ? cwd : isAbsolute(raw) ? raw : join(cwd, raw)
      try {
        const target = await fs.resolve(absolute, { cwd })
        const rendered = await renderFileBrowser(fs, target)
        await deps.sendCard(targetSession, rendered.text, rendered.payload)
        return undefined
      } catch (error) {
        return t('files_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
      }
    }

    case 'ffind': {
      const query = args.trim()
      if (query.length === 0) return t('ffind_usage')
      const fs = ctx.get('fs') as FileSystemLike | undefined
      if (fs === undefined) return t('files_unavailable')
      const cwd = targetSession !== undefined
        ? (await deps.sessionCwd(targetSession)) ?? deps.workspaceDir()
        : deps.workspaceDir()
      try {
        const target = await fs.resolve(cwd, { cwd })
        const found = await findEntries((dir) => fs.listDir(dir), target, query, {
          maxDepth: 4,
          maxDirs: 150,
          maxResults: 15,
        })
        if (found.length === 0) return t('ffind_none', { query: escapeHtml(query) })
        const lines = found.map((entry) => t('ffind_entry', {
          path: escapeHtml(shortPath(entry.displayPath, 58)),
          size: entry.size !== undefined ? ` · ${String(entry.size)}` : '',
        }))
        return `${t('ffind_header', { n: found.length, query: escapeHtml(query) })}${lines.join('')}`
      } catch (error) {
        return t('files_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
      }
    }

    case 'instructions': {
      const id = targetSession
      if (id === undefined) return t('msg_no_target')
      const fs = ctx.get('fs') as FileSystemLike | undefined
      if (fs === undefined) return t('files_unavailable')
      const cwd = (await deps.sessionCwd(id)) ?? deps.workspaceDir()
      const arg = args.trim()
      try {
        const target = await fs.resolve(join(cwd, 'AGENTS.local.md'), { cwd })
        if (arg === 'clear' || arg === 'limpiar') {
          await fs.writeText(target, '')
          return t('instructions_cleared')
        }
        if (arg.startsWith('add') && arg.length > 4) {
          const text = arg.slice(4).trim()
          if (text.length === 0) return t('instructions_usage')
          let current = ''
          try {
            current = await fs.readText(target)
          } catch {
            /* no file yet: the note starts it */
          }
          await fs.writeText(target, `${current.trim().length > 0 ? `${current.trimEnd()}\n` : ''}- ${text}\n`)
          return t('instructions_added', { text: escapeHtml(text.slice(0, 90)) })
        }
        if (arg.length > 0) return t('instructions_usage')
        let current: string
        try {
          current = (await fs.readText(target)).trim()
        } catch {
          return t('instructions_none')
        }
        if (current.length === 0) return t('instructions_none')
        return t('instructions_body', {
          cwd: escapeHtml(shortPath(cwd, 40)),
          content: escapeHtml(current.slice(0, 2400)),
        })
      } catch (error) {
        return t('instructions_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
      }
    }

    case 'config': {
      const arg = args.trim()
      if (arg.startsWith('model')) {
        const rest = arg.slice(5).trim()
        if (rest.length === 0) {
          const selection = ctx.agentDefaultModel.currentSelection()
          const routes: ModelRoute[] = []
          for (const provider of ctx.llm.listProviders()) {
            for (const model of await ctx.llm.listModels(provider.id)) {
              routes.push({ provider: provider.id, model: model.id })
            }
          }
          await deps.sendModelPicker(targetSession, t('config_model_current', {
            provider: escapeHtml(selection.provider),
            model: escapeHtml(selection.model),
          }), routes, 'default')
          return undefined
        }
        const parsed = parseModelArg(rest)
        if (parsed === undefined) return t('config_model_usage')
        try {
          const current = ctx.agentDefaultModel.currentSelection()
          await ctx.agentDefaultModel.saveSelection({
            provider: parsed.provider,
            model: parsed.model,
            ...(current.reasoningEffort !== undefined ? { reasoningEffort: current.reasoningEffort } : {}),
          })
          return t('config_model_set', { provider: escapeHtml(parsed.provider), model: escapeHtml(parsed.model) })
        } catch (error) {
          return t('config_model_fail', { detail: escapeHtml(safe(error).slice(0, 160)) })
        }
      }
      if (arg.length > 0) return t('config_usage')
      const selection = ctx.agentDefaultModel.currentSelection()
      return [
        t('config_header'),
        t('config_model_line', {
          provider: escapeHtml(selection.provider),
          model: escapeHtml(selection.model),
          effort: selection.reasoningEffort !== undefined
            ? t('config_effort', { effort: escapeHtml(selection.reasoningEffort) })
            : '',
        }),
        t('config_facts', {
          mode: escapeHtml(deps.config.mode),
          mirror: escapeHtml(deps.config.mirror),
          decisions: escapeHtml(deps.config.decisions),
          locale: deps.config.locale,
          days: deps.config.archiveAfterDays,
        }),
      ].join('')
    }

    case 'fork': {
      const id = args.trim().length > 0 ? state.sessionByPrefix(args.trim()) : targetSession
      if (id === undefined) return t('fork_usage')
      const outcome = await deps.forkSession(id)
      if ('error' in outcome && outcome.error === 'no-turn') return t('fork_no_turn')
      if ('refusal' in outcome) return outcome.refusal
      if (!('id' in outcome)) return t('fork_usage')
      const parentTitle = state.titleOf(id) ?? id.slice(0, 18)
      state.setTitle(outcome.id, `🌱 ${parentTitle}`.slice(0, 60))
      void deps.ensureThread(outcome.id)
      return t('fork_done', { id: outcome.id })
    }

    case 'locale': {
      const wanted = args.trim().toLowerCase()
      if (wanted !== 'es' && wanted !== 'en') return t('locale_usage')
      setLocale(wanted)
      state.setSavedLocale(wanted)
      deps.config.locale = wanted
      return t('locale_done', { locale: wanted })
    }

    case 'macro': {
      const raw = args.trim()
      const space = raw.indexOf(' ')
      const sub = (space === -1 ? raw : raw.slice(0, space)).toLowerCase()
      const rest = space === -1 ? '' : raw.slice(space + 1).trim()
      if (sub === 'save') {
        const divider = rest.indexOf(' ')
        const name = divider === -1 ? rest : rest.slice(0, divider)
        const text = divider === -1 ? '' : rest.slice(divider + 1).trim()
        if (name.length === 0 || text.length === 0) return t('macro_save_usage')
        deps.macros.save(name, text)
        return t('macro_saved', { name: escapeHtml(name) })
      }
      if (sub === 'list') {
        const names = deps.macros.names()
        if (names.length === 0) return t('macro_none')
        const lines = names.map((name) => `\n• <code>${escapeHtml(name)}</code>`)
        return `${t('macro_list_header', { n: names.length })}${lines.join('')}`
      }
      if (sub === 'del' || sub === 'delete') {
        if (rest.length === 0) return t('macro_del_usage')
        return deps.macros.delete(rest)
          ? t('macro_deleted', { name: escapeHtml(rest) })
          : t('macro_not_found', { name: escapeHtml(rest) })
      }
      if (sub === 'run') {
        if (rest.length === 0) return t('macro_run_usage')
        const macro = deps.macros.get(rest)
        if (macro === undefined) return t('macro_not_found', { name: escapeHtml(rest) })
        const id = targetSession
        if (id === undefined) return t('msg_no_target')
        await deps.deliverPromptText(id, macro.text)
        state.touchIdle(id)
        return t('macro_ran', { name: escapeHtml(rest) })
      }
      return t('macro_usage')
    }

    case 'recent': {
      const entries = deps.recents.list(10)
      if (entries.length === 0) return t('recent_none')
      const buttons = entries.map((entry, index) => ({
        text: `↪️ ${entry.text.replace(/\s+/g, ' ')}`.slice(0, 60),
        callback: `re:${index}`,
      }))
      const lines = entries.map((entry) => {
        const label = (state.titleOf(entry.session) ?? entry.session.slice(0, 18)).slice(0, 30)
        return t('recent_entry', { label: escapeHtml(label), text: escapeHtml(entry.text.slice(0, 90)) })
      })
      await deps.sendCard(targetSession, `${t('recent_header', { n: entries.length })}${lines.join('')}`, {
        kind: 'recent',
        buttons,
        entries,
      })
      return undefined
    }

    case 'watch': {
      const arg = args.trim()
      if (arg.length === 0) {
        const selection = state.watchOf()
        return selection.mode === 'all' ? t('watch_show_all')
          : selection.mode === 'off' ? t('watch_show_off')
          : t('watch_show_one', { id: (selection.session ?? '?').slice(0, 24) })
      }
      const mode = arg.toLowerCase()
      if (mode === 'all') {
        state.setWatch({ mode: 'all' })
        return t('watch_all')
      }
      if (mode === 'off') {
        state.setWatch({ mode: 'off' })
        return t('watch_off')
      }
      const id = state.sessionByPrefix(arg)
      if (id === undefined) return t('use_not_found')
      state.setWatch({ mode: 'one', session: id })
      return t('watch_one', { id: id.slice(0, 24) })
    }

    default:
      return t('unknown_command', { cmd: escapeHtml(command) })
  }
}

// ── button cards and their callbacks ────────────────────────────────────────

/** Commands a menu button may run; any other `c:` payload falls through. */
const MENU_COMMANDS = new Set([
  'running', 'sessions', 'projects', 'models', 'usage', 'context', 'skills', 'tasks', 'queue',
  'dashboard', 'log', 'ci', 'help',
])

/** The largest file a `/files` tap downloads as a document, in bytes. */
const FILE_DOWNLOAD_CAP = 256 * 1024

/** One directory listing as a card: its text, its buttons, and the entries they address. */
async function renderFileBrowser(
  fs: FileSystemLike,
  target: FsTargetLike,
): Promise<{ text: string, payload: CardPayload }> {
  const entries = await fs.listDir(target)
  const sorted = [...entries].sort((a, b) =>
    (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name))
  const shown: FsCardEntry[] = sorted.slice(0, 40).map((entry) => ({
    name: entry.name,
    type: entry.type,
    ...(entry.size !== undefined ? { size: entry.size } : {}),
    target: entry.target,
  }))
  // The up-button: one synthetic entry appended last, so a tap climbs out.
  const parent = dirname(target.displayPath)
  if (parent !== target.displayPath) {
    try {
      shown.push({ name: '..', type: 'directory', target: await fs.resolve(parent) })
    } catch {
      /* a directory whose parent will not resolve loses the up-button, not the listing */
    }
  }
  const lines = shown.map((entry) => entry.type === 'directory'
    ? `\n📁 ${escapeHtml(entry.name)}`
    : `\n📄 ${escapeHtml(entry.name)}${entry.size !== undefined ? ` · ${String(entry.size)}` : ''}`)
  const buttons = shown.map((entry, index) => ({
    text: `${entry.type === 'directory' ? '📁' : '📄'} ${entry.name}`.slice(0, 60),
    callback: `f:${index}`,
  }))
  return {
    text: `${t('files_dir', { path: escapeHtml(shortPath(target.displayPath, 50)) })}${lines.join('')}`,
    payload: { kind: 'files', buttons, entries: shown },
  }
}

/**
 * One tap on a card the bridge drew. The card's state rides the message id, so
 * a tap only ever addresses the card it lives in.
 * @returns true when the payload belonged to a bridge card — answered, refused,
 *   or failed alike — and the tap needs no other handler.
 */
export async function handleCardCallback(
  deps: CommandDeps,
  payload: string,
  card: CardPayload,
  messageId: number | undefined,
  cqId: string,
  target: string,
): Promise<boolean> {
  const { ctx, state } = deps
  const session = target.length > 0 ? target : undefined
  const answer = (text?: string, alert = false): Promise<void> =>
    deps.telegram.answerCallbackQuery(cqId, text, alert).catch(() => undefined)
  /** Resolve `<prefix><index>` against a list the card carries; undefined when the payload is not that prefix. */
  const pick = (prefix: string, list: ReadonlyArray<string>): string | undefined => {
    if (!payload.startsWith(prefix)) return undefined
    const index = Number(payload.slice(prefix.length))
    if (!Number.isInteger(index) || index < 0) return undefined
    return list[index]
  }

  if (payload.startsWith('c:')) {
    const command = payload.slice(2)
    if (!MENU_COMMANDS.has(command)) return false
    await answer()
    const reply = await handleCommand(deps, command, '', session)
    if (reply !== undefined) await deps.sendText(session, reply)
    return true
  }

  if (payload.startsWith('p:')) {
    if (card.kind !== 'projects') return false
    const path = pick('p:', card.paths)
    if (path === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    await answer()
    try {
      const sessionId = await deps.createSession(path)
      void deps.ensureThread(sessionId)
      if (messageId !== undefined) {
        await deps.rebindCard(messageId, t('projects_created', {
          id: sessionId,
          title: escapeHtml(basename(path)),
        }), { kind: 'projects', buttons: card.buttons, paths: card.paths })
      }
    } catch (error) {
      if (messageId !== undefined) {
        await deps.rebindCard(messageId, t('projects_fail', { detail: escapeHtml(safe(error).slice(0, 200)) }), card)
      }
    }
    return true
  }

  if (payload.startsWith('k:')) {
    if (card.kind !== 'skills') return false
    const name = pick('k:', card.names)
    if (name === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    const skills = ctx.get('skills') as SkillsLike | undefined
    if (skills === undefined) {
      await answer(t('skills_unavailable'))
      return true
    }
    const definition = await skills.get(name, { cwd: card.cwd })
    if (definition === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    await answer()
    if (messageId !== undefined) {
      await deps.rebindCard(messageId, t('skills_detail', {
        name: escapeHtml(definition.name.slice(0, 60)),
        desc: escapeHtml(definition.description.slice(0, 200)),
        when: definition.whenToUse !== undefined
          ? t('skills_when', { when: escapeHtml(definition.whenToUse.slice(0, 200)) })
          : '',
        content: escapeHtml(definition.content.slice(0, 1200)),
      }), card)
    }
    return true
  }

  if (payload.startsWith('a:')) {
    if (card.kind !== 'agents') return false
    const id = pick('a:', card.ids)
    if (id === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    if (session === undefined) {
      await answer(t('msg_no_target'))
      return true
    }
    const presets = ctx.get('agentPresets') as AgentPresetsLike | undefined
    if (presets === undefined) {
      await answer(t('agents_unavailable'))
      return true
    }
    const resolved = await deps.resolveAgent(session)
    if (resolved.agent === undefined) {
      await answer(resolved.refusal ?? t('resume_none'))
      return true
    }
    try {
      await presets.select(resolved.agent, id)
      await answer()
      if (messageId !== undefined) {
        await deps.rebindCard(messageId, t('agents_selected', { name: escapeHtml(id) }), card)
      }
    } catch (error) {
      await answer(t('agents_error', { detail: safe(error).slice(0, 160) }), true)
    }
    return true
  }

  if (payload.startsWith('x:')) {
    if (card.kind !== 'perms') return false
    const value = pick('x:', card.values)
    if (value === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    if (session === undefined) {
      await answer(t('msg_no_target'))
      return true
    }
    const presets = ctx.get('permissionPresets') as PermissionPresetsLike | undefined
    if (presets === undefined) {
      await answer(t('perms_unavailable'))
      return true
    }
    const resolved = await deps.resolveAgent(session)
    if (resolved.agent === undefined) {
      await answer(resolved.refusal ?? t('resume_none'))
      return true
    }
    try {
      presets.set(resolved.agent.session, value)
      await answer()
      if (messageId !== undefined) {
        await deps.rebindCard(messageId, t('perms_done', { name: escapeHtml(value) }), card)
      }
    } catch (error) {
      await answer(t('perms_error', { detail: safe(error).slice(0, 160) }), true)
    }
    return true
  }

  if (payload.startsWith('r:')) {
    if (card.kind !== 'commands') return false
    const line = pick('r:', card.lines)
    if (line === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    if (session === undefined) {
      await answer(t('msg_no_target'))
      return true
    }
    const commands = ctx.get('commands') as CommandsLike | undefined
    if (commands === undefined) {
      await answer(t('commands_unavailable'))
      return true
    }
    const resolved = await deps.resolveAgent(session)
    if (resolved.agent === undefined) {
      await answer(resolved.refusal ?? t('resume_none'))
      return true
    }
    try {
      const execution = await commands.execute(resolved.agent, line, [], AbortSignal.timeout(180_000))
      const output = execution?.result.text ?? ''
      const text = execution === undefined
        ? t('commands_not_found_plain')
        : execution.result.kind === 'error'
          ? t('commands_error', { text: escapeHtml(output.slice(0, 500)) })
          : output.length > 0
            ? t('commands_ok', { text: escapeHtml(output.slice(0, 1500)) })
            : t('commands_ok_plain')
      await answer()
      if (messageId !== undefined) await deps.rebindCard(messageId, text, card)
    } catch (error) {
      await answer(t('commands_error', { text: safe(error).slice(0, 200) }), true)
    }
    return true
  }

  if (payload.startsWith('f:')) {
    if (card.kind !== 'files') return false
    const index = Number(payload.slice(2))
    if (!Number.isInteger(index) || index < 0 || index >= card.entries.length) {
      await answer(t('form_inactive'))
      return true
    }
    const entry = card.entries[index]
    if (entry === undefined) return true
    const fs = ctx.get('fs') as FileSystemLike | undefined
    if (fs === undefined) {
      await answer(t('files_unavailable'))
      return true
    }
    if (entry.type === 'directory') {
      try {
        const rendered = await renderFileBrowser(fs, entry.target)
        await answer()
        if (messageId !== undefined) await deps.rebindCard(messageId, rendered.text, rendered.payload)
      } catch (error) {
        await answer(t('files_fail', { detail: safe(error).slice(0, 120) }), true)
      }
      return true
    }
    if (entry.size !== undefined && entry.size > FILE_DOWNLOAD_CAP) {
      await answer(t('files_too_big', { kb: Math.round(entry.size / 1024) }), true)
      return true
    }
    try {
      const content = await fs.readText(entry.target)
      const safeName = entry.name.replace(/[^\w.-]+/g, '_').slice(0, 60)
      const path = join(tmpdir(), `tg-file-${Date.now()}-${safeName}`)
      writeFileSync(path, content, 'utf-8')
      const thread = session !== undefined ? state.threadOf(session) : undefined
      await deps.telegram.sendDocument(deps.chatId, path, {
        ...(thread === undefined ? {} : { messageThreadId: thread }),
      })
      await answer(t('files_sent', { name: entry.name.slice(0, 60) }))
    } catch (error) {
      await answer(t('files_fail', { detail: safe(error).slice(0, 160) }), true)
    }
    return true
  }

  if (payload.startsWith('u:') || payload.startsWith('ua:')) {
    if (card.kind !== 'unarchive') return false
    // Page navigation: redraw with the live rows, keeping the card's query.
    if (payload.startsWith('ua:')) {
      const page = Number(payload.slice(3))
      if (!Number.isInteger(page) || page < 0 || page === card.page) {
        await answer(t('form_inactive'))
        return true
      }
      const rows = archivedRows(deps, card.query)
      const total = Math.max(1, Math.ceil(rows.length / UNARCHIVE_PAGE))
      if (page >= total) {
        await answer(t('form_inactive'))
        return true
      }
      const rendered = renderUnarchive(rows, page)
      await answer()
      if (messageId !== undefined) {
        await deps.rebindCard(messageId, `${t('unarchive_pick')}${rendered.text}`, rendered.payload)
      }
      return true
    }
    const index = Number(payload.slice(2))
    const id = Number.isInteger(index) ? card.candidates[index] : undefined
    if (id === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    await answer()
    deps.state.setArchived(id, false)
    void deps.ensureThread(id)
    if (messageId !== undefined) {
      await deps.rebindCard(messageId, t('unarchive_recreated'), card)
    }
    return true
  }

  if (payload.startsWith('n:')) {
    if (card.kind !== 'newsession') return false
    const index = Number(payload.slice(2))
    const path = Number.isInteger(index) ? card.paths[index] : undefined
    if (path === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    await answer()
    try {
      const sessionId = await deps.createSession(path)
      // The title pins before the thread exists, so the topic is born named.
      deps.state.setTitle(sessionId, card.title.slice(0, 60))
      void deps.ensureThread(sessionId)
      if (messageId !== undefined) {
        await deps.rebindCard(messageId, t('new_done', { id: sessionId, dir: escapeHtml(shortPath(path, 46)) }), card)
      }
    } catch (error) {
      if (messageId !== undefined) {
        await deps.rebindCard(messageId, t('new_fail', { detail: escapeHtml(safe(error).slice(0, 160)) }), card)
      }
    }
    return true
  }

  if (payload.startsWith('dr:') || payload.startsWith('de:')) {
    if (card.kind !== 'diff') return false
    const hash = payload.slice(3)
    const hunk = card.hunks.find((candidate) => candidate.hash === hash)
    if (hunk === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    if (payload.startsWith('de:')) {
      await answer()
      await deps.sendText(card.session, `<pre>${escapeHtml(hunk.hunk.slice(0, 3500))}</pre>`)
      return true
    }
    const shell = deps.shell()
    if (shell === undefined) {
      await answer(t('shell_unavailable'), true)
      return true
    }
    const cwd = (await deps.sessionCwd(card.session)) ?? deps.workspaceDir()
    const current = await runGit(shell, cwd, ['diff'])
    if (current.kind === 'unavailable') {
      await answer(t('shell_unavailable'), true)
      return true
    }
    // The card may be older than the file: revert only a hunk that still
    // exists verbatim in the current diff.
    const fresh = splitDiff(current.stdout).find((candidate) => candidate.hash === hash)
    if (fresh === undefined) {
      await answer(t('diff_stale'), true)
      return true
    }
    const patchPath = join(tmpdir(), `tg-hunk-${Date.now()}.patch`)
    writeFileSync(patchPath, hunkPatch(fresh), 'utf-8')
    try {
      const applied = await runShell(shell, `git apply -R --recount --whitespace=nowarn "${patchPath}"`, cwd, deps.config.shellTimeoutMs)
      if (applied.kind === 'unavailable') {
        await answer(t('shell_unavailable'), true)
        return true
      }
      if (applied.exitCode !== 0) {
        await answer(t('diff_revert_fail', { detail: escapeHtml(shellError(applied).slice(0, 150)) }), true)
      } else {
        await answer(t('diff_reverted'))
      }
    } finally {
      rmSync(patchPath, { force: true })
    }
    return true
  }

  if (payload.startsWith('q:')) {
    if (card.kind !== 'queue') return false
    if (session === undefined) {
      await answer(t('msg_no_target'))
      return true
    }
    const resolved = await deps.resolveAgent(session)
    if (resolved.agent === undefined) {
      await answer(resolved.refusal ?? t('resume_none'), true)
      return true
    }
    const inbox = resolved.agent.inbox as InboxLike
    /** Redraw the card with the inbox's live state (or empty it). */
    const redraw = async (): Promise<void> => {
      const rendered = renderQueue(inbox)
      if (messageId === undefined) return
      if (rendered === undefined) {
        await deps.rebindCard(messageId, t('queue_none'), card)
        return
      }
      await deps.rebindCard(messageId, rendered.text, {
        kind: 'queue',
        buttons: rendered.buttons,
        items: rendered.items,
      })
    }
    const verb = payload.slice(2)
    if (verb === 'order') {
      // Replay the card's arrangement: one durable splice per pending list.
      inbox.splice('next-step', 0, inbox.nextStep.length,
        card.items.filter((item) => item.target === 'next-step').map((item) => item.message))
      inbox.splice('next-turn', 0, inbox.nextTurn.length,
        card.items.filter((item) => item.target === 'next-turn').map((item) => item.message))
      await answer()
      await redraw()
      return true
    }
    const sep = verb.indexOf(':')
    const op = sep === -1 ? '' : verb.slice(0, sep)
    const index = sep === -1 ? NaN : Number(verb.slice(sep + 1))
    const item = ['u', 'd', 'f', 'x', 'e'].includes(op) && Number.isInteger(index) ? card.items[index] : undefined
    if (item === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    if (op === 'e') {
      deps.armInboxReplace(session, String(item.message.id))
      await answer(t('queue_edit_armed'))
      return true
    }
    const list = item.target === 'next-step' ? inbox.nextStep : inbox.nextTurn
    const pos = list.findIndex((message) => message.id === item.message.id)
    if (pos === -1) {
      await answer(t('queue_invalid'), true)
      await redraw()
      return true
    }
    if (op === 'x') {
      inbox.remove(item.message.id)
      await answer()
      await redraw()
      return true
    }
    if ((op === 'u' && pos > 0) || (op === 'd' && pos < list.length - 1) || op === 'f') {
      const [moved] = inbox.splice(item.target, pos, 1, [])
      const target = op === 'u' ? pos - 1 : op === 'd' ? pos + 1 : 0
      inbox.splice(item.target, target, 0, moved === undefined ? [] : [moved])
      await answer()
      await redraw()
      return true
    }
    await answer(t('form_inactive'))
    return true
  }

  if (payload.startsWith('re:')) {
    if (card.kind !== 'recent') return false
    const index = Number(payload.slice(3))
    const entry = Number.isInteger(index) ? card.entries[index] : undefined
    if (entry === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    await answer()
    // The re-send goes to the session that first received the prompt; the
    // delivery records it again, exactly like /macro run.
    await deps.deliverPromptText(entry.session, entry.text)
    return true
  }

  if (payload.startsWith('shok:') || payload.startsWith('shno:')) {
    if (card.kind !== 'sh') return false
    const index = Number(payload.slice(5))
    const item = Number.isInteger(index) ? card.items[index] : undefined
    if (item === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    if (payload.startsWith('shno:')) {
      await answer()
      if (messageId !== undefined) {
        await deps.rebindCard(messageId, t('sh_cancelled'), { kind: 'sh', buttons: [], items: card.items })
      }
      return true
    }
    await answer()
    if (messageId !== undefined) {
      await deps.rebindCard(messageId, t('sh_sent'), { kind: 'sh', buttons: [], items: card.items })
    }
    await runShellCommand(deps, item.command, item.cwd, session)
    return true
  }

  if (payload.startsWith('gd:')) {
    if (card.kind !== 'gitdiff') return false
    if (session === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    const shell = deps.shell()
    if (shell === undefined) {
      await answer(t('shell_unavailable'), true)
      return true
    }
    const cwd = (await deps.sessionCwd(session)) ?? deps.workspaceDir()
    await answer(t('gitdiff_loading'))
    const diff = await runGit(shell, cwd, ['diff'])
    if (diff.kind === 'unavailable') {
      await deps.sendText(session, t('shell_unavailable'))
      return true
    }
    if (diff.exitCode !== 0) {
      await deps.sendText(session, t('git_fail', { detail: escapeHtml(shellError(diff)) }))
      return true
    }
    const patch = diff.stdout.trim()
    if (patch.length === 0) {
      await deps.sendText(session, t('gitdiff_clean'))
      return true
    }
    // Full patch as a downloadable .patch; a short preview rides inline.
    const tmp = join(tmpdir(), `tg-diff-${Date.now()}.patch`)
    writeFileSync(tmp, patch, 'utf-8')
    try {
      const preview = patch.length > 1500
        ? `${patch.slice(0, 1500)}\n${t('gitdiff_preview_cut')}`
        : patch
      const thread = state.threadOf(session)
      await deps.telegram.sendMessage(deps.chatId, `<pre>${escapeHtml(preview)}</pre>`, {
        parseMode: 'HTML',
        ...(thread === undefined ? {} : { messageThreadId: thread }),
      })
      await deps.telegram.sendDocument(deps.chatId, tmp, {
        ...(thread === undefined ? {} : { messageThreadId: thread }),
      })
    } finally {
      rmSync(tmp, { force: true })
    }
    return true
  }

  if (payload.startsWith('w:')) {
    if (card.kind !== 'worktrees') return false
    const path = pick('w:', card.paths)
    if (path === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    await answer(t('worktree_opening'))
    try {
      const sessionId = await deps.createSession(path)
      void deps.ensureThread(sessionId)
      if (messageId !== undefined) {
        await deps.rebindCard(messageId, t('projects_created', {
          id: sessionId,
          title: escapeHtml(basename(path)),
        }), card)
      }
    } catch (error) {
      if (messageId !== undefined) {
        await deps.rebindCard(messageId, t('worktree_open_fail', { detail: escapeHtml(safe(error).slice(0, 160)) }), card)
      }
    }
    return true
  }

  if (payload.startsWith('h:') || payload === 'hb:') {
    if (card.kind !== 'help') return false
    if (messageId === undefined) return true
    const back = { text: t('help_back'), callback: 'hb:' }
    // The back button redraws the entry list; an entry tap renders that
    // command's own manual section, re-read at tap time.
    if (payload === 'hb:') {
      await answer()
      await deps.rebindCard(messageId, t('help_pick'), { kind: 'help', buttons: card.buttons, commands: card.commands })
      return true
    }
    const index = Number(payload.slice(2))
    const command = card.commands[index]
    if (command === undefined) {
      await answer(t('form_inactive'))
      return true
    }
    const manual = readManual(locale())
    const section = manual !== undefined
      ? parseManualSections(manual).find((candidate) => candidate.command === command)
      : undefined
    await answer()
    if (section === undefined) {
      await deps.rebindCard(messageId, t('help_detail_none', { cmd: escapeHtml(command) }), {
        kind: 'help',
        buttons: [back],
        commands: card.commands,
      })
      return true
    }
    await deps.rebindCard(messageId, manualToHtml(`${section.title}\n\n${section.body}`), {
      kind: 'help',
      buttons: [back],
      commands: card.commands,
    })
    return true
  }

  return false
}

