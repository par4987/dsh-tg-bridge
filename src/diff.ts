/**
 * Unified-diff splitting for the `/diff` card: one git diff becomes a list
 * of independently addressable hunks.
 *
 * A hunk is addressed by a content hash, never by its index alone: between
 * drawing the card and tapping a button the working tree can move, so the
 * revert re-splits the CURRENT diff and only acts on a hunk whose hash still
 * matches what the person saw. Pure on purpose — the suite drives the parser
 * without a repository.
 */

/** One hunk of a unified diff, with what a single-hunk patch needs. */
export interface DiffHunk {
  /** Path the hunk touches (the `b/` side, or `a/` for a deletion). */
  file: string
  /** The file-level header lines (`diff --git`, `index`, `---`, `+++`). */
  header: string
  /** The `@@ … @@` line plus its body. */
  hunk: string
  /** Stable content hash of header + hunk, for the stale check. */
  hash: string
  /** Lines added by this hunk. */
  added: number
  /** Lines removed by this hunk. */
  removed: number
}

/** djb2 over the text: stable across runs, enough to detect a moved hunk. */
export function hashText(text: string): string {
  let hash = 5381
  for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0
  return hash.toString(16).padStart(8, '0')
}

/** The path a file header names, preferring the `+++ b/` side. */
function fileOf(header: string): string {
  const plus = /^\+\+\+ (?:b\/)?(.+)$/m.exec(header)
  if (plus?.[1] !== undefined) return plus[1].trim()
  const git = /^diff --git a\/(.+?) b\/(.+)$/m.exec(header)
  return (git?.[2] ?? git?.[1] ?? '?').trim()
}

/**
 * Split one unified diff into hunks.
 * @param patch - the complete `git diff` output.
 * @returns every textual hunk in file order; binary files contribute none.
 */
export function splitDiff(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = []
  const lines = patch.split('\n')
  let header: string[] = []
  let hunk: string[] | undefined
  let file = '?'

  const close = (): void => {
    if (hunk === undefined) return
    const headerText = header.join('\n')
    const hunkText = hunk.join('\n')
    let added = 0
    let removed = 0
    for (const line of hunk) {
      if (line.startsWith('+')) added += 1
      else if (line.startsWith('-')) removed += 1
    }
    hunks.push({
      file,
      header: headerText,
      hunk: hunkText,
      hash: hashText(`${headerText}\n${hunkText}`),
      added,
      removed,
    })
    hunk = undefined
  }

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      close()
      header = [line]
      file = '?'
      continue
    }
    if (line.startsWith('@@')) {
      close()
      if (header.length === 0) header = [line]
      hunk = [line]
      continue
    }
    if (hunk !== undefined) {
      // A hunk body runs until the next hunk or file header. A trailing
      // empty line from the final split stays out.
      hunk.push(line)
      continue
    }
    if (header.length > 0) header.push(line)
    if (line.startsWith('+++ ')) file = fileOf(header.join('\n'))
  }
  close()
  // The final split leaves one empty string after the last body line.
  for (const entry of hunks) entry.hunk = entry.hunk.replace(/\n$/, '')
  return hunks.filter((entry) => entry.hunk.length > 0)
}

/** Rebuild a patch carrying exactly one hunk, ready for `git apply -R`. */
export function hunkPatch(hunk: DiffHunk): string {
  return `${hunk.header}\n${hunk.hunk}\n`
}
