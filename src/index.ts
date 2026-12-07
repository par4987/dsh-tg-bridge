/**
 * dsh-tg-bridge — a Telegram surface for DeepSeek Harness sessions.
 *
 * One forum thread per session: writing in a thread prompts the agent, the
 * turn renders back live (text, reasoning, tool cards, diffs), questions and
 * permission asks arrive as inline keyboards, media travels both ways, and
 * the whole thing runs inside the harness process — the same composition the
 * Web UI and every other profile drives, over the documented extension
 * points:
 *
 *   - durable facts: `session/event` (turns, settlements, tool activity);
 *   - live deltas: `agent/assistant-stream` frames;
 *   - input: `Agent.followup()` / `Agent.steer()`;
 *   - decisions: the `approval/request` and `user-questions/request`
 *     waterfalls, claimed only for sessions this bridge mirrors.
 *
 * A cross-process lock elects one poll owner: several profiles may load this
 * bundle at once, and Telegram answers a second `getUpdates` with 409.
 *
 * @module dsh-tg-bridge
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
// Side-effect type imports: declaration-merge the waterfalls answered below
// and the default-model service the bridge reads.
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, expandAssistantStream, type ContentBlock, type LlmCallConfig, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { AgentHandle, AgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionLogOffset, type SessionId, type Session } from '@deepseek-ai/dsh-session'
import type { ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import type { AskUserQuestionRequestEvent } from '@deepseek-ai/dsh-user-questions/types'
import { AttachmentStore, type FileAttachmentRef, type SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
// Side-effect type import: declares ctx.sessionPersistence for the injected service.
import type {} from '@deepseek-ai/dsh-session-persistence'
// Side-effect type import: declares ctx.setInterval (the timer plugin base composes).
import type {} from '@deepseek-ai/cordis-plugin-timer'
import { Telegram, DryRunTelegram, type Update } from './telegram.ts'
import { MessageCards, chunkButtons } from './cards.ts'
import { providerModels, providersOf, renderModelPicker, type ModelPickerState, type ReasoningInfo } from './models.ts'
import { Config, requireChatId, resolveToken } from './config.ts'
import { BridgeState } from './state.ts'
import { TurnRenderer } from './stream.ts'
import { AnswererHub } from './answerers.ts'
import { attachRemoteAnswerer, createRemoteAnswererStatus, type RemoteAnswererStatus } from './remoteclient.ts'
import {
  handleCommand, handleCardCallback,
  type CardButton, type CardPayload, type CommandDeps, type ForkOutcome, type ResolvedAgent,
} from './commands.ts'
import { feedWizard } from './wizard.ts'
import { acquireLock, beatProfile, clearProfileBeat, heartbeat, isElsewhereLive, releaseLock, LOCK_INTERVAL_MS } from './ownership.ts'
import type { ShellLike } from './shellrun.ts'
import { downloadsDir, decodeText, isTextLike, saveBinary, DOC_MAX_CHARS } from './ingest.ts'
import { sttAvailable, transcribeFile } from './stt.ts'
import { MacroStore } from './macros.ts'
import { RecentStore } from './recent.ts'
import { DashboardStore, renderDashboard, type DashboardFacts } from './dashboard.ts'
import { describeReplyTarget, extractFilePaths, isForumEcho, selectImages, withReplyContext, type ReplyLabels, type ReplyTarget } from './media-out.ts'
import { DEFAULT_REPO, fetchRuns, formatRuns } from './ci.ts'
import { dueWatches, newRunsSince } from './ciwatch.ts'
import { chunkHtml, escapeHtml } from './render.ts'
import { locale, setLocale, t } from './locale.ts'
import { safe, type LogFn } from './log.ts'

export const name = 'tg-bridge'
/**
 * Core services every base-backed profile composes; the timer plugin owns the
 * election interval's cleanup and agent-default-model supplies the route for
 * bridge-created sessions. Headless disposes the tree before exit, so the
 * poll's disposer settles on the way out.
 */
export const inject = ['agentDefaultModel', 'agents', 'llm', 'sessionPersistence', 'sessions', 'timer']
export { Config }

const REASONING_PREFIX = '💭 '

/**
 * The installed package version, read beside the bundle: the repo root under
 * a source launch, the package root under an installed one. An unreadable
 * manifest reports a sentinel rather than failing the bridge.
 */
function installedVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version?: string }
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** Block identity within one turn/step, shared by the live and settlement paths. */
function blockKey(turn: number, step: number, index: number): string {
  return `${turn}:${step}:${index}`
}

