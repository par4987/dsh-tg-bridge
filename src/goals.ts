/**
 * The goal and todo views the bridge renders: the `/goal` service face and
 * the `/todo` list folded from the session's `todo/write` snapshots.
 *
 * Both are pure formatters over structural types, so the suite drives them
 * without a harness runtime.
 */
import { escapeHtml } from './render.ts'
import { t } from './locale.ts'

/** The `goal` service's live view, trimmed to what the card shows. */
export interface GoalViewLike {
  id: string
  revision: number
  objective: string
  phase: 'active' | 'paused' | 'blocked' | 'complete'
  blockedReason?: { code: string, message: string }
  maxGoalRounds: number
  roundsStarted: number
}

/** The `goal` service face the command drives. */
export interface GoalServiceLike {
  get(agent: unknown): GoalViewLike | undefined
  create(agent: unknown, request: { objective: string, maxGoalRounds?: number }): GoalViewLike
  edit(agent: unknown, ref: GoalViewLike, request: { objective?: string, maxGoalRounds?: number }): GoalViewLike
  pause(agent: unknown, ref: GoalViewLike): GoalViewLike
  resume(agent: unknown, ref: GoalViewLike): GoalViewLike
  complete(agent: unknown, ref: GoalViewLike): GoalViewLike
  clear(agent: unknown, ref: GoalViewLike): unknown
}

/** One entry of the agent's todo list. */
export interface TodoItemLike {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

/** The phase glyph the goal card leads with. */
function phaseMark(phase: GoalViewLike['phase']): string {
  if (phase === 'complete') return '✅'
  if (phase === 'paused') return '⏸'
  if (phase === 'blocked') return '⛔'
  return '🎯'
}

/**
 * The goal card: phase, objective, rounds and the blocked reason.
 * @param view - the current goal, or undefined when there is none.
 */
export function formatGoal(view: GoalViewLike | undefined): string {
  if (view === undefined) return t('goal_none')
  const blocked = view.blockedReason === undefined
    ? ''
    : t('goal_blocked', { message: escapeHtml(view.blockedReason.message.slice(0, 200)) })
  return t('goal_show', {
    mark: phaseMark(view.phase),
    phase: view.phase,
    objective: escapeHtml(view.objective.slice(0, 500)),
    rounds: view.roundsStarted,
    max: view.maxGoalRounds,
    blocked,
  })
}

/** The todo list's status mark. */
export function todoMark(status: TodoItemLike['status']): string {
  if (status === 'completed') return '✅'
  if (status === 'in_progress') return '⏳'
  return '⬜'
}

/**
 * The todo card, one line per entry in the agent's order.
 * @param items - the latest whole-list snapshot.
 */
export function formatTodoList(items: readonly TodoItemLike[]): string {
  if (items.length === 0) return t('todo_none')
  const done = items.filter((item) => item.status === 'completed').length
  const lines = items.map((item) => t('todo_item', {
    mark: todoMark(item.status),
    text: escapeHtml(item.content.slice(0, 200)),
  }))
  return `${t('todo_header', { done, n: items.length })}${lines.join('')}`
}
