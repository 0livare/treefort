import {existsSync, statSync} from 'node:fs'
import {mkdir, rename} from 'node:fs/promises'
import {basename, isAbsolute, join, relative, resolve, sep} from 'node:path'
import {
  changedLines,
  diffSimilarity,
  lineCount,
  MIN_CHANGED_LINES,
  SIMILARITY_THRESHOLD,
} from './diff-similarity'
import {subjectHasTicket, ticketKey} from './ticket'

// Directories (under the repo root) that hold worktrees. Claude Code manages
// its own worktrees under .claude/worktrees, and can only reopen a worktree
// by name (claude --worktree) when it lives there — so a repo that has that
// directory gets new worktrees there instead.
export const WORKTREE_DIR = '.worktrees'
const CLAUDE_DIR = '.claude'
export const CLAUDE_WORKTREE_DIR = `${CLAUDE_DIR}/worktrees`

// Both layouts are always recognized when reading; only one is written to.
const WORKTREE_DIRS = [CLAUDE_WORKTREE_DIR, WORKTREE_DIR]

// Where new worktrees go, relative to the repo root. An existing
// .claude/worktrees always wins, and a Claude Code repo that has no worktrees
// yet starts out there too. Once worktrees exist elsewhere, though, the layout
// stays put rather than splitting across two homes.
export async function worktreesDir(root: string): Promise<string> {
  if (existsSync(join(root, CLAUDE_WORKTREE_DIR))) return CLAUDE_WORKTREE_DIR
  if (!existsSync(join(root, CLAUDE_DIR))) return WORKTREE_DIR
  const worktrees = await listWorktrees()
  return worktrees.some((w) => !w.isMain) ? WORKTREE_DIR : CLAUDE_WORKTREE_DIR
}

// A worktree's name as `claude --worktree` addresses it, or null when the
// worktree doesn't live where Claude Code can find it.
export function claudeWorktreeName(
  root: string,
  worktreePath: string,
): string | null {
  const prefix = join(root, CLAUDE_WORKTREE_DIR) + sep
  return worktreePath.startsWith(prefix)
    ? worktreePath.slice(prefix.length)
    : null
}

// True for a linked worktree the switcher leaves out by default: its directory
// is gone, or it lives outside the worktrees dirs (e.g. one some other tool
// made elsewhere on disk).
export function isStray(root: string, w: Worktree): boolean {
  if (w.isMain) return false
  const managed = WORKTREE_DIRS.some((dir) =>
    w.path.startsWith(join(root, dir) + sep),
  )
  return !managed || !existsSync(w.path)
}

export type Worktree = {
  path: string
  branch: string | null // short name, or null when detached
  head: string // commit hash
  isMain: boolean
  isBare: boolean // bare-clone layout: the main entry is the bare repo itself
  isCurrent: boolean
}

type RunResult = {code: number; stdout: string; stderr: string}

async function run(cmd: string[], cwd?: string): Promise<RunResult> {
  const proc = Bun.spawn(cmd, {cwd, stdout: 'pipe', stderr: 'pipe'})
  // Read the pipes before awaiting exit so a full buffer can't deadlock the child.
  const stdoutP = new Response(proc.stdout).text()
  const stderrP = new Response(proc.stderr).text()
  const code = await proc.exited
  const [stdout, stderr] = await Promise.all([stdoutP, stderrP])
  // Trailing-only trim on stdout: `git status --short` uses a significant
  // leading column (e.g. ` M file` for an unstaged change), and a blanket
  // .trim() would strip the first line's leading space and misreport it.
  return {code, stdout: stdout.replace(/\s+$/, ''), stderr: stderr.trim()}
}

export async function listWorktrees(): Promise<Worktree[]> {
  const {code, stdout} = await run(['git', 'worktree', 'list', '--porcelain'])
  if (code !== 0) return []

  const current = await currentWorktree()
  const worktrees: Worktree[] = []
  let cur: {
    path?: string
    head?: string
    branch?: string | null
    bare?: boolean
  } = {}

  const flush = () => {
    if (!cur.path) return
    worktrees.push({
      path: cur.path,
      branch: cur.branch ?? null,
      head: cur.head ?? '',
      isMain: worktrees.length === 0,
      isBare: cur.bare ?? false,
      isCurrent: cur.path === current,
    })
    cur = {}
  }

  for (const line of stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      flush()
      cur.path = line.slice('worktree '.length)
    } else if (line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length)
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice('branch refs/heads/'.length)
    } else if (line === 'detached') {
      cur.branch = null
    } else if (line === 'bare') {
      cur.bare = true
    }
  }
  flush()
  return worktrees
}

