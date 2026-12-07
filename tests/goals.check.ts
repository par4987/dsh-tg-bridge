/** The goal and todo views: phase marks, rounds and the list fold. */
import { assert, define, type Check } from './harness.ts'
import { setLocale } from '../src/locale.ts'
import { formatGoal, formatTodoList, todoMark, type GoalViewLike, type TodoItemLike } from '../src/goals.ts'

function goal(over: Partial<GoalViewLike> = {}): GoalViewLike {
  return {
    id: 'g1', revision: 3, objective: 'Arreglar el build', phase: 'active',
    maxGoalRounds: 10, roundsStarted: 2, ...over,
  }
}

export const goalsChecks: Check[] = [
  define('no goal renders the honest none', () => {
    setLocale('es')
    assert(formatGoal(undefined).includes('/goal'), 'the none text points at the command')
  }),

  define('a goal card shows objective, phase and rounds', () => {
    setLocale('es')
    const text = formatGoal(goal())
    assert(text.includes('Arreglar el build'), 'the objective draws')
    assert(text.includes('active'), 'the phase draws')
    assert(text.includes('2/10'), 'the rounds draw against the cap')
    assert(text.startsWith('🎯'), 'an active goal leads with its mark')
  }),

  define('each phase has its own mark, and a block carries its reason', () => {
    setLocale('es')
    assert(formatGoal(goal({ phase: 'paused' })).startsWith('⏸'), 'paused')
    assert(formatGoal(goal({ phase: 'complete' })).startsWith('✅'), 'complete')
    const blocked = formatGoal(goal({ phase: 'blocked', blockedReason: { code: 'x', message: 'falta la API key' } }))
    assert(blocked.startsWith('⛔'), 'blocked')
    assert(blocked.includes('falta la API key'), 'the blocked message shows')
  }),

  define('todo marks map the three statuses', () => {
    assert(todoMark('pending') === '⬜', 'pending')
    assert(todoMark('in_progress') === '⏳', 'in progress')
    assert(todoMark('completed') === '✅', 'completed')
  }),

  define('the todo list folds a whole snapshot with its count', () => {
    setLocale('es')
    const items: TodoItemLike[] = [
      { content: 'leer el código', status: 'completed' },
      { content: 'escribir el fix', status: 'in_progress' },
      { content: 'correr tests', status: 'pending' },
    ]
    const text = formatTodoList(items)
    assert(text.includes('1/3'), 'the done count draws')
    assert(text.includes('✅ leer el código'), 'a completed entry keeps its mark')
    assert(text.includes('⏳ escribir el fix'), 'the running entry shows its mark')
    assert(text.includes('⬜ correr tests'), 'a pending entry shows its mark')
    assert(formatTodoList([]) === '☑️ No hay lista de tareas en esta sesión.', 'an empty list says so')
  }),
]
