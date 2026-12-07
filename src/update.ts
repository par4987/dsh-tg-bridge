/**
 * `/update`: compare the installed package version with the one published on
 * the repository's branch, and point at the exact install.
 *
 * The plugin cannot swap its own loaded module safely, so the check only
 * reports: the person installs from the app and restarts. Version comparison
 * is pure and tested; fetching is the thin network edge.
 */

/** The `update` configuration block. */
export interface UpdateConfigLike {
  /** `owner/repo` on GitHub; defaults to this bridge's own. */
  repo?: string
  /** Branch to read; defaults to `master`. */
  branch?: string
}

/** One update check's answer. */
export interface UpdateInfo {
  /** The installed package version. */
  current: string
  /** The version published on the branch. */
  latest: string
  /** Head commit of the branch, when the API answered it. */
  sha?: string
  /** True when the published version is newer than the installed one. */
  behind: boolean
  repo: string
  branch: string
}

/** The repo `/update` reads when nothing configures another. */
export const DEFAULT_UPDATE_REPO = 'par4987/dsh-tg-bridge'
/** The branch `/update` reads when nothing configures another. */
export const DEFAULT_UPDATE_BRANCH = 'master'

/** Split a version into its numeric core and optional prerelease tail. */
function parseVersion(value: string): { nums: number[], pre?: string } {
  const trimmed = value.trim().replace(/^v/i, '')
  const dash = trimmed.indexOf('-')
  const core = dash === -1 ? trimmed : trimmed.slice(0, dash)
  const pre = dash === -1 ? undefined : trimmed.slice(dash + 1)
  const nums = core.split('.').map((part) => {
    const n = Number.parseInt(part, 10)
    return Number.isFinite(n) ? n : 0
  })
  return { nums, ...(pre === undefined ? {} : { pre }) }
}

/**
 * Semver-ish comparison of two versions: numeric core first, then
 * prerelease (a prerelease sorts BELOW its release).
 * @returns -1 when `a < b`, 0 when equal, 1 when `a > b`.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  for (let i = 0; i < 3; i++) {
    const x = pa.nums[i] ?? 0
    const y = pb.nums[i] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  if (pa.pre === pb.pre) return 0
  if (pa.pre === undefined) return 1
  if (pb.pre === undefined) return -1
  return pa.pre < pb.pre ? -1 : 1
}

/** Whether `latest` is strictly newer than `current`. */
export function isNewer(current: string, latest: string): boolean {
  return compareVersions(latest, current) > 0
}

/**
 * Ask GitHub for the branch's package version and head commit.
 * @param repo - `owner/repo`.
 * @param branch - branch to read.
 * @param current - the installed version, echoed in the answer.
 * @param token - optional `GITHUB_TOKEN`, lifting the rate limit.
 * @throws when the raw manifest cannot be read.
 */
export async function fetchUpdate(repo: string, branch: string, current: string, token?: string): Promise<UpdateInfo> {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json' }
  if (token !== undefined && token.length > 0) headers.Authorization = `Bearer ${token}`
  const manifest = await fetch(`https://raw.githubusercontent.com/${repo}/${branch}/package.json`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  })
  if (!manifest.ok) throw new Error(`GitHub HTTP ${manifest.status}`)
  const pkg = await manifest.json() as { version?: unknown }
  const latest = typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  let sha: string | undefined
  try {
    const commit = await fetch(`https://api.github.com/repos/${repo}/commits/${branch}`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    })
    if (commit.ok) {
      const body = await commit.json() as { sha?: unknown }
      if (typeof body.sha === 'string') sha = body.sha
    }
  } catch {
    /* the head commit is a nicety: the branch name still addresses the install */
  }
  return {
    current,
    latest,
    ...(sha === undefined ? {} : { sha }),
    behind: isNewer(current, latest),
    repo,
    branch,
  }
}