// The main worktree is always the first entry of `git worktree list`.
export async function mainWorktree(): Promise<Worktree | null> {
  const worktrees = await listWorktrees()
  return worktrees[0] ?? null
}

export async function mainRoot(): Promise<string | null> {
  return (await mainWorktree())?.path ?? null
}

// Display / lookup name: the main worktree is "root"; others use their path
// relative to whichever worktrees dir holds them (so `feat/x` and `fix/x` stay
// distinct), or their dir name when they live outside both.
export function worktreeName(w: Worktree): string {
  if (w.isMain) return 'root'
  for (const dir of WORKTREE_DIRS) {
    const marker = `/${dir}/`
    const at = w.path.lastIndexOf(marker)
    if (at !== -1) return w.path.slice(at + marker.length)
  }
  return basename(w.path)
}

// Absolute path of the worktree the cwd is in (its top level), or null.
export async function currentWorktree(): Promise<string | null> {
  const {code, stdout} = await run(['git', 'rev-parse', '--show-toplevel'])
  return code === 0 ? stdout : null
}

// Keep the cwd's path relative to its current worktree when entering another
// one, provided that directory also exists there.
export function pathInWorktree(
  destination: string,
  current: string | null,
): string {
  if (current === null) return destination
  const subdir = relative(current, process.cwd())
  // A worktrees dir (and anything under it) holds other worktrees, not part of
  // this one — e.g. where the shell wrapper lands after the cwd's worktree was
  // deleted — so there's nothing to carry over.
  const inWorktreesDir = WORKTREE_DIRS.some(
    (dir) => subdir === dir || subdir.startsWith(`${dir}${sep}`),
  )
  if (
    !subdir ||
    inWorktreesDir ||
    subdir === '..' ||
    subdir.startsWith(`..${sep}`) ||
    isAbsolute(subdir)
  ) {
    return destination
  }
  const candidate = join(destination, subdir)
  return existsSync(candidate) && statSync(candidate).isDirectory()
    ? candidate
    : destination
}

// Short branch name of the current worktree, or null when HEAD is detached.
export async function currentBranch(): Promise<string | null> {
  const {code, stdout} = await run([
    'git',
    'symbolic-ref',
    '--quiet',
    '--short',
    'HEAD',
  ])
  return code === 0 && stdout ? stdout : null
}

export async function branchExists(branch: string): Promise<boolean> {
  const {code} = await run([
    'git',
    'show-ref',
    '--verify',
    '--quiet',
    `refs/heads/${branch}`,
  ])
  return code === 0
}

// Remotes that have a branch named `branch` (e.g. ['origin', 'upstream']).
export async function remotesWithBranch(branch: string): Promise<string[]> {
  const {code, stdout} = await run(['git', 'remote'])
  if (code !== 0 || !stdout) return []
  const found: string[] = []
  for (const remote of stdout.split('\n').filter(Boolean)) {
    const ref = await run([
      'git',
      'show-ref',
      '--verify',
      '--quiet',
      `refs/remotes/${remote}/${branch}`,
    ])
    if (ref.code === 0) found.push(remote)
  }
  return found
}

// The repo's trunk branch: 'main' if it exists, else 'master', else null.
export async function trunkBranch(): Promise<string | null> {
  for (const name of ['main', 'master']) {
    if (await branchExists(name)) return name
  }
  return null
}

// The worktree currently checking out `branch`, if any.
export async function worktreeForBranch(
  branch: string,
): Promise<Worktree | null> {
  const worktrees = await listWorktrees()
  return worktrees.find((w) => w.branch === branch) ?? null
}

