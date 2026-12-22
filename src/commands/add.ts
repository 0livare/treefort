import {mkdir} from 'node:fs/promises'
import {dirname, join} from 'node:path'
import {describeConfigError, loadWtConfig, type WtConfig} from '../config'
import {copyGlobs} from '../copy-files'
import {copyEnvFiles} from '../env-files'
import {recordAccess} from '../frecency'
import {
  addWorktree,
  branchExists,
  checkout,
  currentBranch,
  currentWorktree,
  detach,
  isDirty,
  listWorktrees,
  remotesWithBranch,
  trunkBranch,
  type Worktree,
  worktreeForBranch,
  worktreeName,
  worktreesDir,
} from '../git'
import {printError, printInfo, printSuccess} from '../helpers'
import {runPostAdd} from '../hooks'
import {setPrevious} from '../prev'

// Create a worktree (and its branch, unless it already exists), copy over env
// files (or the config's `copy` globs), run the config's `postAdd` commands,
// and record it as the current/previous worktree. Returns its path.
export async function add(
  name: string | undefined,
  startPoint: string | undefined,
  opts: {force?: boolean},
): Promise<string> {
  const worktrees = await listWorktrees()
  const rootWorktree = worktrees[0]
  if (!rootWorktree) {
    printError('not a git repository')
    process.exit(1)
  }
  const root = rootWorktree.path

  // Load config up front so a broken file fails before anything is created.
  let config: WtConfig
  try {
    config = await loadWtConfig(root)
  } catch (e) {
    printError(describeConfigError(e))
    process.exit(1)
  }

  let branch = name
  let create: boolean

  if (!branch) {
    // No name: "graduate" the current branch into its own worktree.
    if (startPoint) {
      printError(
        'start-point is only valid with a name: wt add <name> <start-point>',
      )
      process.exit(1)
    }
    const cur = await currentBranch()
    if (!cur) {
      printError('no current branch — pass a name: wt add <name>')
      process.exit(1)
    }
    branch = cur
    create = false
  } else {
    create = !(await branchExists(branch))
    // An existing branch is checked out as-is; a start-point can't be honored.
    if (!create && startPoint) {
      printError(
        `branch "${branch}" already exists — a start-point only applies when creating a new branch`,
      )
      process.exit(1)
    }
  }

  // Never carve off a worktree for the trunk branch — that's the main worktree's job.
  if (branch === 'main' || branch === 'master') {
    printError(
      name
        ? `refusing to create a worktree named "${branch}"`
        : `current branch is "${branch}" — pass a name: wt add <name>`,
    )
    process.exit(1)
  }

  // Base for a new branch: '.' or 'head' opts in to the invoking worktree's
  // HEAD. Resolve it to the commit now rather than passing HEAD through to a
  // later git command, so its meaning cannot shift if a worktree is freed.
  // With no start-point, always fork off the trunk branch — never whichever
  // branch the root or invoking worktree happens to have checked out.
  let base = startPoint
  let baseWorktree: Worktree | undefined
  let track = false
  if (base === '.' || base?.toLowerCase() === 'head') {
    baseWorktree = worktrees.find((worktree) => worktree.isCurrent)
    base = baseWorktree?.head
    if (!base) {
      printError('could not determine the current worktree HEAD')
      process.exit(1)
    }
  } else if (!base && create) {
    // A branch that lives only on a remote should be picked up from there —
    // not shadowed by a fresh same-named branch forked off the root.
    const remotes = await remotesWithBranch(branch)
    if (remotes.length > 1) {
      printError(
        `branch "${branch}" exists on multiple remotes (${remotes.join(', ')}) — pick one: wt add ${branch} ${remotes[0]}/${branch}`,
      )
      process.exit(1)
    }
    if (remotes.length === 1) {
      base = `${remotes[0]}/${branch}`
      track = true
    } else {
      base = (await trunkBranch()) ?? ''
    }
    if (!base) {
      printError(
        'could not determine a start-point — pass one: wt add <name> <start-point>',
      )
      process.exit(1)
    }
  }

  // The worktree this one is based on, if any: the one that has the start-point
  // (or, for an existing branch, that branch itself) checked out.
  const baseBranch = create ? base : branch
  baseWorktree ??= worktrees.find((w) => w.branch === baseBranch)

  const dir = await worktreesDir(root)
  const path = join(root, dir, branch)

  // If the branch is already checked out in the MAIN worktree or the CURRENT
  // one, free it there first so the new worktree can take it. A branch held by
  // some OTHER worktree is left alone — git will refuse and we surface that
  // error.
  if (!create) {
    const holder = await worktreeForBranch(branch)
    if (holder?.isMain) {
      // Freeing means switching the root's branch — don't drag uncommitted
      // changes along without an explicit opt-in.
      if (!opts.force && (await isDirty(holder.path))) {
        printError(
          `the root worktree has uncommitted changes on ${branch} — commit or stash them, or use --force`,
        )
        process.exit(1)
      }
      if (!(await freeRootWorktree(holder.path))) {
        printError(`could not free ${branch} from ${holder.path}`)
        process.exit(1)
      }
    } else if (holder?.isCurrent) {
      if (!(await freeCurrentWorktree(holder, branch, opts.force))) {
        printError(`could not free ${branch} from ${holder.path}`)
        process.exit(1)
      }
    }
  }

  await mkdir(dirname(path), {recursive: true})

  const res = await addWorktree({
    path,
    branch,
    create,
    startPoint: base,
    track,
    force: opts.force,
  })
  if (res.code !== 0) {
    printError(res.stderr || 'git worktree add failed')
    process.exit(1)
  }

  printSuccess(`created ${dir}/${branch}`)
  if (create && track) printSuccess(`  tracking ${base}`)

  // Bring over files git won't (gitignored .env* by default, or the config's
  // `copy` globs). Existing files are never overwritten, so copying from the
  // base worktree first leaves the root to fill in only what's missing. A bare
  // root has no working files.
  for (const source of new Set([baseWorktree ?? rootWorktree, rootWorktree])) {
    if (source.isBare) continue
    const from = {path: source.path, name: worktreeName(source)}
    if (config.copy) await copyGlobs(from, path, config.copy)
    else await copyEnvFiles(from, path)
  }

  // A failed hook is reported but doesn't undo the worktree: it still exists,
  // and the user still lands in it to fix things up.
  if (config.postAdd?.length) {
    await runPostAdd(config.postAdd, {path, root, branch})
  }

  // Remember where we were so `wt cd -` can bring us back.
  const from = await currentWorktree()
  if (from && from !== path) await setPrevious(root, from)
  // Bump frecency for the worktree we're entering. Creation counts as two
  // visits so a fresh worktree doesn't sink below established ones so fast.
  await recordAccess(root, path, 2)

  // Returned rather than printed: `wt claude` also creates worktrees, and it
  // passes stdout through to Claude rather than to the shell wrapper.
  return path
}

