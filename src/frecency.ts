import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {
  branchCommitTimes,
  listWorktrees,
  stateDir,
  type Worktree,
  worktreeName,
} from './git'

// Per-repo frecency database for ranking worktrees, stored in the state dir
// (inside .git, so git never sees it). Keyed by absolute worktree path.
type Entry = {score: number; lastAccess: number}
type Db = Record<string, Entry>

const HOUR = 3_600_000
const DAY = 24 * HOUR
const WEEK = 7 * DAY

const fileFor = async (root: string) =>
  join(await stateDir(root), 'frecency.json')

async function load(root: string): Promise<Db> {
  const file = Bun.file(await fileFor(root))
  if (!(await file.exists())) return {}
  try {
    const data = JSON.parse(await file.text())
    return data && typeof data === 'object' ? (data as Db) : {}
  } catch {
    return {} // tolerate a missing/corrupt file
  }
}

async function save(root: string, db: Db): Promise<void> {
  await mkdir(await stateDir(root), {recursive: true})
  await Bun.write(await fileFor(root), JSON.stringify(db))
}

// zoxide's frecency curve applied to a single entry. `lastActivity` is the
// later of the last visit and the worktree's last own commit, so committing
// somewhere keeps it fresh without inflating its visit count.
function frecency(entry: Entry, lastActivity: number, now: number): number {
  const age = now - lastActivity
  if (age < HOUR) return entry.score * 4
  if (age < DAY) return entry.score * 2
  if (age < WEEK) return entry.score / 2
  return entry.score / 4
}

// Record `visits` visits to `path` (+visits score, refresh timestamp) and
// prune entries for worktrees that no longer exist.
export async function recordAccess(
  root: string,
  path: string,
  visits = 1,
): Promise<void> {
  const db = await load(root)
  const entry = db[path] ?? {score: 0, lastAccess: 0}
  db[path] = {score: entry.score + visits, lastAccess: Date.now()}

  const live = new Set((await listWorktrees()).map((w) => w.path))
  const pruned: Db = {}
  for (const [key, value] of Object.entries(db)) {
    if (live.has(key)) pruned[key] = value
  }
  await save(root, pruned)
}

// Carry an entry's score over when a worktree's path changes (a rename), so a
// moved worktree keeps its ranking instead of starting cold. No-op when the old
// path had no entry.
export async function renameAccess(
  root: string,
  from: string,
  to: string,
): Promise<void> {
  const db = await load(root)
  const entry = db[from]
  if (!entry) return
  delete db[from]
  db[to] = entry
  await save(root, db)
}

// Sort worktrees by frecency (desc), then last activity (desc), then name
// length (asc), then name (asc). Activity is a visit or a commit that isn't
// on the trunk. Unvisited worktrees score 0, so commits only order them
// among themselves.
export async function rank(
  root: string,
  worktrees: Worktree[],
): Promise<Worktree[]> {
  const [db, commitTimes] = await Promise.all([
    load(root),
    branchCommitTimes(worktrees),
  ])
  const now = Date.now()
  const activityOf = (w: Worktree) =>
    Math.max(db[w.path]?.lastAccess ?? 0, commitTimes.get(w.path) ?? 0)
  const scoreOf = (w: Worktree) => {
    const e = db[w.path]
    return e ? frecency(e, activityOf(w), now) : 0
  }

  return [...worktrees].sort((a, b) => {
    const byScore = scoreOf(b) - scoreOf(a)
    if (byScore !== 0) return byScore
    const byActivity = activityOf(b) - activityOf(a)
    if (byActivity !== 0) return byActivity
    const nameA = worktreeName(a)
    const nameB = worktreeName(b)
    return nameA.length - nameB.length || nameA.localeCompare(nameB)
  })
}