// Uncommitted changes in a worktree as `git status --short` lines (empty = clean).
// A worktree whose directory was deleted out from under git has nothing left to
// lose, so it reads as clean — and git can't be spawned in a missing cwd.
export async function worktreeStatus(worktreePath: string): Promise<string> {
  if (!existsSync(worktreePath)) return ''
  const {stdout} = await run(['git', 'status', '--short'], worktreePath)
  return stdout
}

export async function isDirty(worktreePath: string): Promise<boolean> {
  return (await worktreeStatus(worktreePath)).length > 0
}

// Commits the worktree's branch is ahead/behind its configured upstream, or
// null when there is no upstream (or HEAD is detached).
export async function aheadBehind(
  worktreePath: string,
): Promise<{ahead: number; behind: number} | null> {
  const {code, stdout} = await run(
    ['git', 'rev-list', '--left-right', '--count', '@{upstream}...HEAD'],
    worktreePath,
  )
  if (code !== 0 || !stdout) return null
  const [behind, ahead] = stdout.split(/\s+/).map(Number)
  if (Number.isNaN(ahead) || Number.isNaN(behind)) return null
  return {ahead, behind}
}

// The short upstream ref the branch tracks (e.g. 'origin/main'), or null.
export async function upstreamRef(
  worktreePath: string,
): Promise<string | null> {
  const {code, stdout} = await run(
    ['git', 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
    worktreePath,
  )
  return code === 0 && stdout ? stdout : null
}

// The worktree's HEAD commit as a short hash + subject line, or null.
export async function headCommit(
  worktreePath: string,
): Promise<{hash: string; subject: string} | null> {
  const {code, stdout} = await run(
    ['git', 'log', '-1', '--format=%h%x00%s'],
    worktreePath,
  )
  if (code !== 0 || !stdout) return null
  const [hash, subject = ''] = stdout.split('\0')
  return {hash, subject}
}

// Detach a worktree's HEAD at its current commit, freeing its branch.
export function detach(worktreePath: string): Promise<RunResult> {
  return run(['git', 'checkout', '--detach'], worktreePath)
}

// Check out a branch in a worktree.
export function checkout(
  worktreePath: string,
  ref: string,
): Promise<RunResult> {
  return run(['git', 'checkout', ref], worktreePath)
}

// Fast-forward a worktree from its branch's configured upstream.
export function pull(worktreePath: string): Promise<RunResult> {
  return run(['git', 'pull', '--ff-only'], worktreePath)
}

export type AddOptions = {
  path: string
  branch: string
  create: boolean // -b a new branch vs check out an existing one
  startPoint?: string
  track?: boolean // set the new branch's upstream to startPoint
  force?: boolean
}

export function addWorktree(opts: AddOptions): Promise<RunResult> {
  const args = ['git', 'worktree', 'add']
  if (opts.force) args.push('--force')
  if (opts.create) {
    if (opts.track) args.push('--track')
    args.push('-b', opts.branch, opts.path)
    if (opts.startPoint) args.push(opts.startPoint)
  } else {
    args.push(opts.path, opts.branch)
  }
  return run(args)
}

export async function pruneWorktrees(): Promise<void> {
  await run(['git', 'worktree', 'prune'])
}

// Move a worktree's directory, updating git's registration to match.
export function moveWorktree(from: string, to: string): Promise<RunResult> {
  return run(['git', 'worktree', 'move', from, to])
}

// Rename a local branch (git branch -m), carrying its config/upstream along.
export function renameBranch(from: string, to: string): Promise<RunResult> {
  return run(['git', 'branch', '-m', from, to])
}

// Clear a `git worktree lock`. Claude Code locks every worktree it opens and
// leaves the lock behind after the session exits. Failure is expected and
// ignored — the common case is that there was no lock to clear.
export async function unlockWorktree(worktreePath: string): Promise<void> {
  await run(['git', 'worktree', 'unlock', worktreePath])
}

// Instantly retire a worktree: move it into the state dir's trash via a same-fs
// rename (so the caller returns without waiting on the delete), deregister it,
// then let a detached rm -rf finish the slow filesystem delete. If the directory
// is already gone, only the registration needs clearing. False = rename failed.
export async function trashWorktree(
  root: string,
  worktreePath: string,
): Promise<boolean> {
  if (!existsSync(worktreePath)) {
    await unlockWorktree(worktreePath)
    await pruneWorktrees()
    return true
  }
  const trashDir = join(await stateDir(root), 'trash')
  await mkdir(trashDir, {recursive: true})
  const trashed = join(trashDir, `${basename(worktreePath)}-${Date.now()}`)
  // `git worktree prune` silently skips locked worktrees, which would leave a
  // registration pointing at the path we just moved away — still holding its
  // branch. Clear any lock before the rename.
  await unlockWorktree(worktreePath)
  try {
    await rename(worktreePath, trashed)
  } catch {
    return false
  }
  await pruneWorktrees()
  spawnDetachedRm(trashed)
  return true
}

// True if `branch`'s cumulative changes already exist on `ref` — i.e. the
// branch was squash-merged. Squash merges leave no reachable tip, so ancestry
// checks miss them; instead, synthesize a single commit holding the branch's
// whole diff since the merge-base (the commit-tree trick) and ask `git cherry`
// whether a patch-equivalent commit is already upstream.
export async function isSquashMergedInto(
  branch: string,
  ref: string,
): Promise<boolean> {
  const base = await run(['git', 'merge-base', ref, branch])
  if (base.code !== 0) return false
  const tree = await run(['git', 'rev-parse', `${branch}^{tree}`])
  if (tree.code !== 0) return false
  const squashed = await run([
    'git',
    'commit-tree',
    tree.stdout,
    '-p',
    base.stdout,
    '-m',
    'wt squash-merge check',
  ])
  if (squashed.code !== 0) return false
  const cherry = await run(['git', 'cherry', ref, squashed.stdout])
  return cherry.code === 0 && cherry.stdout.startsWith('-')
}

// True if merging `branch` into `ref` would change nothing — every change on
// the branch is already in `ref`, even when the squash that landed it isn't
// patch-identical (trunk touched the same hunks first, conflicts were resolved
// on GitHub, …). Needs git ≥ 2.38; a conflict or an older git reads as false.
export async function mergeIsNoOp(
  branch: string,
  ref: string,
): Promise<boolean> {
  const merged = await run(['git', 'merge-tree', '--write-tree', ref, branch])
  if (merged.code !== 0) return false
  const tree = await run(['git', 'rev-parse', `${ref}^{tree}`])
  if (tree.code !== 0) return false
  return merged.stdout.split('\n')[0] === tree.stdout
}

// The refs that count as "the trunk": the local branch plus its remote
// counterpart — the configured upstream, or else any remote's branch of the
// same name — so a stale local main still sees what was last fetched.
export async function trunkRefs(trunk: string): Promise<string[]> {
  const upstream = await run([
    'git',
    'rev-parse',
    '--abbrev-ref',
    `${trunk}@{upstream}`,
  ])
  if (upstream.code === 0 && upstream.stdout) return [trunk, upstream.stdout]
  const remotes = await remotesWithBranch(trunk)
  return [trunk, ...remotes.map((r) => `${r}/${trunk}`)]
}

// When each worktree last gained a commit of its own: the commit time (ms) of
// its HEAD, keyed by worktree path, for worktrees whose HEAD isn't on the
// trunk yet. A worktree sitting on a trunk commit has no entry, so pulling
// main never looks like work on a branch. Empty when there's no trunk.
export async function branchCommitTimes(
  worktrees: Worktree[],
): Promise<Map<string, number>> {
  const times = new Map<string, number>()
  const heads = [...new Set(worktrees.map((w) => w.head).filter(Boolean))]
  const trunk = await trunkBranch()
  if (!trunk || heads.length === 0) return times

  // One walk over everything the worktrees have that the trunk doesn't; a
  // HEAD that shows up in it is ahead of the trunk.
  const log = await run([
    'git',
    'log',
    '--format=%H %ct',
    ...heads,
    '--not',
    ...(await trunkRefs(trunk)),
  ])
  if (log.code !== 0) return times

  const byHash = new Map<string, number>()
  for (const line of log.stdout.split('\n').filter(Boolean)) {
    const [hash, seconds] = line.split(' ')
    byHash.set(hash, Number(seconds) * 1000)
  }
  for (const w of worktrees) {
    const time = byHash.get(w.head)
    if (time) times.set(w.path, time)
  }
  return times
}

// The trunk ref (local or remote-tracking) that `branch` is provably merged
// into — by ancestry, a patch-identical squash, or a merge that would be a
// no-op — or null. Checks run cheapest first and stop at the first hit.
export async function mergedInto(
  branch: string,
  trunk: string,
): Promise<string | null> {
  const refs = await trunkRefs(trunk)
  // A branch sitting exactly on a trunk ref has no work of its own, so it is
  // "equivalent" to the trunk rather than merged into it — never prune it.
  const tip = await run(['git', 'rev-parse', `${branch}^{commit}`])
  for (const ref of refs) {
    const head = await run(['git', 'rev-parse', `${ref}^{commit}`])
    if (head.code === 0 && tip.code === 0 && head.stdout === tip.stdout)
      return null
  }
  for (const ref of refs) {
    const ancestor = await run([
      'git',
      'merge-base',
      '--is-ancestor',
      branch,
      ref,
    ])
    if (ancestor.code === 0) return ref
  }
  for (const ref of refs) {
    if (await isSquashMergedInto(branch, ref)) return ref
    if (await mergeIsNoOp(branch, ref)) return ref
  }
  return null
}

export type LikelyMerge = {
  hash: string
  subject: string
  ref: string // the trunk ref the commit is on
  similarity: number // 0–1 share of changed lines in common with the branch
  similar: boolean // similarity clears the threshold on a big enough diff
  ticket: string | null // the branch's ticket key, when the subject has it
}

// Flags pin the diff format so user config (color, noprefix, external diff
// tools) can't change what changedLines parses.
const DIFF_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--src-prefix=a/',
  '--dst-prefix=b/',
]