// Free the root worktree from its current branch so another worktree can take
// it: prefer checking out the trunk branch (main, then master); fall back to a
// detached HEAD only if that fails (e.g. the trunk is checked out elsewhere).
async function freeRootWorktree(rootPath: string): Promise<boolean> {
  for (const trunk of ['main', 'master']) {
    if (await branchExists(trunk)) {
      const res = await checkout(rootPath, trunk)
      if (res.code === 0) {
        printInfo(`checked out ${trunk} in the root worktree`)
        return true
      }
    }
  }
  if ((await detach(rootPath)).code === 0) {
    printInfo('detached the root worktree')
    return true
  }
  return false
}

// Free the current worktree from `branch` (the user switched branches inside
// it) so a new worktree can take it: prefer switching back to the branch
// matching the worktree's own name; fall back to a detached HEAD at the
// current commit when no such branch exists or the switch fails. Uncommitted
// changes go straight to the detach path (which never touches files) rather
// than being dragged onto the name branch — unless --force opts in.
async function freeCurrentWorktree(
  holder: Worktree,
  branch: string,
  force: boolean | undefined,
): Promise<boolean> {
  const name = worktreeName(holder)
  if (
    name !== branch &&
    (await branchExists(name)) &&
    (force || !(await isDirty(holder.path)))
  ) {
    const res = await checkout(holder.path, name)
    if (res.code === 0) {
      printInfo(`checked out ${name} in the current worktree`)
      return true
    }
  }
  if ((await detach(holder.path)).code === 0) {
    printInfo('detached the current worktree')
    return true
  }
  return false
}