/** Text content of a block list, in order. */
function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is { type: 'text', text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

/** One line summarizing a tool result, for the card's status mark. */
function firstLineOf(content: readonly ContentBlock[]): string {
  return textOf(content).split('\n').find((line) => line.trim().length > 0)?.slice(0, 160) ?? ''
}

/**
 * Mount the Telegram bridge.
 * @param ctx - Cordis context carrying the agent factory, sessions, and persistence.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  if (config.mode === 'off') return

  const log: LogFn = (level, message, detail) => {
    ctx.logger[level](`tg-bridge: ${message}${detail !== undefined ? ` — ${safe(detail)}` : ''}`)
  }

  // Fail loud at load: a live/dry bridge without a token or an allowlist is
  // invalid configuration, not a degraded mode.
  const token = resolveToken(config)
  if (token.length === 0) {
    throw new Error('tg-bridge: no bot token — set `token` in configuration or the TELEGRAM_BOT_TOKEN environment variable')
  }
  if (config.allowedUsers.length === 0) {
    throw new Error('tg-bridge: `allowedUsers` is empty — the bridge refuses to answer an open chat')
  }
  const chatId = requireChatId(config)

  const stateDir = config.stateDir
  try {
    mkdirSync(stateDir, { recursive: true })
  } catch (error) {
    throw new Error(`tg-bridge: cannot create stateDir ${stateDir}: ${safe(error)}`)
  }

  const state = new BridgeState(join(stateDir, 'state.json'), (message, detail) => log('warn', message, detail))
  const macros = new MacroStore(join(stateDir, 'macros.json'), (message, detail) => log('warn', message, detail))
  const recents = new RecentStore(join(stateDir, 'recent.json'), (message, detail) => log('warn', message, detail))
  const dashboards = new DashboardStore(join(stateDir, 'dashboard.json'), (message, detail) => log('warn', message, detail))
  const savedLocale = state.savedLocale() ?? config.locale
  setLocale(savedLocale)
  config.locale = savedLocale

  /**
   * The profile this process runs under — sessions get tagged with it so the
   * poll owner can refuse to wake one another live profile is driving.
   */
  const myProfile = (ctx.get('profileContext') as { name?: string } | undefined)?.name ?? 'unknown'

  const workspace = config.workspace !== undefined ? resolve(config.workspace) : process.cwd()

  const telegram: Telegram = config.mode === 'dry'
    ? new DryRunTelegram((kind, text) => log('info', `dry/${kind}: ${text.slice(0, 160)}`))
    : new Telegram({
      token,
      ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
      pollTimeout: config.pollTimeout,
      offsetPath: join(stateDir, 'offset.txt'),
      onLog: log,
    })

  // ── session bookkeeping ─────────────────────────────────────────────────────

  /** Handles the bridge owns (its own /new sessions and resumed ones). */
  const owned = new Map<string, AgentHandle>()
  /** Live status of every agent this process has seen. */
  const liveStatus = new Map<string, 'idle' | 'running'>()

  const isLive = (sessionId: string): boolean => liveStatus.has(sessionId)
  // The mirror's own gate: mapped, not archived, and not excluded by `/watch`.
  const watched = (sessionId: string): boolean => state.isWatched(sessionId)
  const threadOf = (sessionId: string): number | undefined =>
    watched(sessionId) ? state.threadOf(sessionId) : undefined
  const titleOf = (sessionId: string): string => (state.titleOf(sessionId) ?? '').trim() || t('no_title')

  /**
   * The default model route for agents the bridge creates or resumes — the
   * same selection every entry point reads. The loop prefers a logged
   * request header from the second request on, so this fills only sessions
   * that never picked a route.
   */
  function defaultAgentOptions(): AgentOptions {
    const selection: ModelSelection = ctx.agentDefaultModel.currentSelection()
    return {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {},
    }
  }

  /** Message ids this bridge queued itself — their events need no receipt echo. */
  const queuedIds = new Set<string>()

  /**
   * The live Agent for a session: in-process when the host runs it, resumed
   * from persistence when only the log exists — and refused when another
   * live profile owns it, so two processes never drive one session log.
   * Subagent children stay untouchable; their runtime belongs to the parent.
   */
  async function resolveAgent(sessionId: string): Promise<ResolvedAgent> {
    const id = brandString<SessionId>(sessionId)
    const live = ctx.agents.get(id)
    if (live !== undefined) return { agent: live }
    const alreadyOwned = owned.get(sessionId)
    if (alreadyOwned !== undefined) return { agent: alreadyOwned.agent }
    const sessionProfile = state.profileOf(sessionId)
    if (isElsewhereLive(stateDir, sessionProfile, myProfile)) {
      log('warn', `refusing to resume ${sessionId.slice(0, 12)}: profile ${sessionProfile} is live`)
      return { refusal: t('session_elsewhere', { profile: sessionProfile ?? '?' }) }
    }
    try {
      const stat = await ctx.sessionPersistence.stat(id)
      if (stat === undefined) return {}
      if (stat.header.origin === 'subagent') return {}
      const handle = await ctx.agents.resume({
        resumeSessionId: id,
        agentOptions: defaultAgentOptions(),
      })
      owned.set(sessionId, handle)
      liveStatus.set(sessionId, 'idle')
      // The resuming profile now drives the session.
      state.claim(sessionId, myProfile)
      return { agent: handle.agent }
    } catch (error) {
      log('warn', `cannot resume session ${sessionId.slice(0, 12)}`, error)
      return {}
    }
  }

  /** Create a fresh root session the bridge owns, in a working directory. */
  async function createSession(cwd: string): Promise<string> {
    const sessionId = brandString<SessionId>(randomUUID())
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd },
      agentOptions: defaultAgentOptions(),
    })
    owned.set(sessionId, handle)
    liveStatus.set(sessionId, 'idle')
    state.claim(sessionId, myProfile)
    state.touchIdle(sessionId)
    return sessionId
  }

  /**
   * Fork a session at its last completed turn — the same cut the Web UI's
   * fork makes: seed the child with the balanced prefix up to that turn/end
   * and record the lineage (`isSeeded`, `parentSession`, the shared cwd).
   */
  async function forkSession(sessionId: string): Promise<ForkOutcome> {
    const resolved = await resolveAgent(sessionId)
    if (resolved.agent === undefined) return { refusal: resolved.refusal ?? t('resume_none') }
    const events = resolved.agent.session.snapshotEvents()
    const boundary = events.findLast((event) => event.type === 'turn/end')
    if (boundary === undefined) return { error: 'no-turn' }
    const cut = boundary.seq + 1
    const childId = `session-${randomUUID()}`
    let cwd: string | undefined
    try {
      const stat = await ctx.sessionPersistence.stat(brandString<SessionId>(sessionId))
      cwd = stat?.header.cwd
    } catch {
      /* a source without a readable header keeps the bridge's own workspace default */
    }
    try {
      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>(childId),
        seed: events.slice(0, cut),
        inheritedEventCount: SessionLogOffset(cut),
        meta: {
          ...(cwd === undefined ? {} : { cwd }),
          parentSession: brandString<SessionId>(sessionId),
          isSeeded: true,
        },
        agentOptions: defaultAgentOptions(),
      })
      owned.set(childId, handle)
      liveStatus.set(childId, 'idle')
      state.claim(childId, myProfile)
      state.touchIdle(childId)
      return { id: childId }
    } catch (error) {
      log('warn', 'fork failed', error)
      return { refusal: t('fork_fail', { detail: safe(error).slice(0, 200) }) }
    }
  }

  // ── topics ──────────────────────────────────────────────────────────────────

  const pendingTopics = new Set<string>()
  /** Session ids whose durable title was already probed at topic creation. */
  const probedTitles = new Set<string>()

  /**
   * Read the durable title once, for a session the bridge never learned one
   * from: a restart mid-session leaves the event already behind in the log,
   * so `session/title` never fires again and the thread would be born
   * untitled. The probe runs only while a topic is missing.
   */
  async function probeDurableTitle(sessionId: string): Promise<void> {
    if (probedTitles.has(sessionId) || (state.titleOf(sessionId) ?? '').length > 0) return
    probedTitles.add(sessionId)
    const sessionQuery = ctx.get('sessionQuery') as
      | { readTitle(id: SessionId, signal?: AbortSignal): Promise<{ title: string } | undefined> }
      | undefined
    try {
      const snapshot = await sessionQuery?.readTitle(brandString<SessionId>(sessionId))
      if (snapshot !== undefined && snapshot.title.trim().length > 0) {
        state.setTitle(sessionId, snapshot.title.trim().slice(0, 60))
      }
    } catch {
      /* an unreadable title keeps the fallback name; the probe does not repeat */
    }
  }

  /** Create (or reuse) the forum thread for a session. */
  async function ensureThread(sessionId: string): Promise<number | undefined> {
    const known = state.threadOf(sessionId)
    if (known !== undefined && known > 0) return known
    if (pendingTopics.has(sessionId)) return undefined
    pendingTopics.add(sessionId)
    try {
      await probeDurableTitle(sessionId)
      const title = titleOf(sessionId)
      const threadId = await telegram.createForumTopic(chatId, title)
      if (threadId !== undefined) state.setThread(sessionId, threadId)
      return threadId
    } catch (error) {
      log('warn', 'topic creation failed', error)
      return undefined
    } finally {
      pendingTopics.delete(sessionId)
    }
  }

  telegram.onDeadThread = (_chat, threadId) => {
    // The thread was deleted from the phone: drop the mapping, keep the
    // archived flag's absence, and let the next event rebuild it.
    state.removeByThread(threadId)
  }

  // ── renderer ───────────────────────────────────────────────────────────────

  const renderer = new TurnRenderer(
    telegram,
    chatId,
    config.render,
    watched,
    (error) => log('warn', 'render', error),
    titleOf,
    threadOf,
    { noTitle: t('no_title'), toolCancelled: t('tool_cancelled') },
  )
  renderer.start()

  /** Send one HTML line into a session's thread (or the chat root). */
  async function send(sessionId: string | undefined, html: string): Promise<void> {
    try {
      const thread = sessionId !== undefined ? state.threadOf(sessionId) : undefined
      const opts = thread === undefined ? { parseMode: 'HTML' as const } : { parseMode: 'HTML' as const, messageThreadId: thread }
      for (const piece of chunkHtml(html)) {
        await telegram.sendMessage(chatId, piece, opts)
      }
    } catch (error) {
      log('warn', 'send', error)
    }
  }

  // ── typing pulse ────────────────────────────────────────────────────────────

  const typingTimers = new Map<string, ReturnType<typeof setInterval>>()

  function typingStart(sessionId: string): void {
    if (typingTimers.has(sessionId)) return
    const thread = threadOf(sessionId)
    void telegram.sendChatAction(chatId, 'typing', thread)
    typingTimers.set(sessionId, setInterval(() => {
      void telegram.sendChatAction(chatId, 'typing', threadOf(sessionId))
    }, 4000))
  }

  function typingStop(sessionId: string): void {
    const timer = typingTimers.get(sessionId)
    if (timer === undefined) return
    clearInterval(timer)
    typingTimers.delete(sessionId)
  }

  ctx.on('agent/status', ({ agent, status }) => {
    liveStatus.set(agent.id, status)
    if (status === 'running') typingStart(agent.id)
    else typingStop(agent.id)
    void refreshDashboard(agent.id)
  })

  // ── media delivery (agent → phone) ──────────────────────────────────────────

  const turnStart = new Map<string, number>()
  const turnPaths = new Map<string, Set<string>>()

  function collectPaths(sessionId: string, text: string): void {
    if (text.length === 0) return
    const set = turnPaths.get(sessionId) ?? new Set<string>()
    for (const path of extractFilePaths(text)) set.add(path)
    turnPaths.set(sessionId, set)
  }

  async function deliverProduced(sessionId: string): Promise<void> {
    const paths = turnPaths.get(sessionId)
    const since = turnStart.get(sessionId)
    turnPaths.delete(sessionId)
    turnStart.delete(sessionId)
    if (paths === undefined || since === undefined || !watched(sessionId)) return
    const picked = selectImages([...paths], since)
    if (picked.length === 0) return
    const thread = state.threadOf(sessionId)
    try {
      const { readFile } = await import('node:fs/promises')
      let sent = false
      const fileOpts = thread === undefined ? {} : { messageThreadId: thread }
      for (const item of picked) {
        if (item.as === 'photo') {
          await telegram.sendPhoto(chatId, item.path, fileOpts)
          sent = true
        } else if (item.as === 'document') {
          await telegram.sendDocument(chatId, item.path, fileOpts)
          sent = true
        } else {
          const text = (await readFile(item.path, 'utf-8')).slice(0, 3500)
          for (const piece of chunkHtml(`<pre>${escapeHtml(text)}</pre>`)) {
            await telegram.sendMessage(chatId, piece, thread === undefined ? { parseMode: 'HTML' } : { parseMode: 'HTML', messageThreadId: thread })
          }
          sent = true
        }
      }
      if (sent) await send(sessionId, t('files_header'))
    } catch (error) {
      log('warn', 'media-out', error)
    }
  }

  // ── durable session events ─────────────────────────────────────────────────

  ctx.on('session/created', (session: Session) => {
    const id = session.header.id
    liveStatus.set(id, 'idle')
    // Subagent children belong to their parent's runtime, not to the forum.
    if (session.header.origin === 'subagent') return
    if (config.mirror !== 'all') return
    if (state.isArchived(id)) return
    // This profile's process drives the session from its first event.
    state.claim(id, myProfile)
    void ensureThread(id)
  })

  ctx.on('session/disposed', (session: Session) => {
    const id = session.header.id
    liveStatus.delete(id)
    typingStop(id)
    owned.delete(id)
  })

  ctx.on('session/event', (session: Session, event) => {
    const id = session.header.id
    if (config.debugEvents) log('info', `event ${event.type} (${id.slice(0, 10)})`)

    switch (event.type) {
      case 'turn/start': {
        turnStart.set(id, Date.now())
        turnPaths.set(id, new Set<string>())
        break
      }
      case 'session/title': {
        // A rename from any surface — the Desktop/Web UI, this bridge's own
        // `/rename`, or the title provider's derivation. The thread follows
        // it, whatever named it first.
        const title = event.data.title.trim()
        if (title.length === 0) break
        state.setTitle(id, title.slice(0, 60))
        const thread = state.threadOf(id)
        if (thread !== undefined) {
          void telegram.editForumTopic(chatId, thread, title.slice(0, 60)).catch((error) => log('warn', 'topic rename', error))
        }
        break
      }
      case 'user/message': {
        // The schedule runtime's producer kind arrives merged in the live
        // process; this consumer falls through kinds it does not know.
        if ((event.data.source as { kind: string }).kind === 'schedule') {
          if (watched(id)) void send(id, t('reminder_receipt', { text: textOf(event.data.content).slice(0, 400) }))
          return
        }
        if (event.data.source.kind !== 'user') return
        state.touchIdle(id)
        // The first human prompt names the thread; later renames follow the
        // same learned title.
        const text = textOf(event.data.content).trim()
        if (text.length > 0 && (state.titleOf(id) ?? '').length === 0) {
          state.setTitle(id, text.slice(0, 60))
          const thread = state.threadOf(id)
          const title = state.titleOf(id)
          if (thread !== undefined && title !== undefined) {
            void telegram.editForumTopic(chatId, thread, title).catch((error) => log('warn', 'topic rename', error))
          }
        }
        // Mirror prompts typed at other surfaces; the bridge's own queues
        // were already seen by their author.
        if (watched(id) && !queuedIds.has(event.data.id)) {
          void send(id, t('prompt_receipt', { text: text.slice(0, 900) }))
        }
        queuedIds.delete(event.data.id)
        break
      }
      case 'assistant/message': {
        // Settlement: end each streamed block by its durable index, or
        // render it whole when the live frames never reached us.
        for (const { chunk } of expandAssistantStream(event.data.stream)) {
          if (chunk.type !== 'block-end') continue
          const key = blockKey(event.data.turn, event.data.step, chunk.index)
          if (chunk.block.type === 'text') {
            renderer.textCommit(id, key, '', chunk.block.text)
          } else if (chunk.block.type === 'reasoning' && config.render.showReasoning) {
            renderer.textCommit(id, `r:${key}`, REASONING_PREFIX, chunk.block.text)
          }
        }
        const usage = event.data.usage
        if (usage !== undefined) {
          state.addUsage(id, {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
          })
        }
        state.touchIdle(id)
        void refreshDashboard(id)
        break
      }
      case 'tool/call': {
        let input: Record<string, unknown> = {}
        try {
          input = JSON.parse(event.data.arguments) as Record<string, unknown>
        } catch {
          /* the model's raw arguments stay opaque on the card */
        }
        collectPaths(id, event.data.arguments)
        renderer.toolEvent(id, { id: event.data.callId, name: event.data.name, input, status: 'running' })
        break
      }
      case 'tool/result': {
        // The tool result rides as one tool-result block whose own content
        // carries the answer blocks, with the call id beside them.
        const block = event.data.message.content[0]
        const content = block?.content ?? []
        const summary = firstLineOf(content)
        collectPaths(id, textOf(content))
        renderer.toolEvent(id, {
          id: block?.toolCallId ?? event.data.message.source.callId,
          status: block?.isError === true ? 'failed' : 'completed',
          output: summary,
        })
        break
      }
      case 'turn/end': {
        renderer.finalize(id)
        void deliverProduced(id)
        const reason = event.data.reason
        if (reason.kind === 'error') {
          void send(id, t('turn_failed', { detail: reason.error.message.slice(0, 300) }))
        } else if (reason.kind === 'aborted') {
          void send(id, t('turn_aborted'))
        } else if (reason.kind === 'max-tokens') {
          void send(id, t('turn_max_tokens'))
        } else if (reason.kind === 'blocked') {
          void send(id, t('turn_blocked'))
        }
        state.touchIdle(id)
        void refreshDashboard(id)
        break
      }
      default:
        break
    }
  })

  /**
   * Delete the threads of sessions idle past `archiveAfterDays`. Telegram
   * offers no durable close, so the sweep deletes and `/unarchive` recreates.
   * It runs from the election tick, not on per-session events: a session idle
   * past the window by definition ends no turn that could trigger the check.
   * A mapping younger than the window is spared, so `/rebuild` importing an
   * old session does not lose its new thread on the next tick.
   */
  function sweepIdleArchives(): void {
    if (config.archiveAfterDays <= 0) return
    const now = Date.now()
    const cutoff = now - config.archiveAfterDays * 86_400_000
    for (const [id, mapping] of state.entries()) {
      if (mapping.threadId === undefined) continue
      if (mapping.lastIdle === undefined || mapping.lastIdle >= cutoff) continue
      const since = mapping.mappedAt ?? mapping.lastIdle
      if (now - since < config.archiveAfterDays * 86_400_000) continue
      state.setArchived(id, true)
      void telegram.deleteForumTopic(chatId, mapping.threadId)
        .then(() => { state.clearThread(id) })
        .catch((error) => log('warn', 'archive sweep', error))
      log('info', `swept idle thread for ${id.slice(0, 12)} (idle ${Math.round((now - mapping.lastIdle) / 86_400_000)}d)`)
    }
  }

  // ── live deltas ────────────────────────────────────────────────────────────

  /** attemptId -> turn/step, learned from each stream's start frame. */
  const attemptTurnStep = new Map<string, { turn: number, step: number }>()

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const id = agent.id
    if (!watched(id)) return
    if (frame.type === 'start') {
      attemptTurnStep.set(frame.attemptId, { turn: frame.turn, step: frame.step })
      return
    }
    if (frame.type === 'end') {
      attemptTurnStep.delete(frame.attemptId)
      return
    }
    const position = attemptTurnStep.get(frame.attemptId)
    if (position === undefined) return
    const chunk = frame.chunk
    if (chunk.type === 'text-delta') {
      renderer.textDelta(id, blockKey(position.turn, position.step, chunk.index), frame.index, chunk.text)
    } else if (chunk.type === 'reasoning-delta' && config.render.showReasoning) {
      const key = `r:${blockKey(position.turn, position.step, chunk.index)}`
      renderer.textStarted(id, key, REASONING_PREFIX)
      renderer.textDelta(id, key, frame.index, chunk.text)
    }
  })

  // ── answerers (permissions + questions) ─────────────────────────────────────

  /** The parallel client's observable accounting, read by `/status`. */
  let parallelStatus: RemoteAnswererStatus | undefined

  const answerers = new AnswererHub({
    telegram,
    chatId,
    threadOf,
    notify: (error) => log('warn', 'answerer', error),
    // A timeout belongs only to a claiming bridge: in app-first the request
    // already reached the bridge through the UI's own delegation, and in
    // parallel both surfaces wait exactly as the app does.
    decisionTimeoutMs: config.decisions === 'phone-first' ? config.decisionTimeoutMs : 0,
  })

  if (config.decisions === 'parallel') {
    // The bridge joins the forwarded-event stream as one more remote client:
    // the app's panel and the phone's card render together, the first answer
    // wins, and neither holds the in-process waterfall alone.
    const remoteStatus = createRemoteAnswererStatus()
    attachRemoteAnswerer(ctx, {
      threadOf,
      onWaterfall: async (event, agentId, request, signal) => {
        const req = {
          ...request,
          agent: { id: agentId },
          signal,
        }
        // The frames come from the profile's own in-process Gateway stream,
        // so the request fields are the harness's typed values, not wire input.
        if (event === 'approval/request') {
          return answerers.approval(req as unknown as ApprovalRequestEvent, async () => 'unavailable')
        }
        return answerers.questions(req as unknown as AskUserQuestionRequestEvent, async () => ({ answers: [] }))
      },
      notify: (message, error) => log('warn', message, error),
    }, remoteStatus)
    parallelStatus = remoteStatus
  } else {
    // `phone-first` jumps ahead of the api-remotes forwarder, so mirrored
    // sessions ask the phone before the connected Desktop/Web UI.
    const decisionOptions = config.decisions === 'phone-first' ? ({ prepend: true } as const) : undefined
    ctx.on('approval/request', (request, next) => answerers.approval(request, next), decisionOptions)
    ctx.on('user-questions/request', (request, next) => answerers.questions(request, next), decisionOptions)
  }

  // ── prompts ────────────────────────────────────────────────────────────────

  /** The `agent.model` member of newer harnesses: pin a route before step preparation. */
  interface AgentModelLike {
    current?(): { provider: string, model: string, reasoningEffort?: string } | undefined
    select(selection: { provider: string, model: string, reasoningEffort?: string }): void
  }

  /**
   * One-shot request patch for older harnesses without `agent.model`
   * (`/models` picker): the next request of the session leaves with the
   * picked route instead of its logged one.
   */
  const pendingRoutes = new Map<string, { provider: string, model: string }>()

  /**
   * Pin a session's route. Current harnesses take it through
   * `agent.model.select()` — called BEFORE step preparation, because
   * `agent/request` may no longer rewrite `provider`/`model`/
   * `reasoningEffort` afterwards. `effort`: a string sets it, `null` clears
   * it, `undefined` keeps the effort of the same route (or the provider
   * default on a different one). Older harnesses fall back to a one-shot
   * `agent/request` patch that carries only the route.
   */
  function applyModelPin(
    sessionId: string,
    route: { provider: string, model: string },
    effort?: string | null,
  ): void {
    const id = brandString<SessionId>(sessionId)
    const agent = ctx.agents.get(id) ?? owned.get(sessionId)?.agent
    const model = (agent as unknown as { model?: AgentModelLike } | undefined)?.model
    if (model !== undefined && typeof model.select === 'function') {
      const selection: { provider: string, model: string, reasoningEffort?: string } = { ...route }
      const previous = model.current?.()
      const sameRoute = previous !== undefined
        && previous.provider === route.provider
        && previous.model === route.model
      if (typeof effort === 'string') {
        selection.reasoningEffort = effort
      } else if (effort === undefined && sameRoute && previous.reasoningEffort !== undefined) {
        // A plain model tap on the route already pinned keeps its level.
        selection.reasoningEffort = previous.reasoningEffort
      }
      // `effort === null` leaves the field out: the provider default rules.
      model.select(selection)
      return
    }
    pendingRoutes.set(sessionId, route)
  }

  /** The reasoning levels one exact route exposes, or undefined when none. */
  async function reasoningOf(provider: string, model: string): Promise<ReasoningInfo | undefined> {
    try {
      const info = await ctx.llm.resolveModelInfo(provider, model)
      const reasoning = info.reasoning
      if (reasoning === undefined || reasoning.efforts.length === 0) return undefined
      return {
        efforts: reasoning.efforts.map((effort) => ({
          id: effort.id,
          name: effort.name,
          ...(effort.description !== undefined ? { description: effort.description } : {}),
        })),
        ...(reasoning.defaultEffort !== undefined ? { defaultEffort: reasoning.defaultEffort } : {}),
      }
    } catch {
      // An adapter that cannot resolve the route exposes no levels; the pin
      // still lands with the provider default.
      return undefined
    }
  }

  /** The effort the live agent runs with, when it exposes one. */
  function effortOf(sessionId: string): string | undefined {
    const agent = ctx.agents.get(brandString<SessionId>(sessionId))
    const model = (agent as unknown as { model?: AgentModelLike } | undefined)?.model
    return model?.current?.()?.reasoningEffort
  }

  ctx.on('agent/request', async (payload, next) => {
    const base: LlmCallConfig = await next()
    // Never rewrite provider/model on a harness that fixes them before the
    // waterfall; only the older-runtime fallback patches the request.
    const pending = pendingRoutes.get(payload.agent.id)
    if (pending === undefined) return base
    pendingRoutes.delete(payload.agent.id)
    return { ...base, provider: pending.provider, model: pending.model }
  })

  interface Coalesced {
    texts: string[]
    timer: ReturnType<typeof setTimeout> | undefined
  }

  const coalescing = new Map<string, Coalesced>()

  /**
   * Writing to an archived session brings it back: the archived flag drops
   * and its thread is recreated, so the mirror resumes instead of silently
   * swallowing the conversation into a thread that no longer exists.
   */
  function revive(sessionId: string): void {
    if (!state.isArchived(sessionId)) return
    state.setArchived(sessionId, false)
    void ensureThread(sessionId)
  }

  async function deliverPrompt(sessionId: string, content: ContentBlock[]): Promise<void> {
    try {
      revive(sessionId)
      const resolved = await resolveAgent(sessionId)
      if (resolved.agent === undefined) {
        await send(sessionId, resolved.refusal ?? t('resume_none'))
        return
      }
      const message = createUserMessage({ content, source: { kind: 'user' } })
      queuedIds.add(message.id)
      if (resolved.agent.status === 'running') {
        resolved.agent.steer(message)
      } else {
        resolved.agent.followup(message)
      }
      // The history `/recent` replays: every prompt this bridge delivered,
      // whatever surface typed it.
      recents.record(sessionId, textOf(content))
    } catch (error) {
      await send(sessionId, t('err_generic', { detail: safe(error).slice(0, 200) }))
    }
  }

  function flushCoalesced(sessionId: string): number {
    const buffer = coalescing.get(sessionId)
    if (buffer === undefined) return 0
    coalescing.delete(sessionId)
    if (buffer.timer !== undefined) clearTimeout(buffer.timer)
    const text = buffer.texts.join('\n\n').trim()
    if (text.length === 0) return 0
    void deliverPrompt(sessionId, [{ type: 'text', text }])
    return 1
  }

  function flushAll(): number {
    let count = 0
    for (const sessionId of [...coalescing.keys()]) count += flushCoalesced(sessionId)
    return count
  }

  function queuePrompt(sessionId: string, text: string): void {
    const busy = liveStatus.get(sessionId) === 'running'
    const windowMs = busy ? config.coalesceBusyMs : config.coalesceMs
    const existing = coalescing.get(sessionId)
    if (existing !== undefined) {
      existing.texts.push(text)
      if (existing.timer !== undefined) clearTimeout(existing.timer)
      existing.timer = setTimeout(() => flushCoalesced(sessionId), windowMs)
      return
    }
    const buffer: Coalesced = { texts: [text], timer: undefined }
    buffer.timer = setTimeout(() => flushCoalesced(sessionId), windowMs)
    coalescing.set(sessionId, buffer)
  }

  // ── dashboard panels ────────────────────────────────────────────────────────

  /**
   * The facts one panel renders from. The route only exists for a session
   * running in this process: reading the request header must never wake a
   * session just to draw its panel.
   */
  async function dashboardFacts(sessionId: string): Promise<DashboardFacts> {
    const running = liveStatus.get(sessionId) === 'running'
    const facts: DashboardFacts = { running }
    const title = state.titleOf(sessionId)
    if (title !== undefined) facts.title = title
    const usage = state.usageOf(sessionId)
    if (usage.total !== undefined) facts.usage = usage.total
    if (usage.last !== undefined) facts.lastUsage = usage.last
    if (running) {
      const header = (await resolveAgent(sessionId)).agent?.session.requestHeader()
      if (header !== undefined) facts.route = `${header.config.provider}/${header.config.model}`
    }
    return facts
  }

  /** Refresh a session's pinned panel when its facts actually changed. */
  async function refreshDashboard(sessionId: string): Promise<void> {
    const pin = dashboards.of(sessionId)
    if (pin === undefined) return
    const text = renderDashboard(await dashboardFacts(sessionId))
    if (text === pin.lastText) return
    let edited = false
    try {
      edited = await telegram.editMessageText(chatId, pin.messageId, text, { parseMode: 'HTML' })
    } catch (error) {
      log('warn', 'dashboard edit', error)
    }
    if (edited) dashboards.rememberText(sessionId, text)
    else dashboards.remove(sessionId)
  }

  // ── inbound media (phone → agent) ──────────────────────────────────────────

  /** Download a Telegram file to a temp path under the state directory. */
  async function downloadToTemp(fileId: string, suffix: string): Promise<string> {
    const file = await telegram.getFile(fileId)
    if (file.file_path === undefined) throw new Error('Telegram returned no file_path')
    const bytes = await telegram.downloadFile(file.file_path)
    const path = join(stateDir, `inbox-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${suffix}`)
    writeFileSync(path, bytes)
    return path
  }

  async function ingestPhoto(message: NonNullable<Update['message']>, caption: string, target: string | undefined): Promise<void> {
    if (target === undefined) {
      await send(undefined, t('msg_no_target'))
      return
    }
    const largest = message.photo?.at(-1)
    const fileId = largest?.file_id
    if (fileId === undefined) return
    try {
      const file = await telegram.getFile(fileId)
      if (file.file_path === undefined) throw new Error('no file_path')
      const bytes = await telegram.downloadFile(file.file_path)
      const content: ContentBlock[] = []
      const attachments = ctx.get('attachments') as AttachmentStore | undefined
      if (attachments !== undefined) {
        try {
          const batch: SaveImageAttachment[] = [{ data: bytes, mediaType: 'image/jpeg' }]
          const [ref] = await attachments.saveImages(batch)
          if (ref !== undefined) content.push({ type: 'image', attachment: ref })
        } catch (error) {
          log('warn', 'photo admission fell back to disk', error)
        }
      }
      if (content.length === 0) {
        // No attachment store, or the image was refused: keep it on disk and
        // point the agent at the path.
        const path = saveBinary('foto.jpg', bytes, downloadsDir(stateDir))
        content.push({ type: 'text', text: t('photo_route_unsupported', { path }) })
      }
      if (caption.trim().length > 0) content.push({ type: 'text', text: caption.trim() })
      state.touchIdle(target)
      await deliverPrompt(target, content)
    } catch (error) {
      await send(target, t('photo_fail', { detail: safe(error).slice(0, 200) }))
    }
  }

  async function ingestDocument(message: NonNullable<Update['message']>, caption: string, target: string | undefined): Promise<void> {
    if (target === undefined) {
      await send(undefined, t('msg_no_target'))
      return
    }
    const document = message.document
    if (document?.file_id === undefined) return
    const name = document.file_name ?? 'documento'
    try {
      const file = await telegram.getFile(document.file_id)
      if (file.file_path === undefined) throw new Error('no file_path')
      const bytes = await telegram.downloadFile(file.file_path)
      // `/subir` set a destination: the file lands there verbatim (text or
      // binary alike) and the agent is told its path on the next turn.
      const uploadDir = state.uploadTargetOf(target)
      if (uploadDir !== undefined) {
        const saved = saveBinary(name, bytes, uploadDir)
        await send(target, t('upload_saved', { name: escapeHtml(name), path: escapeHtml(saved) }))
        const captionText = caption.trim()
        state.touchIdle(target)
        await deliverPrompt(target, [{
          type: 'text',
          text: t('upload_told', { path: saved, text: captionText }),
        }])
        return
      }
      const content: ContentBlock[] = []
      if (isTextLike(name, document.mime_type ?? '', bytes)) {
        const text = decodeText(bytes).slice(0, DOC_MAX_CHARS)
        content.push({ type: 'text', text })
        await send(target, t('doc_inline', { name, chars: text.length }))
      } else {
        const attachments = ctx.get('attachments') as AttachmentStore | undefined
        let savedRef: FileAttachmentRef | undefined
        if (attachments !== undefined) {
          try {
            savedRef = await attachments.saveFile({ data: bytes, name })
          } catch (error) {
            log('warn', 'file admission fell back to disk', error)
          }
        }
        if (savedRef !== undefined) {
          content.push({ type: 'file', attachment: savedRef })
          await send(target, t('doc_inline', { name, chars: bytes.length }))
        } else {
          const path = saveBinary(name, bytes, downloadsDir(stateDir))
          content.push({ type: 'text', text: t('doc_saved', { path }) })
        }
      }
      if (caption.trim().length > 0) content.push({ type: 'text', text: caption.trim() })
      state.touchIdle(target)
      await deliverPrompt(target, content)
    } catch (error) {
      await send(target, t('media_prompt_fail', { detail: safe(error).slice(0, 200) }))
    }
  }

  async function ingestVoice(message: NonNullable<Update['message']>, target: string | undefined): Promise<void> {
    if (target === undefined) {
      await send(undefined, t('msg_no_target'))
      return
    }
    const voice = message.voice
    if (voice?.file_id === undefined) return
    if (!sttAvailable(config.stt, stateDir)) {
      await send(target, t('voice_disabled'))
      return
    }
    let tempPath: string | undefined
    try {
      await send(target, t('voice_transcribing'))
      tempPath = await downloadToTemp(voice.file_id, 'ogg')
      const text = await transcribeFile(tempPath, config.stt, stateDir)
      if (text.trim().length === 0) {
        await send(target, t('voice_empty'))
        return
      }
      state.touchIdle(target)
      await deliverPrompt(target, [{ type: 'text', text: text.trim() }])
    } catch (error) {
      await send(target, t('voice_fail', { detail: safe(error).slice(0, 200) }))
    } finally {
      if (tempPath !== undefined) rmSync(tempPath, { force: true })
    }
  }

  async function ingestVideo(message: NonNullable<Update['message']>, caption: string, target: string | undefined): Promise<void> {
    if (target === undefined) {
      await send(undefined, t('msg_no_target'))
      return
    }
    const video = message.video
    if (video?.file_id === undefined) return
    try {
      const file = await telegram.getFile(video.file_id)
      if (file.file_path === undefined) throw new Error('no file_path')
      const bytes = await telegram.downloadFile(file.file_path)
      const path = saveBinary(video.file_name ?? 'video.mp4', bytes, downloadsDir(stateDir))
      const content: ContentBlock[] = [{ type: 'text', text: t('doc_saved', { path }) }]
      if (caption.trim().length > 0) content.push({ type: 'text', text: caption.trim() })
      state.touchIdle(target)
      await deliverPrompt(target, content)
    } catch (error) {
      await send(target, t('media_prompt_fail', { detail: safe(error).slice(0, 200) }))
    }
  }

  // ── commands ────────────────────────────────────────────────────────────────

  /** Route lists bound to each `/models` card, addressed by callback index. */
  const modelCards = new MessageCards<ModelPickerState>(10)

  /**
   * The `/models` picker: every provider, then every model inside it,
   * paginated — nothing silently dropped. With `purpose: 'default'` the
   * same card pins the profile's default route for new sessions
   * (`/config model`) instead of this session's next request.
   */
  async function sendModelPicker(
    sessionId: string | undefined,
    current: string | undefined,
    routes: Array<{ provider: string, model: string }>,
    purpose: 'session' | 'default' = 'session',
  ): Promise<void> {
    const picker: ModelPickerState = {
      purpose,
      routes,
      providers: providersOf(routes),
      page: 0,
      ...(current === undefined ? {} : { current }),
    }
    const rendered = renderModelPicker(picker)
    const thread = sessionId !== undefined ? state.threadOf(sessionId) : undefined
    const messageId = await telegram.sendMessage(chatId, rendered.text, {
      parseMode: 'HTML',
      ...(thread === undefined ? {} : { messageThreadId: thread }),
      replyMarkup: { inline_keyboard: rendered.keyboard },
    })
    if (messageId !== null) modelCards.set(messageId, picker)
  }

  /**
   * The `/reasoning` picker: the current model's reasoning levels, offered
   * on the same card machinery as `/models` (effort view only). A string
   * comes back instead when nothing can be offered.
   */
  async function sendReasoningPicker(sessionId: string): Promise<string | undefined> {
    const resolved = await resolveAgent(sessionId)
    if (resolved.agent === undefined) return resolved.refusal ?? t('resume_none')
    const header = resolved.agent.session.requestHeader()
    if (header === undefined) return t('reasoning_no_model')
    const reasoning = await reasoningOf(header.config.provider, header.config.model)
    if (reasoning === undefined) return t('models_effort_none')
    const currentEffort = effortOf(sessionId)
    const picker: ModelPickerState = {
      purpose: 'session',
      routes: [],
      providers: [],
      page: 0,
      current: t('models_current', {
        provider: escapeHtml(header.config.provider),
        model: escapeHtml(header.config.model),
      }),
      pendingEffort: {
        provider: header.config.provider,
        model: header.config.model,
        ...reasoning,
      },
      ...(currentEffort === undefined ? {} : { currentEffort }),
    }
    const rendered = renderModelPicker(picker)
    const thread = state.threadOf(sessionId)
    const messageId = await telegram.sendMessage(chatId, rendered.text, {
      parseMode: 'HTML',
      ...(thread === undefined ? {} : { messageThreadId: thread }),
      replyMarkup: { inline_keyboard: rendered.keyboard },
    })
    if (messageId !== null) modelCards.set(messageId, picker)
    return undefined
  }

  /**
   * One tap on the picker. Navigation re-renders the same message:
   * `mprov:` drills into a provider, `mpage:`/`mppage:` turn pages,
   * `mback` steps back one view (effort → models → providers), `mnoop`
   * swallows the page label. `m:`/`d:` pick a model and, when it exposes
   * reasoning levels, open the effort view first; `me:<i>` pins the route
   * with that level and `me:d` pins it with the provider default.
   */
  async function handleModelCallback(payload: string, messageId: number | undefined, cqId: string, sessionId: string): Promise<boolean> {
    const purpose = payload.startsWith('m:') ? 'session' : payload.startsWith('d:') ? 'default' : undefined
    const isModelTap = purpose !== undefined
    const isNav = payload.startsWith('mprov:') || payload.startsWith('mpage:') || payload.startsWith('mppage:')
      || payload.startsWith('me:') || payload === 'mback' || payload === 'mnoop'
    if (!isModelTap && !isNav) return false
    const picker = modelCards.get(messageId)
    if (picker === undefined) {
      await telegram.answerCallbackQuery(cqId, t('form_inactive')).catch(() => undefined)
      return true
    }
    const ack = (text?: string, alert = false): Promise<void> => telegram.answerCallbackQuery(cqId, text, alert).catch(() => undefined)

    // ── navigation: re-render the same card ──
    if (payload === 'mnoop') {
      await ack()
      return true
    }
    /** Edit the card with a new view; state re-saved. */
    const redraw = async (next: ModelPickerState): Promise<void> => {
      if (messageId === undefined) return
      const rendered = renderModelPicker(next)
      await telegram.editMessageText(chatId, messageId, rendered.text, {
        parseMode: 'HTML',
        replyMarkup: { inline_keyboard: rendered.keyboard },
      }).catch(() => undefined)
      modelCards.set(messageId, next)
    }
    if (payload === 'mback') {
      await ack()
      if (picker.pendingEffort !== undefined) {
        // Effort view → models view.
        const { pendingEffort: _picked, currentEffort: _effort, ...rest } = picker
        await redraw(rest)
      } else {
        // Models view → providers.
        const { provider: _dropped, ...rest } = picker
        await redraw({ ...rest, page: 0 })
      }
      return true
    }
    if (payload.startsWith('mprov:')) {
      const index = Number(payload.slice('mprov:'.length))
      const entry = Number.isInteger(index) ? picker.providers[index] : undefined
      if (entry === undefined) {
        await ack(t('form_inactive'))
        return true
      }
      await ack()
      await redraw({ ...picker, provider: entry.provider, page: 0 })
      return true
    }
    if (payload.startsWith('mpage:') || payload.startsWith('mppage:')) {
      const sep = payload.indexOf(':')
      const page = Number(payload.slice(sep + 1))
      if (!Number.isInteger(page) || page < 0) {
        await ack(t('form_inactive'))
        return true
      }
      await ack()
      await redraw({ ...picker, page })
      return true
    }
    if (payload.startsWith('me:')) {
      const pending = picker.pendingEffort
      if (pending === undefined) {
        await ack(t('form_inactive'))
        return true
      }
      const raw = payload.slice(3)
      const effort = raw === 'd' ? null : pending.efforts[Number(raw)]
      if (effort === undefined) {
        await ack(t('form_inactive'))
        return true
      }
      const level = effort === null ? null : effort.id
      if (picker.purpose === 'default') {
        modelCards.drop(messageId)
        try {
          await ctx.agentDefaultModel.saveSelection({
            provider: pending.provider,
            model: pending.model,
            ...(level === null ? {} : { reasoningEffort: level as never }),
          })
          await ack()
          const name = effort === null ? t('models_effort_default_short') : effort.name
          await telegram.sendMessage(chatId, t('config_model_set', {
            provider: escapeHtml(pending.provider),
            model: escapeHtml(pending.model),
          }) + `\n${t('models_effort_set', { effort: escapeHtml(name) })}`, { parseMode: 'HTML' })
            .catch((error) => log('warn', 'default model receipt', error))
        } catch (error) {
          await ack(t('config_model_fail', { detail: safe(error).slice(0, 160) }), true)
        }
        return true
      }
      if (sessionId.length === 0) {
        await ack(t('msg_no_target'))
        return true
      }
      applyModelPin(sessionId, pending, level)
      modelCards.drop(messageId)
      await ack()
      const name = effort === null ? t('models_effort_default_short') : effort.name
      const thread = state.threadOf(sessionId)
      await telegram.sendMessage(chatId, t('models_switched', {
        provider: escapeHtml(pending.provider),
        model: escapeHtml(pending.model),
      }) + `\n${t('models_effort_set', { effort: escapeHtml(name) })}`, {
        parseMode: 'HTML',
        ...(thread === undefined ? {} : { messageThreadId: thread }),
      }).catch((error) => log('warn', 'models switch receipt', error))
      return true
    }

    // ── model tap ──
    const prefixLen = 2
    const index = Number(payload.slice(prefixLen))
    if (!Number.isInteger(index) || index < 0) {
      await ack(t('form_inactive'))
      return true
    }
    // The list the tap addresses: the shown provider's models, or everything.
    const list = picker.provider !== undefined ? providerModels(picker.routes, picker.provider) : picker.routes
    const route = list[index]
    if (route === undefined) {
      await ack(t('form_inactive'))
      return true
    }
    // A model with reasoning levels opens the effort view before pinning.
    const reasoning = await reasoningOf(route.provider, route.model)
    if (reasoning !== undefined) {
      await ack()
      const currentEffort = sessionId.length === 0 ? undefined : effortOf(sessionId)
      await redraw({
        ...picker,
        pendingEffort: { ...route, ...reasoning },
        ...(currentEffort === undefined ? {} : { currentEffort }),
      })
      return true
    }
    if (purpose === 'default') {
      modelCards.drop(messageId)
      try {
        const current = ctx.agentDefaultModel.currentSelection()
        await ctx.agentDefaultModel.saveSelection({
          provider: route.provider,
          model: route.model,
          ...(current.reasoningEffort !== undefined ? { reasoningEffort: current.reasoningEffort } : {}),
        })
        await ack()
        await telegram.sendMessage(chatId, t('config_model_set', {
          provider: escapeHtml(route.provider),
          model: escapeHtml(route.model),
        }), { parseMode: 'HTML' }).catch((error) => log('warn', 'default model receipt', error))
      } catch (error) {
        await ack(t('config_model_fail', { detail: safe(error).slice(0, 160) }), true)
      }
      return true
    }
    modelCards.drop(messageId)
    if (sessionId.length === 0) {
      await ack(t('msg_no_target'))
      return true
    }
    applyModelPin(sessionId, route)
    await ack()
    const thread = state.threadOf(sessionId)
    await telegram.sendMessage(chatId, t('models_switched', {
      provider: escapeHtml(route.provider),
      model: escapeHtml(route.model),
    }), {
      parseMode: 'HTML',
      ...(thread === undefined ? {} : { messageThreadId: thread }),
    }).catch((error) => log('warn', 'models switch receipt', error))
    return true
  }

  /** State bound to each button card the bridge drew, addressed by its message. */
  const cardRegistry = new MessageCards<CardPayload>(20)

  /** The inline keyboard one card's buttons lay out. */
  const cardKeyboard = (payload: CardPayload): Record<string, unknown> => {
    if (payload.kind === 'queue') {
      // One row per pending item (five ops each), then the footer row that
      // replays the whole arrangement.
      const rows: CardButton[][] = []
      for (let i = 0; i < payload.items.length; i++) rows.push(payload.buttons.slice(i * 5, i * 5 + 5))
      const footer = payload.items.length * 5
      if (payload.buttons[footer] !== undefined) rows.push([payload.buttons[footer]])
      return {
        inline_keyboard: rows.map((row) => row.map((button) => ({ text: button.text, callback_data: button.callback }))),
      }
    }
    return {
      inline_keyboard: chunkButtons(payload.buttons, 2).map((row) =>
        row.map((button) => ({ text: button.text, callback_data: button.callback }))),
    }
  }

  /** Send one button card into a session's thread and bind its state to the message. */
  async function sendCard(sessionId: string | undefined, text: string, payload: CardPayload): Promise<void> {
    const thread = sessionId !== undefined ? state.threadOf(sessionId) : undefined
    const messageId = await telegram.sendMessage(chatId, text, {
      parseMode: 'HTML',
      ...(thread === undefined ? {} : { messageThreadId: thread }),
      replyMarkup: cardKeyboard(payload),
    })
    if (messageId !== null) cardRegistry.set(messageId, payload)
  }

  /** Replace one card's message wholesale: new text, new buttons, new bound state. */
  async function rebindCard(messageId: number, text: string, payload: CardPayload): Promise<void> {
    await telegram.editMessageText(chatId, messageId, text, {
      parseMode: 'HTML',
      replyMarkup: cardKeyboard(payload),
    }).catch(() => undefined)
    cardRegistry.set(messageId, payload)
  }

  const commandDeps: CommandDeps = {
    ctx,
    config,
    state,
    telegram,
    chatId,
    resolveAgent,
    createSession,
    workspaceDir: () => workspace,
    ensureThread,
    flushAll,
    isLive,
    runningSessions: () => [...liveStatus.entries()].filter(([, status]) => status === 'running').map(([id]) => id),
    sendModelPicker,
    sendReasoningPicker,
    answerFreeText: (sessionId, text) => {
      const pending = answerers.pendingFreeText(sessionId)
      if (pending === undefined) return false
      pending.submit(text)
      return true
    },
    deliverPromptText: (sessionId, text) => deliverPrompt(sessionId, [{ type: 'text', text }]),
    claimSession: (sessionId) => { state.claim(sessionId, myProfile) },
    sessionCwd: async (sessionId) => {
      try {
        const stat = await ctx.sessionPersistence.stat(brandString<SessionId>(sessionId))
        return stat?.header.cwd
      } catch {
        return undefined
      }
    },
    sendText: (sessionId, html) => send(sessionId, html),
    sendCard,
    rebindCard,
    forkSession,
    shell: () => ctx.get('shell') as ShellLike | undefined,
    macros,
    recents,
    dashboards,
    dashboardFacts,
    isSessionRunning: (sessionId) => liveStatus.get(sessionId) === 'running',
    armInboxReplace: (sessionId, messageId) => { armedReplace.set(sessionId, messageId as UserMessage['id']) },
    armTitleAsk: () => { titleAsk = { threadId: askScope, at: Date.now() } },
    installedVersion: installedVersion(),
    bridgeStatus: () => ({
      mode: config.mode,
      leading,
      profile: myProfile,
      mapped: state.size(),
      running: [...liveStatus.values()].filter((status) => status === 'running').length,
      ...(parallelStatus === undefined ? {} : { remote: parallelStatus }),
    }),
  }

  // ── the update loop ─────────────────────────────────────────────────────────

  /**
   * Armed by a `/queue` ✏️ tap: the next message in the session's thread
   * replaces that pending inbox item instead of queuing a new prompt.
   */
  const armedReplace = new Map<string, UserMessage['id']>()

  /**
   * Armed by `/new` without a title: the next message in the same scope
   * (thread or root) names the freshly created session.
   */
  let titleAsk: { threadId: number | undefined, at: number } | undefined
  /** The thread (or root) the last command ran in — the ask's scope. */
  let askScope: number | undefined

  const replyLabels: ReplyLabels = {
    media_poll: (params) => t('media_poll', params),
    media_topic_created: (params) => t('media_topic_created', params),
    media_photo: () => t('media_photo'),
    media_animation: () => t('media_animation'),
    media_document: (params) => t('media_document', params),
    media_sticker: (params) => t('media_sticker', params),
    media_voice: (params) => t('media_voice', params),
    media_audio: (params) => t('media_audio', params),
    media_video_note: (params) => t('media_video_note', params),
    media_video: (params) => t('media_video', params),
    media_dice: (params) => t('media_dice', params),
    media_location: () => t('media_location'),
    media_contact: (params) => t('media_contact', params),
    media_no_text: () => t('media_no_text'),
  }

  async function onUpdate(update: Update): Promise<void> {
    if (update.message !== undefined) {
      const message = update.message
      const from = message.from?.id
      if (from === undefined || !config.allowedUsers.includes(from)) {
        log('warn', `rejected message from user ${String(from)}`)
        return
      }
      const byThread = message.message_thread_id !== undefined
        ? state.sessionOf(message.message_thread_id)
        : undefined
      const target = byThread ?? state.rootSession()
      const text = (message.text ?? message.caption ?? '').trim()

      // Media carries its own pipeline; captions ride along with it.
      if (message.photo !== undefined) {
        await ingestPhoto(message, text, target)
        return
      }
      if (message.voice !== undefined) {
        await ingestVoice(message, target)
        return
      }
      if (message.document !== undefined) {
        await ingestDocument(message, text, target)
        return
      }
      if (message.video !== undefined) {
        await ingestVideo(message, text, target)
        return
      }
      if (text.length === 0) return

      if (text.startsWith('/')) {
        askScope = message.message_thread_id
        const [command, ...rest] = text.slice(1).split(/\s+/)
        const name = (command ?? '').split('@')[0] ?? ''
        try {
          const reply = await handleCommand(commandDeps, name, rest.join(' '), target)
          if (reply !== undefined) await send(target, reply)
        } catch (error) {
          await send(target, t('err_generic', { detail: safe(error).slice(0, 200) }))
        }
        return
      }

      // An armed `/new` ask consumes the message: it names the session.
      if (titleAsk !== undefined
        && (message.message_thread_id ?? undefined) === titleAsk.threadId
        && Date.now() - titleAsk.at < 600_000) {
        titleAsk = undefined
        try {
          const reply = await handleCommand(commandDeps, 'new', text, target)
          if (reply !== undefined) await send(target, reply)
        } catch (error) {
          await send(target, t('err_generic', { detail: safe(error).slice(0, 200) }))
        }
        return
      }

      if (target === undefined) {
        await send(undefined, t('msg_no_target'))
        return
      }

      // A wizard in progress consumes the message.
      const wizardReply = await feedWizard(commandDeps, target, text)
      if (wizardReply !== undefined) {
        await send(target, wizardReply)
        return
      }

      // An armed free-text answer consumes the message.
      const pending = answerers.pendingFreeText(target)
      if (pending !== undefined) {
        pending.submit(text)
        return
      }

      // An armed inbox edit consumes the message too.
      const armed = armedReplace.get(target)
      if (armed !== undefined) {
        armedReplace.delete(target)
        const resolved = await resolveAgent(target)
        if (resolved.agent === undefined) {
          await send(target, resolved.refusal ?? t('resume_none'))
          return
        }
        const replaced = resolved.agent.inbox.replace(
          armed,
          createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
        )
        await send(target, replaced ? t('queue_replaced') : t('queue_replace_gone'))
        return
      }

      // A plain prompt, with reply context when the user answered a message.
      const quote = isForumEcho(message)
        ? undefined
        : describeReplyTarget(message.reply_to_message as ReplyTarget | undefined, replyLabels)
      const prompt = withReplyContext(text, quote, ({ quote: q, prompt: p }) => t('quote_frame', { quote: q, prompt: p }))
      revive(target)
      state.touchIdle(target)
      queuePrompt(target, prompt)
      return
    }

    if (update.callback_query !== undefined) {
      const cq = update.callback_query
      const from = cq.from?.id
      if (from === undefined || !config.allowedUsers.includes(from)) {
        log('warn', `rejected callback from user ${String(from)}`)
        return
      }
      const threadId = cq.message?.message_thread_id
      const sessionId = threadId !== undefined ? state.sessionOf(threadId) : state.rootSession()
      const payload = cq.data ?? ''
      const target = sessionId ?? ''
      // The model picker owns its callbacks before cards and the answerer hub do.
      if (await handleModelCallback(payload, cq.message?.message_id, cq.id, target)) return
      const card = cardRegistry.get(cq.message?.message_id)
      if (card !== undefined && await handleCardCallback(commandDeps, payload, card, cq.message?.message_id, cq.id, target)) return
      await answerers.handleCallback(payload, cq.message?.message_id, cq.id, target)
    }
  }

  // ── ownership of the poll ────────────────────────────────────────────────────

  let leading = false
  let pollDone: Promise<void> | undefined
  /** Backoff after yielding the poll to another process (three 409s). */
  let yieldedUntil = 0

  async function publishCommands(): Promise<void> {
    await telegram.setCommandsEverywhere([
      { command: 'help', description: 'Command list' },
      { command: 'menu', description: 'Button hub' },
      { command: 'new', description: 'New session' },
      { command: 'ls', description: 'List sessions' },
      { command: 'sessions', description: 'All root sessions' },
      { command: 'projects', description: 'Workspaces' },
      { command: 'send', description: 'Message another session' },
      { command: 'use', description: 'Point the chat root at a session' },
      { command: 'models', description: 'Model routes' },
      { command: 'reasoning', description: 'Reasoning level' },
      { command: 'usage', description: 'Session now' },
      { command: 'usagestats', description: 'Session token usage' },
      { command: 'context', description: 'Context occupancy' },
      { command: 'queue', description: 'Session inbox' },
      { command: 'dashboard', description: 'Pin a live panel' },
      { command: 'log', description: 'Session log tail' },
      { command: 'ci', description: 'Latest CI runs' },
      { command: 'ciwatch', description: 'CI run notices' },
      { command: 'update', description: 'Check for a new version' },
      { command: 'goal', description: 'Session goal' },
      { command: 'todo', description: 'Agent todo list' },
      { command: 'clearqueue', description: 'Empty the inbox' },
      { command: 'commands', description: 'Harness commands' },
      { command: 'config', description: 'Config facts; default model' },
      { command: 'instructions', description: 'AGENTS.local.md notes' },
      { command: 'sh', description: 'Run a shell command' },
      { command: 'git', description: 'Project changes and diff' },
      { command: 'worktree', description: 'Git worktrees' },
      { command: 'diff', description: 'Hunk-level diff' },
      { command: 'load', description: 'Machine load' },
      { command: 'subir', description: 'Upload destination' },
      { command: 'macro', description: 'Named prompts' },
      { command: 'recent', description: 'Latest prompts' },
      { command: 'watch', description: 'Mirror selection' },
      { command: 'fork', description: 'Fork at last turn' },
      { command: 'perms', description: 'Permissions' },
      { command: 'skills', description: 'Skills' },
      { command: 'skill', description: 'Apply a skill' },
      { command: 'agents', description: 'Agent presets' },
      { command: 'files', description: 'Browse files' },
      { command: 'ffind', description: 'Find files' },
      { command: 'tasks', description: 'Session reminders' },
      { command: 'newtask', description: 'Reminder wizard' },
      { command: 'taskcancel', description: 'Delete a reminder' },
      { command: 'archive', description: 'Delete this thread' },
      { command: 'unarchive', description: 'Recreate this thread' },
      { command: 'delthread', description: 'Delete the thread only' },
      { command: 'status', description: 'Bot status' },
      { command: 'locale', description: 'Interface language' },
    ], [chatId]).catch((error) => log('warn', 'setMyCommands', error))
  }

  function elect(): void {
    if (config.mode !== 'live') return
    if (leading) {
      if (!telegram.pollAlive()) {
        log('warn', 'poll stopped turning — releasing the lock')
        releaseLock(stateDir)
        leading = false
        yieldedUntil = Date.now() + 15_000
      } else {
        heartbeat(stateDir, (error) => log('warn', 'lock write failed', error))
      }
      return
    }
    if (Date.now() < yieldedUntil) return
    if (!acquireLock(stateDir, (error) => log('warn', 'lock write failed', error))) return
    leading = true
    log('info', `leading the Telegram poll for chat ${chatId}`)
    void publishCommands()
    pollDone = telegram.longPoll(onUpdate, (error) => log('warn', 'poll', error))
    void pollDone.then(() => {
      if (!leading) return
      leading = false
      yieldedUntil = Date.now() + 60_000
      log('warn', 'poll exited (yielded) — backing off for 60s')
    })
  }

  /**
   * One shared cadence: refresh this profile's liveness entry (so poll owners
   * elsewhere refuse to wake this process's sessions), then contest or keep
   * the poll lock. Every active bridge beats — poll ownership and liveness
   * are independent facts.
   */
  function tick(): void {
    beatProfile(stateDir, myProfile, (error) => log('warn', 'profile beat write failed', error))
    elect()
    // Only the poll owner sweeps: one process must own the deletion.
    if (leading) sweepIdleArchives()
  }

  ctx.setInterval(tick, LOCK_INTERVAL_MS)
  tick()

  /**
   * One `/ciwatch` round: only the poll owner asks GitHub (one process, one
   * answer), and each due subscription advances its cursor before the fetch,
   * so a slow or failed call never replays the same window.
   */
  let ciChecking = false
  async function ciTick(): Promise<void> {
    if (!leading || ciChecking) return
    const due = dueWatches(state.ciWatchEntries(), Date.now())
    if (due.length === 0) return
    ciChecking = true
    try {
      for (const [sessionId, watch] of due) {
        state.setCiWatch(sessionId, { minutes: watch.minutes, since: Date.now() })
        const repo = config.ci?.repo ?? DEFAULT_REPO
        try {
          const runs = newRunsSince(await fetchRuns(repo, 10, process.env.GITHUB_TOKEN), watch.since)
          if (runs.length === 0) continue
          const shown = runs.slice(-5)
          await send(sessionId, `${t('ciwatch_header', { n: shown.length })}\n${formatRuns(shown, repo)}`)
        } catch (error) {
          log('warn', 'ci watch', error)
        }
      }
    } finally {
      ciChecking = false
    }
  }

  ctx.setInterval(() => { void ciTick() }, 60_000)

  log('info', `mounted (mode: ${config.mode}, mirror: ${config.mirror}, locale: ${locale()})`)

  // ── teardown ────────────────────────────────────────────────────────────────

  ctx.effect(() => async () => {
    // The election interval is an effect the framework clears itself.
    if (leading) releaseLock(stateDir)
    clearProfileBeat(stateDir, myProfile)
    await telegram.stop()
    for (const timer of typingTimers.values()) clearInterval(timer)
    typingTimers.clear()
    renderer.stop()
    state.flushNow()
    const handles = [...owned.values()]
    owned.clear()
    for (const handle of handles) {
      try {
        await handle.dispose()
      } catch (error) {
        log('warn', 'agent dispose', error)
      }
    }
  }, 'tg-bridge.teardown')
}
