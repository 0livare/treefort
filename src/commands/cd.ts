import {existsSync} from 'node:fs'
import {rank, recordAccess} from '../frecency'
import {
  isStray,
  listWorktrees,
  pathInWorktree,
  type Worktree,
  worktreeName,
} from '../git'
import {printError, printInfo} from '../helpers'
import {matchesQuery} from '../match'
import {getPrevious, setPrevious} from '../prev'
import {confirm, isInteractive} from '../select'
import {
  demoteRoot,
  pickerState,
  pickWorktree,
  restorePickerState,
  type WorktreePickerSnapshot,
  type WorktreePickerState,
} from '../worktree-picker'
import {add} from './add'
import {
  prepareRemovePicker,
  type RemovePickerPreparation,
  remove,
} from './remove'

// The one worktree-navigation path. With a target, resolve it (`-` = previous,
// `root`/`@` = main, else exact-then-fuzzy name/branch match); with no target,
// open the interactive picker. Bare `wt` and `wt <name>` both funnel through
// here — cd is wt's default command. Prints the chosen path to stdout for the
// shell wrapper to cd into. `all` has the picker include stray worktrees;
// `picker` and `preparation` carry state over from another picker.
export async function cd(
  target?: string,
  opts: {
    all?: boolean
    picker?: WorktreePickerSnapshot
    preparation?: RemovePickerPreparation
  } = {},
) {
  const worktrees = opts.picker?.worktrees ?? (await listWorktrees())
  if (worktrees.length === 0) {
    if (target === undefined) process.exit(0) // not a git repo; nothing to pick
    printError('not a git repository')
    process.exit(1)
  }

  const root = worktrees[0].path
  const current = worktrees.find((w) => w.isCurrent)?.path

  let created = false
  const dest =
    target === undefined
      ? await pick(worktrees, root, {
          all: opts.all,
          state: opts.picker?.state,
          preparation: opts.preparation,
        })
      : await resolveWorktree({
          target,
          worktrees,
          root,
          // No match: offer to create a worktree with that name.
          onNoMatch: async () => {
            const path = await offerToCreate(target)
            created = path !== null
            return path
          },
        })
  if (dest === null) return // picker cancelled, or create declined

  if (!existsSync(dest)) {
    const gone = worktrees.find((w) => w.path === dest)
    const name = gone ? worktreeName(gone) : dest
    printError(
      `the directory for ${name} is gone — clean it up with: wt rm ${name}`,
    )
    process.exit(1)
  }

  // Remember where we were so `wt cd -` can toggle back, and bump frecency —
  // unless add() just did both while creating the worktree.
  if (!created) {
    if (current && current !== dest) await setPrevious(root, current)
    await recordAccess(root, dest)
  }
  process.stdout.write(`${pathInWorktree(dest, current ?? null)}\n`)
}

