import {existsSync} from 'node:fs'
import {copyFile, mkdir, readdir, stat} from 'node:fs/promises'
import {dirname, join, relative, sep} from 'node:path'
import {printSuccess, printWarning} from './helpers'

// A worktree to copy files out of: its absolute path and its display name.
export type CopySource = {path: string; name: string}

// Copy one file from an existing worktree into a new one, unless something is
// already there. Best-effort: a failure warns rather than throws. `rel` is
// relative to both worktrees.
export async function copyIntoWorktree(
  from: CopySource,
  to: string,
  rel: string,
): Promise<void> {
  const dest = join(to, rel)
  if (existsSync(dest)) return
  try {
    await mkdir(dirname(dest), {recursive: true})
    await copyFile(join(from.path, rel), dest)
    printSuccess(`copied ${rel} from the ${from.name} worktree`)
  } catch (e) {
    printWarning(`could not copy ${rel}: ${e instanceof Error ? e.message : e}`)
  }
}

// Copy every file under `from` matching one of `patterns` (globs relative to
// `from`) into `to`. A pattern naming a directory copies its whole contents.
// The walk skips .git, node_modules, and nested repos/worktrees (anything with
// its own .git), and never follows directory symlinks.
export async function copyGlobs(
  from: CopySource,
  to: string,
  patterns: string[],
): Promise<void> {
  const globs = patterns.flatMap((p) => {
    const clean = p.replace(/^\.\//, '').replace(/\/+$/, '')
    return [new Bun.Glob(clean), new Bun.Glob(`${clean}/**`)]
  })
  const matches = (rel: string) => globs.some((g) => g.match(rel))
  await walk(from.path, from.path, async (rel) => {
    if (matches(rel)) await copyIntoWorktree(from, to, rel)
  })
}

async function walk(
  dir: string,
  root: string,
  onFile: (rel: string) => Promise<void>,
): Promise<void> {
  const entries = await readdir(dir, {withFileTypes: true}).catch(() => [])
  for (const entry of entries) {
    const full = join(dir, entry.name)
    let isDir = entry.isDirectory()
    let isFile = entry.isFile()
    if (entry.isSymbolicLink()) {
      try {
        const st = await stat(full)
        isDir = st.isDirectory()
        isFile = st.isFile()
      } catch {
        continue
      }
    }

    if (isDir) {
      if (entry.isSymbolicLink()) continue
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      if (existsSync(join(full, '.git'))) continue
      await walk(full, root, onFile)
    } else if (isFile) {
      // Globs use forward slashes regardless of platform.
      await onFile(relative(root, full).split(sep).join('/'))
    }
  }
}
