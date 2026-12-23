import {existsSync} from 'node:fs'
import chalk from './chalk'
import {type Worktree, worktreeName} from './git'
import {type SelectShortcut, select} from './select'

const branchLabel = (w: Worktree) =>
  w.branch ?? (w.isBare ? '(bare)' : `detached @ ${w.head.slice(0, 7)}`)

export function currentWorktreeFirst(worktrees: Worktree[]): Worktree[] {
  const currentIndex = worktrees.findIndex((w) => w.isCurrent)
  if (currentIndex <= 0) return worktrees
  return [
    worktrees[currentIndex],
    ...worktrees.slice(0, currentIndex),
    ...worktrees.slice(currentIndex + 1),
  ]
}

// Keep the root worktree out of the top `depth` slots: when it ranks higher,
// move it down to index `depth` (or last, in a list of exactly `depth`); when it
// already ranks lower, leave it there. Shorter lists are left alone.
export function demoteRoot(worktrees: Worktree[], depth = 3): Worktree[] {
  const rootIndex = worktrees.findIndex((w) => w.isMain)
  if (rootIndex < 0 || rootIndex >= depth || worktrees.length < depth) {
    return worktrees
  }
  const rest = worktrees.filter((_, index) => index !== rootIndex)
  return [...rest.slice(0, depth), worktrees[rootIndex], ...rest.slice(depth)]
}

export type WorktreePickerState = {
  order: string[]
  selectedPath: string
}

export type WorktreePickerSnapshot = {
  worktrees: Worktree[]
  state: WorktreePickerState
}

export function restorePickerState(
  worktrees: Worktree[],
  state: WorktreePickerState,
): {worktrees: Worktree[]; initialIndex: number} {
  const positions = new Map(state.order.map((path, index) => [path, index]))
  const ordered = worktrees
    .map((worktree, index) => ({worktree, index}))
    .sort((a, b) => {
      const aPosition = positions.get(a.worktree.path)
      const bPosition = positions.get(b.worktree.path)
      if (aPosition == null && bPosition == null) return a.index - b.index
      if (aPosition == null) return 1
      if (bPosition == null) return -1
      return aPosition - bPosition
    })
    .map(({worktree}) => worktree)

  const initialIndex = ordered.findIndex(
    (worktree) => worktree.path === state.selectedPath,
  )
  return {worktrees: ordered, initialIndex: Math.max(initialIndex, 0)}
}

// Snapshot an order and selection for another picker to restore.
export function pickerState(
  worktrees: Worktree[],
  selectedIndex: number,
): WorktreePickerState {
  return {
    order: worktrees.map((worktree) => worktree.path),
    selectedPath: worktrees[selectedIndex].path,
  }
}

// The line naming the worktree you're in.
export function currentWorktreeLine(w: Worktree): string {
  return chalk.gray(`  (current: ${worktreeName(w)})`)
}

// Shared interactive worktree picker: NAME/BRANCH column headers, aligned
// columns, "root" for the main worktree. Used by every worktree prompt so they
// all look the same. Pass `dirty` (a set of worktree paths) to flag worktrees
// with uncommitted changes, `managed` to flag the ones Claude Code can open, or
// `current` to name the worktree you're in under the title. Worktrees whose
// directory is gone are always flagged.
// Returns the chosen worktree, or null on cancel/empty.
type WorktreePickerOptions = {
  title: string
  current?: Worktree
  initialIndex?: number
  emptyMessage?: string
  dirty?: Set<string>
  managed?: Set<string>
  shortcuts?: SelectShortcut[]
}

export function pickWorktree(
  worktrees: Worktree[],
  opts: WorktreePickerOptions & {multiple: true},
): Promise<Worktree[] | null>
export function pickWorktree(
  worktrees: Worktree[],
  opts: WorktreePickerOptions & {multiple?: false},
): Promise<Worktree | null>
export function pickWorktree(
  worktrees: Worktree[],
  opts: WorktreePickerOptions & {multiple?: boolean},
): Promise<Worktree | Worktree[] | null> {
  const width = Math.max(
    ...worktrees.map((w) => worktreeName(w).length),
    'NAME'.length,
  )

  const missing = new Set(
    worktrees.filter((w) => !existsSync(w.path)).map((w) => w.path),
  )

  const selectOpts = {
    items: worktrees,
    initialIndex: opts.initialIndex,
    header: [
      '',
      chalk.bold(`  ${opts.title}`),
      ...(opts.current ? [currentWorktreeLine(opts.current)] : []),
      '',
      chalk.dim(
        `${opts.multiple ? '        ' : '     '}${'NAME'.padEnd(width)}   BRANCH`,
      ),
    ],
    shortcuts: opts.shortcuts,
    // Plain, column-aligned text; select() applies the row highlight/dim. The
    // dirty marker is safe to color since it's the last thing on the line.
    label: (w: Worktree) => {
      let row = `${worktreeName(w).padEnd(width)}   ${branchLabel(w)}`
      if (opts.managed?.has(w.path)) row += ` ${chalk.blue('◆ claude')}`
      if (opts.dirty?.has(w.path)) row += ` ${chalk.red('✗')}`
      if (missing.has(w.path)) row += ` ${chalk.red('(missing)')}`
      return row
    },
    emptyMessage: opts.emptyMessage ?? 'No worktrees found',
  }
  return opts.multiple
    ? select<Worktree>({...selectOpts, multiple: true})
    : select<Worktree>({...selectOpts, multiple: false})
}
