import {ConfigError, loadConfig, type StandardSchemaV1} from 'lunarconfig'

// Per-repo `wt` settings, found by lunarconfig in the root worktree under the
// name "treefort": `.treefortrc[.ext]`, `treefort.config.<ext>`,
// `.config/treefort.<ext>`, a "treefort" field in package.json, …
export type WtConfig = {
  // Globs (relative to the root worktree) copied into each new worktree.
  // Replaces the default `.env*` scan when set; `[]` copies nothing.
  copy?: string[]
  // Shell commands run, in order, inside each new worktree after copying.
  postAdd?: string[]
}

type Issue = {message: string; path: string[]}

// Accept a lone string as shorthand for a one-item list.
function stringList(
  value: unknown,
  key: string,
  issues: Issue[],
): string[] | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return [value]
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
    return value
  }
  issues.push({message: 'expected a string or list of strings', path: [key]})
  return undefined
}

// Hand-rolled Standard Schema so lunarconfig reports issues with file paths,
// without pulling in a validation library for two keys.
const schema: StandardSchemaV1<unknown, WtConfig> = {
  '~standard': {
    version: 1,
    vendor: 'treefort',
    validate(value) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return {issues: [{message: 'expected an object', path: []}]}
      }
      const raw = value as Record<string, unknown>
      const issues: Issue[] = []
      const config: WtConfig = {
        copy: stringList(raw.copy, 'copy', issues),
        postAdd: stringList(raw.postAdd, 'postAdd', issues),
      }
      return issues.length ? {issues} : {value: config}
    },
  },
}

// Load the config from the root worktree. Only the repo's own files count: no
// walking up into parent directories, no home-directory config.
export async function loadWtConfig(root: string): Promise<WtConfig> {
  const {config} = await loadConfig('treefort', {
    cwd: root,
    schema,
    walkUp: false,
    home: false,
  })
  return config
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
