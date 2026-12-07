/**
 * The bridge's own durable state: the session ↔ forum-thread mapping, which
 * session the chat root points at, the last title learned for each session,
 * the interface language, and accumulated token usage.
 *
 * Several profiles may load the bridge at once (web and desktop), so every
 * access re-reads the file and every mutation persists immediately: writers
 * merge per mutation instead of clobbering each other's whole epoch. A
 * mapping records the profile that created the session, so an inbound prompt
 * can refuse to wake a session another live process is already driving.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** What the bridge remembers about one mapped session. */
export interface MappedSession {
  /** Forum thread id, once a topic exists. */
  threadId?: number
  /** The thread was closed (`/archive` or the idle sweep) — the mirror stays silent. */
  archived?: boolean
  /** Last title known for the session, learned from its first human prompt. */
  title?: string
  /** Last real interaction, in epoch milliseconds. */
  lastIdle?: number
  /** When the mapping was created — the sweep gives a fresh mapping one full window before deleting its thread. */
  mappedAt?: number
  /** Token usage accumulated from committed assistant messages. */
  usage?: { inputTokens: number, outputTokens: number, totalTokens: number }
  /** Usage of the most recently committed assistant message. */
  lastUsage?: { inputTokens: number, outputTokens: number, totalTokens: number }
  /** The profile whose process created and drives this session. */
  profile?: string
}

interface StoredState {
  /** sessionId -> mapping. */
  sessions?: Record<string, MappedSession>
  /** Session the chat root prompts go to. */
  rootTarget?: string
  /** Interface language remembered across restarts. */
  locale?: 'es' | 'en'
  /** In-flight reminder-wizard drafts, sessionId -> draft. */
  wizardDrafts?: Record<string, WizardDraft>
  /** Runtime mirror selection made by `/watch`; absent means everything. */
  watch?: WatchSelection
  /** Upload destinations set by `/subir`: sessionId -> folder. */
  upload?: Record<string, string>
  /** `/ciwatch` subscriptions: sessionId -> cursor. */
  ciWatches?: Record<string, CiWatch>
}

/** One `/ciwatch` subscription: how often, and from when to report. */
export interface CiWatch {
  /** Minutes between checks. */
  minutes: number
  /** Epoch milliseconds of the last check; only newer runs are reported. */
  since: number
}

/**
 * What `/watch` chose to mirror: everything (the default), one session, or
 * nothing. The selection rides `watched()`, so a restart keeps it.
 */
export interface WatchSelection {
  mode: 'all' | 'one' | 'off'
  /** The single session `mode: 'one'` mirrors. */
  session?: string
}

/** Token usage carried by one committed assistant message. */
export interface UsageDelta {
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

/**
 * One in-flight reminder-wizard draft, persisted per session so a profile
 * restart keeps the conversation mid-wizard instead of losing it.
 */
export interface WizardDraft {
  /** Which question the wizard is asking next. */
  step: 'name' | 'prompt' | 'type' | 'detail' | 'confirm'
  /** The reminder name, once answered. */
  name: string
  /** The prompt the agent will run, once answered. */
  prompt: string
  /** The cadence picked so far. */
  type?: 'once' | 'daily' | 'weekly' | 'minutes'
  /** The cadence detail (date, time, or interval), once answered. */
  detail?: string
}

/**
 * The persisted mapping store. Every access re-reads the state file, so
 * concurrent bridge processes observe each other's mutations; a write
 * failure logs through the injected callback and never throws — a lost
 * persist costs a duplicate topic, not the bridge.
 */
export class BridgeState {
  constructor(
    private readonly file: string,
    private readonly onWarn: (message: string, detail?: unknown) => void = () => {},
  ) {}

  /** Re-read the file: writers in other processes must not be clobbered. */
  private load(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf-8')) as StoredState
      this.sessions = new Map(Object.entries(parsed.sessions ?? {})
        .filter(([, mapping]) => mapping !== null && typeof mapping === 'object'))
      this.rootTarget = parsed.rootTarget
      this.locale = parsed.locale === 'es' || parsed.locale === 'en' ? parsed.locale : undefined
      this.drafts = new Map(Object.entries(parsed.wizardDrafts ?? {})
        .filter(([, draft]) => draft !== null && typeof draft === 'object'))
      const storedWatch = parsed.watch
      this.watch = storedWatch !== null && typeof storedWatch === 'object'
        ? {
            mode: storedWatch.mode === 'one' || storedWatch.mode === 'off' ? storedWatch.mode : 'all',
            ...(typeof storedWatch.session === 'string' ? { session: storedWatch.session } : {}),
          }
        : { mode: 'all' }
      this.uploads = new Map(Object.entries(parsed.upload ?? {})
        .filter(([, dir]) => typeof dir === 'string'))
      this.ciWatches = new Map(Object.entries(parsed.ciWatches ?? {})
        .filter(([, watch]) => watch !== null && typeof watch === 'object'
          && typeof (watch as CiWatch).minutes === 'number'
          && typeof (watch as CiWatch).since === 'number'))
    } catch {
      /* first run or a corrupt file — start empty */
    }
  }