// A trunk commit that very probably landed `branch` (e.g. a squash merge that
// was edited along the way), or null. Not proof, so callers should confirm.
// Candidates are trunk commits made since the branch forked, no older than its
// tip, touching ≥ 90% of its files; one qualifies when its diff is ≥ 90% the
// same as the branch's, or its subject names the branch's ticket key.
export async function likelyMergedCommit(
  branch: string,
  trunk: string,
): Promise<LikelyMerge | null> {
  const key = ticketKey(branch)
  const tipTime = await run(['git', 'log', '-1', '--format=%ct', branch])
  if (tipTime.code !== 0) return null

  for (const ref of await trunkRefs(trunk)) {
    const base = await run(['git', 'merge-base', ref, branch])
    if (base.code !== 0) continue
    const names = await run([
      'git',
      'diff',
      '--name-only',
      '--no-ext-diff',
      base.stdout,
      branch,
    ])
    const branchFiles = names.stdout.split('\n').filter(Boolean)
    if (names.code !== 0 || branchFiles.length === 0) continue

    const log = await run([
      'git',
      'log',
      '--no-merges',
      '--name-only',
      '--format=%x01%H%x00%ct%x00%s',
      `${base.stdout}..${ref}`,
    ])
    if (log.code !== 0) continue
    const candidates = log.stdout
      .split('\x01')
      .filter(Boolean)
      .map((entry) => {
        const [header, ...files] = entry.split('\n')
        const [hash, time, subject = ''] = header.split('\0')
        return {hash, time: Number(time), subject, files: new Set(files)}
      })
      .filter((c) => {
        if (c.time < Number(tipTime.stdout)) return false
        const covered = branchFiles.filter((f) => c.files.has(f)).length
        return covered / branchFiles.length >= 0.9
      })
    if (candidates.length === 0) continue

    const branchDiff = await run([
      'git',
      'diff',
      ...DIFF_FLAGS,
      base.stdout,
      branch,
    ])
    const branchLines = changedLines(branchDiff.stdout)
    let best: LikelyMerge | null = null
    for (const c of candidates) {
      const show = await run([
        'git',
        'show',
        '--format=',
        ...DIFF_FLAGS,
        c.hash,
      ])
      const similarity = diffSimilarity(branchLines, changedLines(show.stdout))
      const similar =
        lineCount(branchLines) >= MIN_CHANGED_LINES &&
        similarity >= SIMILARITY_THRESHOLD
      const ticket = key && subjectHasTicket(c.subject, key) ? key : null
      if (!similar && !ticket) continue
      if (best && best.similarity >= similarity) continue
      best = {
        hash: c.hash,
        subject: c.subject,
        ref,
        similarity,
        similar,
        ticket,
      }
    }
    if (best) return best
  }
  return null
}

