/**
 * `/ciwatch`: the parsing and due-ness of a CI subscription, plus the run
 * filter that decides what is worth a notification.
 *
 * Pure on purpose: the suite drives the argument table and the cursor
 * arithmetic without a network or a clock.
 */
import type { CiRun } from './ci.ts'

/** One `/ciwatch` subscription: how often, and from when to report. */
export interface CiWatch {
  /** Minutes between checks. */
  minutes: number
  /** Epoch milliseconds of the last check; only newer runs are reported. */
  since: number
}

/** What one `/ciwatch` argument means. */
export type CiWatchArg =
  | { kind: 'show' }
  | { kind: 'off' }
  | { kind: 'set', minutes: number }
  | { kind: 'bad' }

/**
 * Parse the `/ciwatch` argument: nothing shows, `off` clears, and an integer
 * between 1 and 120 sets the cadence.
 */
export function parseCiWatchArg(arg: string): CiWatchArg {
  const trimmed = arg.trim().toLowerCase()
  if (trimmed.length === 0) return { kind: 'show' }
  if (trimmed === 'off') return { kind: 'off' }
  const minutes = Number(trimmed)
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) return { kind: 'bad' }
  return { kind: 'set', minutes }
}

/** The subscriptions whose cadence elapsed by `now`. */
export function dueWatches(
  entries: ReadonlyArray<[string, CiWatch]>,
  now: number,
): Array<[string, CiWatch]> {
  return entries.filter(([, watch]) => now - watch.since >= watch.minutes * 60_000)
}

/**
 * The completed runs newer than the cursor, oldest first: a running run is
 * not news yet, and the order keeps a burst readable.
 */
export function newRunsSince(runs: readonly CiRun[], since: number): CiRun[] {
  return runs
    .filter((run) => run.at > since && run.status === 'completed')
    .sort((a, b) => a.at - b.at)
}
