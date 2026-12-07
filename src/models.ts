/**
 * The `/models` picker: every provider, then every model inside it,
 * paginated. Nothing is silently dropped — a large catalogue walks in
 * pages instead of truncating.
 *
 * Three views ride one message:
 *  - **providers**: one button per provider with its model count; tapping
 *    drills in. Both lists paginate in pages of `MODELS_PAGE`.
 *  - **models**: the provider's models grouped under its name; tapping one
 *    pins it (`m:<i>` session / `d:<i>` default), `⬅️` returns to providers.
 *  - **effort**: when the picked model exposes reasoning levels
 *    (`ctx.llm.resolveModelInfo(...).reasoning`), the levels are offered
 *    before the pin lands (`me:<i>` sets one, `me:d` clears it).
 *
 * The pure render works on a `ModelPickerState`; `index.ts` keeps that state
 * per message and re-edits the same card as the person navigates.
 */
import { escapeHtml } from './render.ts'
import { t } from './locale.ts'

/** One model route the picker offers. */
export interface ModelRoute {
  provider: string
  model: string
}

/** One provider row in the providers view. */
export interface ProviderEntry {
  provider: string
  count: number
}

/** One selectable reasoning level, as the adapter named it. */
export interface ReasoningEffortEntry {
  /** Opaque stable value the selection accepts. */
  id: string
  /** Human-readable effort name for the button. */
  name: string
  /** Optional user-facing distinction from otherwise similar efforts. */
  description?: string
}

/** The reasoning levels one exact route exposes. */
export interface ReasoningInfo {
  efforts: ReasoningEffortEntry[]
  /** The adapter's own default, when it configured one. */
  defaultEffort?: string
}

/** How a tap on a model lands: on this session, or on the profile default. */
export type ModelPickPurpose = 'session' | 'default'

/** Per-message picker state, kept in `modelCards`. */
export interface ModelPickerState {
  purpose: ModelPickPurpose
  /** Every route in provider order — nothing filtered out. */
  routes: ModelRoute[]
  /** Every provider with its model count, in provider order. */
  providers: ProviderEntry[]
  /** Which provider's models are showing; undefined in the providers view. */
  provider?: string
  /** Zero-based page inside the current view. */
  page: number
  /** The current route line ("➡️ Actual …"), when known. */
  current?: string
  /** A model tap waiting for its reasoning level; the effort view while set. */
  pendingEffort?: {
    provider: string
    model: string
    efforts: ReasoningEffortEntry[]
    /** The adapter's own default, marked on its button. */
    defaultEffort?: string
  }
  /** The effort the current route runs with, when the agent exposes it. */
  currentEffort?: string
}

/** Page size — both views, both lists. Telegram caps keyboards; 8 rows are comfortable. */
export const MODELS_PAGE = 8

/** The models of one provider, in catalogue order. */
export function providerModels(routes: readonly ModelRoute[], provider: string): ModelRoute[] {
  return routes.filter((route) => route.provider === provider)
}

/** Every provider with its count, first appearance order. */
export function providersOf(routes: readonly ModelRoute[]): ProviderEntry[] {
  const counts = new Map<string, number>()
  for (const route of routes) counts.set(route.provider, (counts.get(route.provider) ?? 0) + 1)
  return [...counts.entries()].map(([provider, count]) => ({ provider, count }))
}

/** One keyboard button as the Bot API shapes it. */
export interface ModelButton {
  text: string
  callback_data: string
}

/**
 * Render the picker for its current view.
 * @param state - the message's picker state.
 * @returns the HTML text and the full inline keyboard.
 */
export function renderModelPicker(state: ModelPickerState): { text: string, keyboard: ModelButton[][] } {
  const pickPrefix = state.purpose === 'default' ? 'd' : 'm'
  const keyboard: ModelButton[][] = []

  if (state.pendingEffort !== undefined) {
    // ── effort view: the picked model's reasoning levels ──
    const pending = state.pendingEffort
    pending.efforts.forEach((effort, index) => {
      const mark = effort.id === state.currentEffort ? '✅ ' : effort.id === pending.defaultEffort ? '⭐ ' : ''
      keyboard.push([{ text: `${mark}${effort.name}`.slice(0, 60), callback_data: `me:${index}` }])
    })
    keyboard.push([{ text: t('models_effort_default'), callback_data: 'me:d' }])
    keyboard.push([{ text: t('models_nav_back_models'), callback_data: 'mback' }])
    const lines = [t('models_effort_title', {
      provider: escapeHtml(pending.provider),
      model: escapeHtml(pending.model),
    })]
    if (state.currentEffort !== undefined) {
      lines.push(t('models_effort_current', { effort: escapeHtml(state.currentEffort) }))
    }
    lines.push(t('models_effort_pick'))
    return { text: lines.join('\n'), keyboard }
  }

  if (state.provider !== undefined) {
    // ── models view: one provider's models, paged ──
    const list = providerModels(state.routes, state.provider)
    const pages = Math.max(1, Math.ceil(list.length / MODELS_PAGE))
    const page = Math.min(Math.max(state.page, 0), pages - 1)
    const start = page * MODELS_PAGE
    for (let i = 0; i < list.length; i++) {
      const route = list[i]!
      if (i >= start && i < start + MODELS_PAGE) {
        keyboard.push([{ text: route.model.slice(0, 60), callback_data: `${pickPrefix}:${i}` }])
      }
    }
    keyboard.push(pageNav(page, pages, 'mpage'))
    keyboard.push([{ text: t('models_nav_back'), callback_data: 'mback' }])
    const lines = [
      `${t('models_provider_title', { provider: escapeHtml(state.provider), n: list.length, page: page + 1, pages })}`,
      state.purpose === 'default' ? t('config_model_pick') : t('models_pick'),
    ]
    if (state.current !== undefined) lines.push(state.current)
    return { text: lines.join('\n'), keyboard }
  }

  // ── providers view: one button per provider, paged ──
  const providers = state.providers
  const pages = Math.max(1, Math.ceil(providers.length / MODELS_PAGE))
  const page = Math.min(Math.max(state.page, 0), pages - 1)
  const slice = providers.slice(page * MODELS_PAGE, (page + 1) * MODELS_PAGE)
  slice.forEach((entry, offset) => {
    keyboard.push([{ text: `${entry.provider} · ${entry.count}`.slice(0, 60), callback_data: `mprov:${page * MODELS_PAGE + offset}` }])
  })
  keyboard.push(pageNav(page, pages, 'mppage'))
  const header = state.purpose === 'default' ? t('config_model_header') : t('models_header')
  const lines = [t('models_providers', { n: providers.length, page: page + 1, pages, header })]
  if (state.current !== undefined) lines.push(state.current)
  lines.push(state.purpose === 'default' ? t('config_model_pick') : t('models_pick'))
  return { text: lines.join('\n'), keyboard }
}

/** `[◀ page n/N ▶]` — arrows only when the direction exists; label always. */
function pageNav(page: number, pages: number, prefix: string): ModelButton[] {
  if (pages <= 1) return []
  const row: ModelButton[] = []
  if (page > 0) row.push({ text: '◀', callback_data: `${prefix}:${page - 1}` })
  row.push({ text: `${page + 1}/${pages}`, callback_data: 'mnoop' })
  if (page < pages - 1) row.push({ text: '▶', callback_data: `${prefix}:${page + 1}` })
  return row
}