// True if deleting `branch` would lose no work: its tip commit is contained in
// the history of some *other* ref — another local branch or any
// remote-tracking ref (covers both "merged into main" and "pushed") — or its
// changes already landed in the trunk (see mergedInto).
export async function branchIsSafeToDelete(branch: string): Promise<boolean> {
  const {code, stdout} = await run([
    'git',
    'for-each-ref',
    '--format=%(refname)',
    '--contains',
    branch,
    'refs/heads',
    'refs/remotes',
  ])
  if (code !== 0) return false
  const contained = stdout
    .split('\n')
    .filter(Boolean)
    .some((ref) => ref !== `refs/heads/${branch}`)
  if (contained) return true

  const trunk = await trunkBranch()
  if (!trunk || trunk === branch) return false
  return (await mergedInto(branch, trunk)) !== null
}

// Delete a branch, also reporting the commit it pointed at (`hash`) so the
// user can recover it before it's garbage-collected.
export async function deleteBranch(
  branch: string,
): Promise<RunResult & {hash: string | null}> {
  const rev = await run(['git', 'rev-parse', '--short', branch])
  const res = await run(['git', 'branch', '-D', branch])
  return {...res, hash: rev.code === 0 ? rev.stdout : null}
}

// Fire-and-forget `rm -rf` that outlives this process, so removal returns
// immediately instead of blocking on the filesystem delete.
export function spawnDetachedRm(path: string): void {
  const proc = Bun.spawn(['rm', '-rf', path], {
    stdout: 'ignore',
    stderr: 'ignore',
    stdin: 'ignore',
  })
  proc.unref()
}

