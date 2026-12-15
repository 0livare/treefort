import {realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {join, resolve} from 'node:path'
import {ConfigError, loadConfig, type StandardSchemaV1} from 'lunarconfig'

// `wt` settings, found by lunarconfig under the name "treefort" in two places:
//
// - the user's home: `~/.treefortrc[.ext]`, `~/.config/treefort.<ext>`, … —
//   defaults for every repo, plus a `repos` map of per-repo overrides keyed by
//   root worktree path, so settings can stay out of the repo entirely;
// - the repo's root worktree: `.treefortrc[.ext]`, `treefort.config.<ext>`,
//   `.config/treefort.<ext>`, a "treefort" field in package.json, ….
export type WtConfig = {
  // Globs (relative to the root worktree) copied into each new worktree.
  // Replaces the default `.env*` scan when set; `[]` copies nothing.
  copy?: string[]
  // Shell commands run, in order, inside each new worktree after copying.
  postAdd?: string[]
}

type UserConfig = WtConfig & {repos?: Record<string, WtConfig>}

type Issue = {message: string; path: string[]}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

// Accept a lone string as shorthand for a one-item list.
function stringList(
  value: unknown,
  path: string[],
  issues: Issue[],
): string[] | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return [value]
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
    return value
  }
  issues.push({message: 'expected a string or list of strings', path})
  return undefined
}

function settings(
  raw: Record<string, unknown>,
  path: string[],
  issues: Issue[],
): WtConfig {
  return {
    copy: stringList(raw.copy, [...path, 'copy'], issues),
    postAdd: stringList(raw.postAdd, [...path, 'postAdd'], issues),
  }
}

// Hand-rolled Standard Schemas so lunarconfig reports issues with file paths,
// without pulling in a validation library for a handful of keys.
function schemaOf<T>(
  parse: (raw: Record<string, unknown>, issues: Issue[]) => T,
): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'treefort',
      validate(value) {
        if (!isObject(value)) {
          return {issues: [{message: 'expected an object', path: []}]}
        }
        const issues: Issue[] = []
        const config = parse(value, issues)
        return issues.length ? {issues} : {value: config}
      },
    },
  }
}

const projectSchema = schemaOf((raw, issues) => settings(raw, [], issues))

const userSchema = schemaOf<UserConfig>((raw, issues) => {
  const config: UserConfig = settings(raw, [], issues)
  if (raw.repos === undefined) return config
  if (!isObject(raw.repos)) {
    issues.push({message: 'expected a map of repo paths', path: ['repos']})
    return config
  }
  config.repos = {}
  for (const [key, value] of Object.entries(raw.repos)) {
    if (!isObject(value)) {
      issues.push({message: 'expected an object', path: ['repos', key]})
      continue
    }
    config.repos[key] = settings(value, ['repos', key], issues)
  }
  return config
})

// Resolve the settings for the repo rooted at `root`, each key taken from the
// most specific layer that sets it:
//   home defaults < the repo's own file < the home file's `repos` entry.
// The repo's own file is never walked up from — parent dirs don't count.
export async function loadWtConfig(root: string): Promise<WtConfig> {
  const [user, project] = await Promise.all([
    loadConfig('treefort', {home: 'only', schema: userSchema}),
    loadConfig('treefort', {
      cwd: root,
      walkUp: false,
      home: false,
      schema: projectSchema,
    }),
  ])
  const {repos, ...defaults} = user.config
  const override = repos && repoEntry(repos, root)
  return merge(defaults, project.config, override)
}

// The `repos` entry for `root`. Keys are absolute or `~/` paths to a repo's
// root worktree; symlinks are resolved on both sides before comparing.
function repoEntry(
  repos: Record<string, WtConfig>,
  root: string,
): WtConfig | undefined {
  const target = canonical(root)
  for (const [key, value] of Object.entries(repos)) {
    const path =
      key === '~' || key.startsWith('~/') ? join(homedir(), key.slice(1)) : key
    if (canonical(resolve(path)) === target) return value
  }
  return undefined
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function merge(...layers: (WtConfig | undefined)[]): WtConfig {
  const out: WtConfig = {}
  for (const layer of layers) {
    if (layer?.copy) out.copy = layer.copy
    if (layer?.postAdd) out.postAdd = layer.postAdd
  }
  return out
}

// A human-readable one-liner for a config load failure.
export function describeConfigError(e: unknown): string {
  if (!(e instanceof ConfigError)) {
    return `could not load treefort config: ${e instanceof Error ? e.message : e}`
  }
  const where = e.filepath ? ` (${e.filepath})` : ''
  const issues = (e.issues ?? []).map((issue) => {
    const path = (issue.path ?? [])
      .map((p) => String(typeof p === 'object' ? p.key : p))
      .join('.')
    return path ? `${path}: ${issue.message}` : issue.message
  })
  return issues.length
    ? `invalid treefort config${where}: ${issues.join('; ')}`
    : `invalid treefort config${where}: ${e.message}`
}
