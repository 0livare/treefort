import {deleteBranchAndReport, promptBranchDelete} from '../branch-delete'
import chalk from '../chalk'
import {
  branchIsSafeToDelete,
  type LikelyMerge,
  likelyMergedCommit,
  listWorktrees,
  mergedInto,
  trashWorktree,
  trunkBranch,
  type Worktree,
  worktreeName,
  worktreeStatus,
} from '../git'
import {
  printError,
  printInfo,
  printSuccess,
  printWarning,
  spinner,
} from '../helpers'
import {confirmBulk, isInteractive, select} from '../select'

// Remove every linked worktree whose branch is already merged into the trunk
// (main/master, local or remote-tracking) — true merges, squash merges, and
// merges that would change nothing — asking before deleting each merged
// branch. Branches sitting exactly on a trunk ref are never pruned. Branches
// that only *look* merged (a trunk commit with a ≥ 90% similar diff, or one
// naming the branch's ticket) are included but never removed without a
// terminal. With a terminal, all candidates are listed and the user answers
// yes / no / choose-individually, then the same for deleting their branches;
// without one, merged worktrees are removed and safe branches auto-deleted.
// Dirty worktrees are skipped unless --force.
export async function prune(opts: {force?: boolean}) {
  const worktrees = await listWorktrees()
  if (worktrees.length === 0) {
    printError('not a git repository')
    process.exit(1)
  }
  const root = worktrees[0].path

  const trunk = await trunkBranch()
  if (!trunk) {
    printError('no main or master branch to check merges against')
    process.exit(1)
  }

  const merged: {w: Worktree; into: string}[] = []
  const likely: {w: Worktree; match: LikelyMerge}[] = []
  const toCheck = worktrees.filter(
    (w): w is Worktree & {branch: string} =>
      !w.isMain && w.branch != null && w.branch !== trunk,
  )
  const progress = spinner(`checking worktrees against ${trunk}`)
  for (const [i, w] of toCheck.entries()) {
    progress.update(
      `checking ${worktreeName(w)} against ${trunk} (${i + 1}/${toCheck.length})`,
    )
    const into = await mergedInto(w.branch, trunk)
    if (into) {
      merged.push({w, into})
      continue
    }
    const match = await likelyMergedCommit(w.branch, trunk)
    if (match) likely.push({w, match})
  }
  progress.stop()
  if (merged.length === 0 && likely.length === 0) {
    printInfo(`no worktrees with branches merged into ${trunk}`)
    return
  }

  // Step out of any worktree we're about to delete before touching it.
  process.chdir(root)

  let removed = 0
  let currentRemoved = false
  const interactive = isInteractive()

  type Candidate = {
    w: Worktree
    safe: boolean
    reason: string
    name?: string
    likely?: LikelyMerge
  }
  const candidates: Candidate[] = [
    ...merged.map(({w, into}) => ({
      w,
      safe: true,
      reason: `merged into ${into}`,
    })),
    ...likely.map(({w, match}) => ({
      w,
      safe: false,
      reason: `looks merged: ${describeMatch(match)}`,
      name: `${worktreeName(w)} looks merged: ${describeMatch(match)}`,
      likely: match,
    })),
  ]

  // Dirty guard is checked before trashing, while the dir still exists.
  const eligible: Candidate[] = []
  for (const c of candidates) {
    if (c.likely && !interactive) {
      printInfo(
        `kept ${c.name ?? worktreeName(c.w)} — run in a terminal to confirm removal`,
      )
    } else if (!opts.force && (await worktreeStatus(c.w.path))) {
      printWarning(
        `skipped ${worktreeName(c.w)} — uncommitted changes (use --force)`,
      )
    } else eligible.push(c)
  }

  const remove = async (w: Worktree) => {
    if (!(await trashWorktree(root, w.path))) {
      printError(`could not remove ${worktreeName(w)}`)
      return false
    }
    printSuccess(`removed ${worktreeName(w)} (deleting in background)`)
    removed++
    if (w.isCurrent) currentRemoved = true
    return true
  }

  const deleted: Candidate[] = []
  if (!interactive) {
    for (const c of eligible) {
      if (!(await remove(c.w))) continue
      if (c.w.branch)
        await promptBranchDelete(c.w.branch, {
          safe: true,
          safeReason: c.reason,
        })
    }
  } else if (eligible.length > 0) {
    printInfo(
      `${eligible.length} worktree${eligible.length === 1 ? '' : 's'} to prune:`,
    )
    for (const c of eligible) printInfo(`  ${worktreeName(c.w)} — ${c.reason}`)
    const choice = await confirmBulk('remove all?')
    let chosen: Candidate[] = choice === 'yes' ? eligible : []
    if (choice === 'each')
      chosen =
        (await select({
          items: eligible,
          label: (c) => `${worktreeName(c.w)} — ${c.reason}`,
          header: [chalk.bold('  Worktrees to remove')],
          multiple: true,
          preselected: true,
        })) ?? []
    for (const c of chosen) if (await remove(c.w)) deleted.push(c)

    const withBranch = deleted.filter((c) => c.w.branch)
    if (withBranch.length > 0) {
      printInfo(
        `branches of removed worktree${withBranch.length === 1 ? '' : 's'}:`,
      )
      for (const c of withBranch)
        printInfo(`  ${c.w.branch}${c.safe ? '' : ' — not proven merged'}`)
      const bChoice = await confirmBulk('delete all branches?')
      let toDelete: Candidate[] = bChoice === 'yes' ? withBranch : []
      if (bChoice === 'each')
        toDelete =
          (await select({
            items: withBranch,
            label: (c) =>
              `${c.w.branch}${c.safe ? '' : ' — not proven merged'}`,
            header: [chalk.bold('  Branches to delete')],
            multiple: true,
            preselected: true,
          })) ?? []
      for (const c of toDelete) {
        const branch = c.w.branch as string
        if (c.safe || (await branchIsSafeToDelete(branch))) {
          await deleteBranchAndReport(branch)
        } else {
          printWarning(
            `kept branch ${branch} — its commits aren't in any other branch`,
          )
        }
      }
    }
  }

  printInfo(`pruned ${removed} worktree${removed === 1 ? '' : 's'}`)

  // If we deleted the worktree we were standing in, cd the wrapper back to root.
  if (currentRemoved) process.stdout.write(`${root}\n`)
}

// e.g. `a1b2c3d "ABC-123: add thing (#45)" on main (94% same diff, mentions
// ABC-123)`.
function describeMatch(m: LikelyMerge): string {
  const evidence: string[] = []
  if (m.similar) evidence.push(`${Math.floor(m.similarity * 100)}% same diff`)
  if (m.ticket) evidence.push(`mentions ${m.ticket}`)
  return `${m.hash.slice(0, 7)} "${m.subject}" on ${m.ref} (${evidence.join(', ')})`
}