// Interactive picker over every worktree but the current one, which is named
// above the list instead. Ordered by frecency, except that the root worktree
// is kept out of the top 3. A bare root isn't offered (nothing to work in
// there), and strays only are with `all` — or when there's nothing else to
// show. Returns the chosen path, or null if cancelled.
async function pick(
  worktrees: Worktree[],
  root: string,
  opts: {
    all?: boolean
    state?: WorktreePickerState
    preparation?: RemovePickerPreparation
  },
): Promise<string | null> {
  const current = worktrees.find((w) => w.isCurrent)
  const pickable = worktrees.filter((w) => !w.isBare && !w.isCurrent)
  // Nothing else to switch to, so skip the empty picker and tell the user how
  // to make more.
  if (pickable.length === 0) {
    printInfo('no other worktrees — run `wt add <name>` to create one')
    return null
  }
  const regular = pickable.filter((w) => !isStray(root, w))
  const canToggle = regular.length > 0 && regular.length < pickable.length
  const all = opts.all || regular.length === 0
  const ordered = async (showAll: boolean) =>
    demoteRoot(await rank(root, showAll ? pickable : regular))

  const ranked = opts.state
    ? restorePickerState(all ? pickable : regular, opts.state)
    : {worktrees: await ordered(all), initialIndex: 0}
  const removePreparation =
    opts.preparation ??
    Promise.resolve().then(() => prepareRemovePicker(worktrees))
  const chosen = await pickWorktree(ranked.worktrees, {
    title: 'Switch to worktree',
    current,
    initialIndex: ranked.initialIndex,
    shortcuts: [
      ...(canToggle
        ? [
            {
              keys: ['a'],
              hint: 'a',
              label: all ? 'show fewer' : 'show all',
              // Same picker with the other set, keeping the row under the
              // cursor selected if it's still there.
              run: async (selectedIndex: number) => {
                const selectedPath = ranked.worktrees[selectedIndex].path
                const order = (await ordered(!all)).map((w) => w.path)
                await cd(undefined, {
                  all: !all,
                  picker: {worktrees, state: {order, selectedPath}},
                  preparation: removePreparation,
                })
              },
            },
          ]
        : []),
      {
        keys: ['d', '\x1b[C'],
        hint: 'd/→',
        label: 'remove',
        run: () =>
          remove(undefined, {
            // The current worktree can still be removed, so it leads there and
            // starts out selected, wherever the cursor was in this list.
            picker: pickerState(
              current ? [current, ...ranked.worktrees] : ranked.worktrees,
              0,
            ),
            preparation: removePreparation,
            back: (picker, preparation) =>
              cd(undefined, {all, picker, preparation}),
          }),
      },
    ],
  })
  return chosen?.path ?? null
}

type ResolveOpts = {
  target: string
  worktrees: Worktree[]
  root: string
  // Called when nothing matches; its result becomes the resolved path. cd uses
  // it to offer creating one. Omit it to error and exit instead (what exec wants).
  onNoMatch?: () => Promise<string | null>
}

// Resolve a target string to a worktree path. Shared with `wt exec` so both
// resolve targets identically.
export function resolveWorktree(
  opts: Omit<ResolveOpts, 'onNoMatch'>,
): Promise<string>
export function resolveWorktree(
  opts: ResolveOpts & {onNoMatch: () => Promise<string | null>},
): Promise<string | null>
export async function resolveWorktree({
  target,
  worktrees,
  root,
  onNoMatch,
}: ResolveOpts): Promise<string | null> {
  if (target === '-') {
    const prev = await getPrevious(root)
    if (!prev || !existsSync(prev)) {
      printError('no previous worktree')
      process.exit(1)
    }
    return prev
  }
  if (target === 'root' || target === '@') return root

  // Exact name/branch match wins; otherwise fall back to fuzzy matching and,
  // when several match, pick the highest-frecency one.
  const exact = worktrees.find(
    (w) => worktreeName(w) === target || w.branch === target,
  )
  if (exact) return exact.path

  const matches = worktrees.filter(
    (w) =>
      !w.isBare &&
      (matchesQuery(target, worktreeName(w)) ||
        (w.branch != null && matchesQuery(target, w.branch))),
  )
  if (matches.length === 0) {
    if (onNoMatch) return onNoMatch()
    printError(`no worktree matching "${target}"`)
    process.exit(1)
  }
  return matches.length === 1
    ? matches[0].path
    : (await rank(root, matches))[0].path
}

// No worktree matched the target: ask whether to create one for it. On yes,
// hand off to add() and return the new worktree's path; on no, return null so
// the caller stays put. Shared with `wt claude`.
export async function offerToCreate(target: string): Promise<string | null> {
  // Without a terminal there's nobody to ask — fail like a plain no-match.
  if (!isInteractive()) {
    printError(`no worktree matching "${target}"`)
    process.exit(1)
  }
  if (await confirm(`no worktree matching "${target}" — create it?`)) {
    return add(target, undefined, {})
  }
  return null
}