  private sessions = new Map<string, MappedSession>()
  private rootTarget: string | undefined
  private locale: 'es' | 'en' | undefined
  private drafts = new Map<string, WizardDraft>()
  private watch: WatchSelection = { mode: 'all' }
  private uploads = new Map<string, string>()
  private ciWatches = new Map<string, CiWatch>()

  private persist(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const sessions: Record<string, MappedSession> = {}
      for (const [id, mapping] of this.sessions) sessions[id] = mapping
      const wizardDrafts: Record<string, WizardDraft> = {}
      for (const [id, draft] of this.drafts) wizardDrafts[id] = draft
      const payload: StoredState = {
        sessions,
        wizardDrafts,
        ...(this.rootTarget === undefined ? {} : { rootTarget: this.rootTarget }),
        ...(this.locale === undefined ? {} : { locale: this.locale }),
        ...(this.watch.mode === 'all' ? {} : { watch: this.watch }),
        ...(this.uploads.size === 0 ? {} : { upload: Object.fromEntries(this.uploads) }),
        ...(this.ciWatches.size === 0 ? {} : { ciWatches: Object.fromEntries(this.ciWatches) }),
      }
      writeFileSync(this.file, JSON.stringify(payload, null, 2), 'utf-8')
    } catch (error) {
      this.onWarn('state: persist failed', error)
    }
  }

  /** The mapping record, creating an empty one when the session is new. */
  mapping(sessionId: string): MappedSession {
    this.load()
    let mapping = this.sessions.get(sessionId)
    if (mapping === undefined) {
      mapping = { mappedAt: Date.now() }
      this.sessions.set(sessionId, mapping)
    }
    return mapping
  }

  /** Whether any mapping exists for the session. */
  has(sessionId: string): boolean {
    this.load()
    return this.sessions.has(sessionId)
  }

  /** Remember the thread id for a session. */
  setThread(sessionId: string, threadId: number): void {
    this.mapping(sessionId).threadId = threadId
    this.persist()
  }

  /**
   * Record which profile's process drives the session. Claimed before any
   * prompt can reach it, so the poll owner can tell a foreign live session
   * from one it is safe to resume.
   */
  claim(sessionId: string, profile: string): void {
    const mapping = this.mapping(sessionId)
    if (mapping.profile === profile) return
    mapping.profile = profile
    this.persist()
  }

  /** The profile that owns the session, when recorded. */
  profileOf(sessionId: string): string | undefined {
    this.load()
    return this.sessions.get(sessionId)?.profile
  }

  /** Forget a session entirely — its thread was deleted by hand. */
  remove(sessionId: string): void {
    this.load()
    if (!this.sessions.delete(sessionId)) return
    if (this.rootTarget === sessionId) this.rootTarget = undefined
    this.persist()
  }

  /** Forget a mapping by its thread id — the dead-thread healing path. */
  removeByThread(threadId: number): void {
    this.load()
    let changed = false
    for (const [id, mapping] of this.sessions) {
      if (mapping.threadId === threadId) {
        this.sessions.delete(id)
        if (this.rootTarget === id) this.rootTarget = undefined
        changed = true
      }
    }
    if (changed) this.persist()
  }

  /** Known thread id for a session, if a topic was ever created. */
  threadOf(sessionId: string): number | undefined {
    this.load()
    return this.sessions.get(sessionId)?.threadId
  }

  /** Which session owns a thread — the inverse lookup for inbound messages. */
  sessionOf(threadId: number): string | undefined {
    this.load()
    for (const [id, mapping] of this.sessions) {
      if (mapping.threadId === threadId) return id
    }
    return undefined
  }

  /** Resolve a session id by prefix, the way `/use` and replies name them. */
  sessionByPrefix(prefix: string): string | undefined {
    this.load()
    const trimmed = prefix.trim().toLowerCase()
    if (trimmed.length === 0) return undefined
    for (const id of this.sessions.keys()) {
      if (id.toLowerCase().startsWith(trimmed)) return id
    }
    return undefined
  }

  /** Forget a session's thread but keep its title, usage and archived flag. */
  clearThread(sessionId: string): void {
    const mapping = this.mapping(sessionId)
    if (mapping.threadId === undefined) return
    delete mapping.threadId
    this.persist()
  }

  /** Whether the session's thread is closed ("archived"). */
  isArchived(sessionId: string): boolean {
    this.load()
    return this.sessions.get(sessionId)?.archived === true
  }

  /** Mark a session's thread open or closed. */
  setArchived(sessionId: string, archived: boolean): void {
    const mapping = this.mapping(sessionId)
    if (archived) mapping.archived = true
    else delete mapping.archived
    this.persist()
  }

  /** Record the latest learned title. */
  setTitle(sessionId: string, title: string): void {
    const mapping = this.mapping(sessionId)
    if (mapping.title === title) return
    mapping.title = title
    this.persist()
  }

  /** The latest learned title, if any. */
  titleOf(sessionId: string): string | undefined {
    this.load()
    return this.sessions.get(sessionId)?.title
  }

  /** Record a real interaction moment. */
  touchIdle(sessionId: string, at = Date.now()): void {
    const mapping = this.mapping(sessionId)
    if (mapping.lastIdle === at) return
    mapping.lastIdle = at
    this.persist()
  }

  /** Fold one committed assistant usage record into the session total. */
  addUsage(sessionId: string, delta: UsageDelta | undefined): void {
    if (delta === undefined) return
    const mapping = this.mapping(sessionId)
    const usage = mapping.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    usage.inputTokens += delta.inputTokens
    usage.outputTokens += delta.outputTokens
    usage.totalTokens += delta.totalTokens
    mapping.usage = usage
    mapping.lastUsage = delta
    this.persist()
  }

  /** The accumulated and last-turn usage recorded for a session. */
  usageOf(sessionId: string): { total: UsageDelta | undefined, last: UsageDelta | undefined } {
    this.load()
    const mapping = this.sessions.get(sessionId)
    return {
      total: mapping === undefined ? undefined : mapping.usage,
      last: mapping === undefined ? undefined : mapping.lastUsage,
    }
  }

  /** The session the chat root prompts go to. */
  rootSession(): string | undefined {
    this.load()
    return this.rootTarget
  }

  setRootSession(sessionId: string | undefined): void {
    this.load()
    this.rootTarget = sessionId
    this.persist()
  }

  /** The remembered interface language. */
  savedLocale(): 'es' | 'en' | undefined {
    this.load()
    return this.locale
  }

  setSavedLocale(locale: 'es' | 'en'): void {
    this.load()
    this.locale = locale
    this.persist()
  }

  /** The session's in-flight wizard draft, when one survived a restart. */
  wizardOf(sessionId: string): WizardDraft | undefined {
    this.load()
    return this.drafts.get(sessionId)
  }

  /** Save (or clear, with undefined) the session's in-flight wizard draft. */
  setWizard(sessionId: string, draft: WizardDraft | undefined): void {
    this.load()
    if (draft === undefined) {
      if (!this.drafts.delete(sessionId)) return
    } else {
      this.drafts.set(sessionId, draft)
    }
    this.persist()
  }

  /** Every mapping, for `/ls`, `/find` and the idle sweep. */
  entries(): Array<[string, MappedSession]> {
    this.load()
    return [...this.sessions.entries()]
  }

  /** How many mappings exist. */
  size(): number {
    this.load()
    return this.sessions.size
  }

  /** The `/watch` selection: everything (default), one session, or nothing. */
  watchOf(): WatchSelection {
    this.load()
    return this.watch
  }

  /** Set the `/watch` selection; the default ('all') clears the stored key. */
  setWatch(selection: WatchSelection): void {
    this.load()
    if (selection.mode === this.watch.mode && selection.session === this.watch.session) return
    this.watch = selection
    this.persist()
  }

  /**
   * Whether the session earns a thread and a mirror right now: the mapping
   * exists, the thread is not archived, and `/watch` did not exclude it.
   */
  isWatched(sessionId: string): boolean {
    this.load()
    if (!this.sessions.has(sessionId) || this.sessions.get(sessionId)?.archived === true) return false
    if (this.watch.mode === 'off') return false
    if (this.watch.mode === 'one') return this.watch.session === sessionId
    return true
  }

  /** The upload destination `/subir` set for a session, when one is set. */
  uploadTargetOf(sessionId: string): string | undefined {
    this.load()
    return this.uploads.get(sessionId)
  }

  /** Set (or, with undefined, clear) a session's upload destination. */
  setUploadTarget(sessionId: string, dir: string | undefined): void {
    this.load()
    if (dir === undefined) {
      if (!this.uploads.delete(sessionId)) return
    } else {
      if (this.uploads.get(sessionId) === dir) return
      this.uploads.set(sessionId, dir)
    }
    this.persist()
  }

  /** One session's `/ciwatch` subscription, when it has one. */
  ciWatchOf(sessionId: string): CiWatch | undefined {
    this.load()
    return this.ciWatches.get(sessionId)
  }

  /** Set (or, with undefined, clear) a session's `/ciwatch` subscription. */
  setCiWatch(sessionId: string, watch: CiWatch | undefined): void {
    this.load()
    if (watch === undefined) {
      if (!this.ciWatches.delete(sessionId)) return
    } else {
      this.ciWatches.set(sessionId, watch)
    }
    this.persist()
  }

  /** Every `/ciwatch` subscription, for the poll tick. */
  ciWatchEntries(): Array<[string, CiWatch]> {
    this.load()
    return [...this.ciWatches.entries()]
  }

  /** Flush the state file now; returns whether one exists. */
  flushNow(): boolean {
    this.load()
    this.persist()
    return existsSync(this.file)
  }
}
