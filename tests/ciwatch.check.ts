/** `/ciwatch`: the argument table, the cadence arithmetic and the run filter. */
import { assert, define, type Check } from './harness.ts'
import { dueWatches, newRunsSince, parseCiWatchArg, type CiWatch } from '../src/ciwatch.ts'
import type { CiRun } from '../src/ci.ts'

function run(over: Partial<CiRun>): CiRun {
  return {
    name: 'CI', status: 'completed', conclusion: 'success', sha: 'abc', title: 'x',
    url: 'u', at: 1_000, ...over,
  }
}

export const ciwatchChecks: Check[] = [
  define('the argument table: show, off, a range, or bad', () => {
    assert(parseCiWatchArg('').kind === 'show', 'nothing shows')
    assert(parseCiWatchArg('  ').kind === 'show', 'whitespace shows')
    assert(parseCiWatchArg('off').kind === 'off', 'off clears')
    assert(parseCiWatchArg('OFF').kind === 'off', 'off is case-insensitive')
    const five = parseCiWatchArg('5')
    assert(five.kind === 'set' && five.minutes === 5, '5 sets five minutes')
    for (const bad of ['0', '121', 'abc', '2.5', '-3']) {
      assert(parseCiWatchArg(bad).kind === 'bad', `${bad} is refused`)
    }
  }),

  define('a subscription is due once its cadence elapsed', () => {
    const now = 10_000_000
    const entries: Array<[string, CiWatch]> = [
      ['due', { minutes: 5, since: now - 5 * 60_000 }],
      ['early', { minutes: 10, since: now - 5 * 60_000 }],
      ['stale', { minutes: 1, since: now - 60_000 }],
    ]
    const due = dueWatches(entries, now).map(([id]) => id)
    assert(due.length === 2, `two entries are due (got ${due.join(',')})`)
    assert(due.includes('due'), 'the exact boundary counts')
    assert(due.includes('stale'), 'an overdue entry counts')
    assert(!due.includes('early'), 'a young entry waits')
    assert(dueWatches([], now).length === 0, 'nothing to check is nothing due')
  }),

  define('only completed runs newer than the cursor are news, oldest first', () => {
    const runs: CiRun[] = [
      run({ at: 300, sha: 'newest' }),
      run({ at: 50, sha: 'old' }),
      run({ at: 200, sha: 'running', status: 'in_progress', conclusion: null }),
      run({ at: 150, sha: 'middle' }),
    ]
    const news = newRunsSince(runs, 100)
    assert(news.map((r) => r.sha).join(',') === 'middle,newest', 'the filter drops old and running runs and sorts by time')
    assert(newRunsSince(runs, 1_000).length === 0, 'nothing newer than the cursor')
  }),
]