// Names of the linked (non-main) worktrees, for shell completion.
export async function worktreeNames(): Promise<string[]> {
  const worktrees = await listWorktrees()
  return worktrees.filter((w) => !w.isMain).map(worktreeName)
}

// Everything `wt cd` accepts: worktree names (incl. "root") + their branches.
// A bare root is omitted — `wt root` still works, but it isn't suggested.
export async function cdTargets(): Promise<string[]> {
  const worktrees = await listWorktrees()
  const targets = new Set<string>()
  for (const w of worktrees) {
    if (w.isBare) continue
    targets.add(worktreeName(w))
    if (w.branch) targets.add(w.branch)
  }
  return [...targets]
}

// Local + remote branch names, for `wt add` completion.
export async function branchNames(): Promise<string[]> {
  const {code, stdout} = await run([
    'git',
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/heads',
    'refs/remotes',
  ])
  if (code !== 0) return []
  return stdout.split('\n').filter((n) => n && !n.endsWith('/HEAD'))
}

// Absolute path of the shared .git directory — the main repo's, even when
// run from inside a linked worktree — or null outside a repo.
export async function commonGitDir(cwd?: string): Promise<string | null> {
  const {code, stdout} = await run(
    ['git', 'rev-parse', '--git-common-dir'],
    cwd,
  )
  return code === 0 ? resolve(cwd ?? '.', stdout) : null
}

// Where wt keeps its per-repo state (trash, frecency, previous). It lives in
// the shared .git dir rather than alongside the worktrees so it doesn't depend
// on which layout the repo uses, and so it never shows up in `git status`.
export async function stateDir(root: string): Promise<string> {
  return join((await commonGitDir(root)) ?? join(root, '.git'), 'wt')
}

export async function globalExcludesFile(): Promise<string | null> {
  const {code, stdout} = await run([
    'git',
    'config',
    '--global',
    'core.excludesfile',
  ])
  return code === 0 && stdout ? stdout : null
}

export async function setGlobalExcludesFile(path: string): Promise<void> {
  await run(['git', 'config', '--global', 'core.excludesfile', path])
}
