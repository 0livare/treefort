import {afterAll, describe, expect, setDefaultTimeout, test} from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, relative} from 'node:path'
import {encodeProjectPath} from './claude-sessions'

// End-to-end tests that drive the real CLI (bun src/main.ts) as a subprocess
// against throwaway repos. stdin is never a TTY here, so these also pin down
// the non-interactive behavior. Git config is isolated so the host's settings
// (merge.ff, hooks, …) can't leak in.

// Each test spawns several real wt/git processes; a non-interactive `rm`
// alone runs a dozen-odd git commands for its branch-safety check. Bun's 5s
// default sits too close to that, so loaded machines flake.
setDefaultTimeout(30_000)

const MAIN = join(import.meta.dir, 'main.ts')
// realpath so paths compare equal to git's output (macOS tmpdir is a symlink).
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'wt-test-')))
const gitConfig = join(scratch, 'gitconfig')
writeFileSync(
  gitConfig,
  '[user]\n\tname = wt test\n\temail = wt@test.invalid\n[init]\n\tdefaultBranch = main\n',
)

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_SYSTEM: '/dev/null',
  // GIT_CONFIG_GLOBAL/SYSTEM don't cover config injected through the
  // environment (GIT_CONFIG_COUNT + GIT_CONFIG_KEY_*), which git applies as if
  // passed with `-c` and so outranks both files. A host that sets, say,
  // safe.bareRepository=explicit that way would leak into every git call and
  // break the bare-repo tests; zeroing the count drops all of it.
  GIT_CONFIG_COUNT: '0',
}

afterAll(() => rmSync(scratch, {recursive: true, force: true}))

type Result = {code: number; stdout: string; stderr: string}

async function run(
  cmd: string[],
  cwd: string,
  env: Record<string, string | undefined> = ENV,
): Promise<Result> {
  const proc = Bun.spawn(cmd, {
    cwd,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return {code: await proc.exited, stdout: stdout.trim(), stderr: stderr.trim()}
}

const wt = (cwd: string, ...args: string[]) => run(['bun', MAIN, ...args], cwd)
const git = (cwd: string, ...args: string[]) => run(['git', ...args], cwd)

let repoCount = 0
async function makeRepo(): Promise<string> {
  const dir = join(scratch, `repo${repoCount++}`)
  await git(scratch, 'init', '-q', dir)
  writeFileSync(join(dir, 'file.txt'), 'hello\n')
  await git(dir, 'add', '.')
  await git(dir, 'commit', '-q', '-m', 'init')
  return dir
}

async function tip(cwd: string, ref: string): Promise<string> {
  return (await git(cwd, 'rev-parse', ref)).stdout
}

test('add creates a worktree off main and prints its path', async () => {
  const repo = await makeRepo()
  const res = await wt(repo, 'add', 'feature')
  expect(res.code).toBe(0)
  expect(res.stdout).toBe(join(repo, '.worktrees', 'feature'))
  expect(await tip(repo, 'feature')).toBe(await tip(repo, 'main'))
})

test('add preserves the current subdirectory when it exists', async () => {
  const repo = await makeRepo()
  const subdir = join(repo, 'packages', 'app')
  mkdirSync(subdir, {recursive: true})
  writeFileSync(join(subdir, 'index.ts'), '')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-q', '-m', 'add package')

  const res = await wt(subdir, 'add', 'feature')
  expect(res.code).toBe(0)
  expect(res.stdout).toBe(
    join(repo, '.worktrees', 'feature', 'packages', 'app'),
  )
})

test('add uses .claude/worktrees when that directory exists', async () => {
  const repo = await makeRepo()
  mkdirSync(join(repo, '.claude', 'worktrees'), {recursive: true})

  const res = await wt(repo, 'add', 'feature')
  expect(res.code).toBe(0)
  expect(res.stdout).toBe(join(repo, '.claude', 'worktrees', 'feature'))
})

test('a bare .claude directory adopts .claude/worktrees', async () => {
  const repo = await makeRepo()
  mkdirSync(join(repo, '.claude'), {recursive: true})

  const res = await wt(repo, 'add', 'feature')
  expect(res.stdout).toBe(join(repo, '.claude', 'worktrees', 'feature'))
})

test('a bare .claude directory leaves existing worktrees put', async () => {
  const repo = await makeRepo()
  const first = (await wt(repo, 'add', 'one')).stdout
  mkdirSync(join(repo, '.claude'), {recursive: true})

  const second = (await wt(repo, 'add', 'two')).stdout
  expect(first).toBe(join(repo, '.worktrees', 'one'))
  expect(second).toBe(join(repo, '.worktrees', 'two'))
})

test('both worktree layouts are recognized side by side', async () => {
  const repo = await makeRepo()
  const legacy = (await wt(repo, 'add', 'feat/old')).stdout
  mkdirSync(join(repo, '.claude', 'worktrees'), {recursive: true})
  const managed = (await wt(repo, 'add', 'feat/new')).stdout

  expect(legacy).toBe(join(repo, '.worktrees', 'feat', 'old'))
  expect(managed).toBe(join(repo, '.claude', 'worktrees', 'feat', 'new'))

  // Names stay relative to whichever dir holds them, so nesting survives the
  // layout switch instead of collapsing to a basename.
  const complete = await wt(repo, '__complete', 'worktrees')
  expect(complete.stdout.split('\n').sort()).toEqual(['feat/new', 'feat/old'])

  expect((await wt(repo, 'cd', 'feat/old')).stdout).toBe(legacy)
  expect((await wt(repo, 'cd', 'feat/new')).stdout).toBe(managed)
})

test('rm deregisters a locked worktree', async () => {
  const repo = await makeRepo()
  const path = (await wt(repo, 'add', 'locked')).stdout
  // Claude Code locks every worktree it opens, and the lock outlives the
  // session — `git worktree prune` skips locked worktrees, so without an
  // unlock the registration would survive the removal.
  await git(repo, 'worktree', 'lock', path)

  const res = await wt(repo, 'rm', 'locked', '-k')
  expect(res.code).toBe(0)
  expect((await git(repo, 'worktree', 'list')).stdout).not.toContain('locked')
})

test('list and rm cope with a worktree whose directory is gone', async () => {
  const repo = await makeRepo()
  const gone = (await wt(repo, 'add', 'gone')).stdout
  await git(repo, 'worktree', 'lock', gone)
  rmSync(gone, {recursive: true})

  const list = await wt(repo, 'list')
  expect(list.stderr).toContain('gone')
  expect(list.code).toBe(0)

  const res = await wt(repo, 'rm', 'gone', '-k')
  expect(res.stderr).toContain('removed gone')
  expect(res.code).toBe(0)
  expect((await git(repo, 'worktree', 'list')).stdout).not.toContain('gone')
})

test('cd refuses a worktree whose directory is gone', async () => {
  const repo = await makeRepo()
  const gone = (await wt(repo, 'add', 'gone')).stdout
  rmSync(gone, {recursive: true})

  const res = await wt(repo, 'gone')
  expect(res.code).toBe(1)
  expect(res.stdout).toBe('')
  expect(res.stderr).toContain('wt rm gone')
})

test('prune removes a merged worktree whose directory is gone', async () => {
  const repo = await makeRepo()
  const gone = (await wt(repo, 'add', 'gone')).stdout
  await commitFile(gone, 'g.txt', 'g\n', 'work')
  await git(repo, 'merge', 'gone')
  await commitFile(repo, 'after.txt', 'a\n', 'after')
  rmSync(gone, {recursive: true})

  const res = await wt(repo, 'prune')
  expect(res.stderr).toContain('removed gone')
  expect(res.code).toBe(0)
  expect((await git(repo, 'worktree', 'list')).stdout).not.toContain('gone')
})

test('prune keeps a worktree whose branch equals the trunk', async () => {
  const repo = await makeRepo()
  const fresh = (await wt(repo, 'add', 'fresh')).stdout

  const res = await wt(repo, 'prune')
  expect(res.code).toBe(0)
  expect(res.stderr).not.toContain('removed fresh')
  expect(existsSync(fresh)).toBe(true)
})

// A stub `claude` earlier on PATH than any real one, so the tests can assert
// on the argv wt builds without launching a session.
const stubBin = join(scratch, 'stub-bin')
mkdirSync(stubBin, {recursive: true})
writeFileSync(
  join(stubBin, 'claude'),
  '#!/bin/sh\necho "claude $*"\necho "cwd $PWD"\n',
  {mode: 0o755},
)
const CLAUDE_ENV = {...ENV, PATH: `${stubBin}:${process.env.PATH}`}

const wtClaude = (cwd: string, ...args: string[]) =>
  run(['bun', MAIN, 'claude', ...args], cwd, CLAUDE_ENV)

test('claude opens a managed worktree by name', async () => {
  const repo = await makeRepo()
  mkdirSync(join(repo, '.claude', 'worktrees'), {recursive: true})
  await wt(repo, 'add', 'feat/x')

  const res = await wtClaude(repo, 'feat/x')
  expect(res.code).toBe(0)
  // The name is passed through as-is, and Claude is run from the repo root.
  expect(res.stdout).toContain('claude --worktree feat/x')
  expect(res.stdout).toContain(`cwd ${repo}`)
})

test('claude warns then opens the root for a worktree outside .claude/worktrees', async () => {
  const repo = await makeRepo()
  await wt(repo, 'add', 'legacy') // lands in .worktrees/

  const res = await wtClaude(repo, 'legacy')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('.claude/worktrees/')
  // A legacy worktree can't be addressed by --worktree from the root, so wt
  // opens the repo root in its place rather than passing the name through.
  expect(res.stdout).not.toContain('--worktree')
  expect(res.stdout).toContain(`cwd ${repo}`)
})

test('claude bootstraps the layout so a new worktree is managed', async () => {
  const repo = await makeRepo()
  expect(existsSync(join(repo, '.claude', 'worktrees'))).toBe(false)

  // Non-interactive, so the create prompt errors out — but the directory it
  // needs must already exist by then, otherwise add() would use .worktrees/
  // and the launch would be refused.
  await wtClaude(repo, 'brand-new')
  expect(existsSync(join(repo, '.claude', 'worktrees'))).toBe(true)

  const res = await wt(repo, 'add', 'brand-new')
  expect(res.stdout).toBe(join(repo, '.claude', 'worktrees', 'brand-new'))
  expect((await wtClaude(repo, 'brand-new')).stdout).toContain(
    'claude --worktree brand-new',
  )
})

test('claude forwards flags and takes the bare word as the worktree', async () => {
  const repo = await makeRepo()
  mkdirSync(join(repo, '.claude', 'worktrees'), {recursive: true})
  await wt(repo, 'add', 'feat/x')

  // Flags either side of the name are forwarded, in order, after wt's own.
  const res = await wtClaude(repo, '--continue', 'feat/x', '--model', 'opus')
  expect(res.code).toBe(0)
  expect(res.stdout).toContain(
    'claude --worktree feat/x --continue --model opus',
  )
})

test('claude forwards everything after -- verbatim', async () => {
  const repo = await makeRepo()
  mkdirSync(join(repo, '.claude', 'worktrees'), {recursive: true})
  await wt(repo, 'add', 'feat/x')

  // Without the separator `run the tests` would be read as the worktree name.
  const res = await wtClaude(repo, 'feat/x', '--', '-p', 'run the tests')
  expect(res.code).toBe(0)
  expect(res.stdout).toContain('claude --worktree feat/x -p run the tests')
})

test('claude --help documents the forwarding instead of launching', async () => {
  const repo = await makeRepo()

  const res = await wtClaude(repo, '--help')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('wt claude')
  // Human output is stderr, and nothing was launched.
  expect(res.stdout).toBe('')
})

test('claude -- --help reaches Claude own help', async () => {
  const repo = await makeRepo()
  await wt(repo, 'add', 'legacy')

  const res = await wtClaude(repo, 'legacy', '--', '--help')
  expect(res.code).toBe(0)
  expect(res.stdout).toContain('claude --help')
  expect(res.stdout).toContain(`cwd ${repo}`)
})

test('claude with no name opens the worktree you are in', async () => {
  const repo = await makeRepo()
  mkdirSync(join(repo, '.claude', 'worktrees'), {recursive: true})
  const path = (await wt(repo, 'add', 'feat/x')).stdout

  // Run from inside the worktree with no name: it opens that worktree by name
  // from the repo root, rather than showing the picker.
  const res = await wtClaude(path)
  expect(res.code).toBe(0)
  expect(res.stdout).toContain('claude --worktree feat/x')
  expect(res.stdout).toContain(`cwd ${repo}`)
})

test('claude with no name shows the picker at the root worktree', async () => {
  const repo = await makeRepo()
  mkdirSync(join(repo, '.claude', 'worktrees'), {recursive: true})
  await wt(repo, 'add', 'feat/x')

  // From the root there's no single obvious worktree, so it falls through to
  // the picker — which can't run without a terminal, and launches nothing.
  const res = await wtClaude(repo)
  expect(res.stdout).toBe('')
  expect(res.stderr).toContain('interactive picker requires a terminal')
  expect(res.code).toBe(1)
})

test('claude with no name from a legacy worktree opens the root', async () => {
  const repo = await makeRepo()
  const path = (await wt(repo, 'add', 'legacy')).stdout // lands in .worktrees/

  // The current worktree isn't under .claude/worktrees, so it can't be
  // addressed from the root — wt warns and opens the repo root instead.
  const res = await wtClaude(path)
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('.claude/worktrees/')
  expect(res.stdout).not.toContain('--worktree')
  expect(res.stdout).toContain(`cwd ${repo}`)
})

test('claude opens the root worktree in place with no unmanaged warning', async () => {
  const repo = await makeRepo()

  // The root is the repo itself: it opens in place (plain `claude`, no
  // --worktree) and never warns about stranded history.
  const res = await wtClaude(repo, 'root')
  expect(res.code).toBe(0)
  expect(res.stdout).not.toContain('--worktree')
  expect(res.stdout).toContain(`cwd ${repo}`)
  expect(res.stderr).not.toContain("isn't under")
})

test('claude outside a git repo just runs claude in place', async () => {
  const dir = join(scratch, 'not-a-repo')
  mkdirSync(dir, {recursive: true})

  const res = await wtClaude(dir)
  expect(res.code).toBe(0)
  expect(res.stderr).not.toContain('not a git repository')
  expect(res.stdout).toContain('claude')
  expect(res.stdout).toContain(`cwd ${dir}`)
})

test('claude outside a git repo forwards its arguments', async () => {
  const dir = join(scratch, 'not-a-repo-forward')
  mkdirSync(dir, {recursive: true})

  const res = await wtClaude(dir, '--', '-p', 'run the tests')
  expect(res.code).toBe(0)
  expect(res.stdout).toContain('claude -p run the tests')
  expect(res.stdout).toContain(`cwd ${dir}`)
})

// `wt claude --resume` reads transcripts from $CLAUDE_CONFIG_DIR/projects, so
// each test gets an isolated config dir with fabricated sessions in the
// project dir Claude would use for the given cwd.
let sessionCount = 0
function fakeSession(config: string, cwd: string, prompt: string): string {
  const id = `session-${sessionCount++}`
  const dir = join(config, 'projects', encodeProjectPath(cwd))
  mkdirSync(dir, {recursive: true})
  writeFileSync(
    join(dir, `${id}.jsonl`),
    `${JSON.stringify({type: 'user', cwd, message: {content: prompt}})}\n`,
  )
  return id
}

let configCount = 0
function makeConfig(): string {
  const dir = join(scratch, `claude-config-${configCount++}`)
  mkdirSync(dir, {recursive: true})
  return dir
}

const wtResume = (cwd: string, config: string, ...args: string[]) =>
  run(['bun', MAIN, 'claude', ...args], cwd, {
    ...CLAUDE_ENV,
    CLAUDE_CONFIG_DIR: config,
  })

test('claude --resume with no sessions says so and launches nothing', async () => {
  const repo = await makeRepo()

  const res = await wtResume(repo, makeConfig(), '--resume')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('no Claude sessions')
  expect(res.stdout).toBe('')
})

test('claude --resume resumes a lone session from its own worktree', async () => {
  const repo = await makeRepo()
  mkdirSync(join(repo, '.claude', 'worktrees'), {recursive: true})
  const path = (await wt(repo, 'add', 'feat/x')).stdout
  const config = makeConfig()
  const id = fakeSession(config, path, 'fix the login bug')

  // -r is the short form; the tail after -- is forwarded to Claude.
  const res = await wtResume(repo, config, '-r', '--', '--verbose')
  expect(res.code).toBe(0)
  expect(res.stdout).toContain(`claude --resume ${id} --verbose`)
  expect(res.stdout).toContain(`cwd ${path}`)
})

test('claude --resume with a name scopes to that worktree', async () => {
  const repo = await makeRepo()
  mkdirSync(join(repo, '.claude', 'worktrees'), {recursive: true})
  const path = (await wt(repo, 'add', 'feat/x')).stdout
  const config = makeConfig()
  fakeSession(config, repo, 'a root session')
  const id = fakeSession(config, path, 'a worktree session')

  // Unscoped, two candidates: the picker is needed, and there's no terminal.
  const all = await wtResume(repo, config, '--resume')
  expect(all.code).toBe(1)
  expect(all.stderr).toContain('interactive picker requires a terminal')

  // Scoped to the worktree there's only one, so it resumes straight away.
  const res = await wtResume(repo, config, 'feat/x', '--resume')
  expect(res.code).toBe(0)
  expect(res.stdout).toContain(`claude --resume ${id}`)
  expect(res.stdout).toContain(`cwd ${path}`)

  const none = await wtResume(repo, config, 'nope', '--resume')
  expect(none.code).toBe(1)
  expect(none.stderr).toContain("no Claude sessions found for 'nope'")
})

test("claude --resume opens a removed worktree's session from the root", async () => {
  const repo = await makeRepo()
  const config = makeConfig()
  // The worktree is gone but its project dir outlived it; the session is
  // still offered, resumed from the repo root instead.
  const id = fakeSession(
    config,
    join(repo, '.claude', 'worktrees', 'gone'),
    'work from a deleted worktree',
  )

  const res = await wtResume(repo, config, '--resume')
  expect(res.code).toBe(0)
  expect(res.stdout).toContain(`claude --resume ${id}`)
  expect(res.stdout).toContain(`cwd ${repo}`)
})

test('add forks from main when the root worktree is on another branch', async () => {
  const repo = await makeRepo()
  await git(repo, 'checkout', '-q', '-b', 'root-feature')
  writeFileSync(join(repo, 'root-feature.txt'), 'x\n')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-q', '-m', 'root feature')

  const res = await wt(repo, 'add', 'new-feature')
  expect(res.code).toBe(0)
  expect(await tip(repo, 'new-feature')).toBe(await tip(repo, 'main'))
  expect(await tip(repo, 'new-feature')).not.toBe(
    await tip(repo, 'root-feature'),
  )
})

test('add forks from main when invoked inside another worktree', async () => {
  const repo = await makeRepo()
  const a = (await wt(repo, 'add', 'a')).stdout
  writeFileSync(join(a, 'extra.txt'), 'x\n')
  await git(a, 'add', '.')
  await git(a, 'commit', '-q', '-m', 'extra')

  const res = await wt(a, 'add', 'b')
  expect(res.code).toBe(0)
  expect(await tip(repo, 'b')).toBe(await tip(repo, 'main'))
  expect(await tip(repo, 'b')).not.toBe(await tip(repo, 'a'))
})

test('add with . forks from the current worktree, not the root', async () => {
  const repo = await makeRepo()
  const a = (await wt(repo, 'add', 'a')).stdout
  writeFileSync(join(a, 'extra.txt'), 'x\n')
  await git(a, 'add', '.')
  await git(a, 'commit', '-q', '-m', 'extra')

  const res = await wt(a, 'add', 'b', '.') // '.' == the current worktree's HEAD
  expect(res.code).toBe(0)
  expect(await tip(repo, 'b')).toBe(await tip(repo, 'a'))
  expect(await tip(repo, 'b')).not.toBe(await tip(repo, 'main'))
})

test('add with head forks from the current worktree, not the root', async () => {
  const repo = await makeRepo()
  const a = (await wt(repo, 'add', 'a')).stdout
  writeFileSync(join(a, 'extra.txt'), 'x\n')
  await git(a, 'add', '.')
  await git(a, 'commit', '-q', '-m', 'extra')

  const res = await wt(a, 'add', 'b', 'head')
  expect(res.code).toBe(0)
  expect(await tip(repo, 'b')).toBe(await tip(repo, 'a'))
  expect(await tip(repo, 'b')).not.toBe(await tip(repo, 'main'))
})

test('slash-named worktrees keep distinct names', async () => {
  const repo = await makeRepo()
  await wt(repo, 'add', 'feat/x')
  await wt(repo, 'add', 'fix/x')

  const complete = await wt(repo, '__complete', 'worktrees')
  expect(complete.stdout.split('\n').sort()).toEqual(['feat/x', 'fix/x'])

  const rm = await wt(repo, 'rm', 'feat/x', '-k')
  expect(rm.code).toBe(0)
  expect(rm.stderr).toContain('removed feat/x')
  expect((await wt(repo, '__complete', 'worktrees')).stdout).toBe('fix/x')
})

test('add tracks a branch that exists only on a remote', async () => {
  const src = await makeRepo()
  await git(src, 'checkout', '-q', '-b', 'remote-only')
  writeFileSync(join(src, 'remote.txt'), 'r\n')
  await git(src, 'add', '.')
  await git(src, 'commit', '-q', '-m', 'remote work')
  await git(src, 'checkout', '-q', 'main')

  const repo = join(scratch, 'clone-track')
  await git(scratch, 'clone', '-q', src, repo)

  const res = await wt(repo, 'add', 'remote-only')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('tracking origin/remote-only')
  expect(await tip(repo, 'remote-only')).toBe(
    await tip(repo, 'origin/remote-only'),
  )
  expect(await tip(repo, 'remote-only')).not.toBe(await tip(repo, 'main'))
  const upstream = await git(
    repo,
    'rev-parse',
    '--abbrev-ref',
    'remote-only@{upstream}',
  )
  expect(upstream.stdout).toBe('origin/remote-only')
})

test('add errors when a branch exists on multiple remotes', async () => {
  const src = await makeRepo()
  await git(src, 'branch', 'shared')

  const repo = join(scratch, 'clone-multi')
  await git(scratch, 'clone', '-q', src, repo)
  await git(repo, 'remote', 'add', 'upstream', src)
  await git(repo, 'fetch', '-q', 'upstream')

  const res = await wt(repo, 'add', 'shared')
  expect(res.code).toBe(1)
  expect(res.stderr).toContain('multiple remotes')

  // An explicit start-point disambiguates.
  const explicit = await wt(repo, 'add', 'shared', 'origin/shared')
  expect(explicit.code).toBe(0)
  expect(await tip(repo, 'shared')).toBe(await tip(repo, 'origin/shared'))
})

test('add rejects a start-point for an existing branch', async () => {
  const repo = await makeRepo()
  await git(repo, 'branch', 'existing')
  const res = await wt(repo, 'add', 'existing', 'main')
  expect(res.code).toBe(1)
  expect(res.stderr).toContain('already exists')
})

test('add refuses to free a dirty root worktree without --force', async () => {
  const repo = await makeRepo()
  await git(repo, 'checkout', '-q', '-b', 'held')
  writeFileSync(join(repo, 'dirty.txt'), 'wip\n')

  const refused = await wt(repo, 'add', 'held')
  expect(refused.code).toBe(1)
  expect(refused.stderr).toContain('uncommitted changes')

  const forced = await wt(repo, 'add', 'held', '-f')
  expect(forced.code).toBe(0)
  expect((await git(repo, 'branch', '--show-current')).stdout).toBe('main')
})

test('add frees a branch held by the current worktree', async () => {
  const repo = await makeRepo()
  const a = (await wt(repo, 'add', 'a')).stdout
  await git(a, 'checkout', '-q', '-b', 'stolen')

  const res = await wt(a, 'add', 'stolen')
  expect(res.code).toBe(0)
  expect(res.stdout).toBe(join(repo, '.worktrees', 'stolen'))
  expect(res.stderr).toContain('checked out a in the current worktree')
  // The old worktree is back on the branch matching its name.
  expect((await git(a, 'branch', '--show-current')).stdout).toBe('a')
})

test('add detaches the current worktree when its name has no branch', async () => {
  const repo = await makeRepo()
  const a = (await wt(repo, 'add', 'a')).stdout
  await git(a, 'checkout', '-q', '-b', 'taken')
  await git(a, 'branch', '-q', '-D', 'a')

  const res = await wt(a, 'add', 'taken')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('detached the current worktree')
  expect((await git(a, 'branch', '--show-current')).stdout).toBe('')
  expect(await tip(a, 'HEAD')).toBe(await tip(repo, 'taken'))
})

test('add detaches a dirty current worktree instead of switching it', async () => {
  const repo = await makeRepo()
  const a = (await wt(repo, 'add', 'a')).stdout
  await git(a, 'checkout', '-q', '-b', 'wip')
  writeFileSync(join(a, 'dirty.txt'), 'wip\n')

  const res = await wt(a, 'add', 'wip')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('detached the current worktree')
  // The uncommitted change stays put in the old worktree.
  expect(existsSync(join(a, 'dirty.txt'))).toBe(true)
})

test('prune removes squash-merged worktrees and keeps unmerged ones', async () => {
  const repo = await makeRepo()
  const topic = (await wt(repo, 'add', 'topic')).stdout
  writeFileSync(join(topic, 'one.txt'), '1\n')
  await git(topic, 'add', '.')
  await git(topic, 'commit', '-q', '-m', 'c1')
  writeFileSync(join(topic, 'two.txt'), '2\n')
  await git(topic, 'add', '.')
  await git(topic, 'commit', '-q', '-m', 'c2')
  const unmerged = (await wt(repo, 'add', 'unmerged')).stdout
  writeFileSync(join(unmerged, 'wip.txt'), 'wip\n')
  await git(unmerged, 'add', '.')
  await git(unmerged, 'commit', '-q', '-m', 'wip')

  await git(repo, 'merge', '--squash', '-q', 'topic')
  await git(repo, 'commit', '-q', '-m', 'topic (squashed)')

  const topicHash = (await git(repo, 'rev-parse', '--short', 'topic')).stdout
  const res = await wt(repo, 'prune')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('removed topic')
  expect(res.stderr).toContain(`deleted branch topic (was ${topicHash})`)
  expect((await git(repo, 'branch', '--list', 'topic')).stdout).toBe('')
  expect((await wt(repo, '__complete', 'worktrees')).stdout).toBe('unmerged')
}, 15_000)

async function commitFile(
  dir: string,
  file: string,
  content: string,
  message: string,
): Promise<void> {
  writeFileSync(join(dir, file), content)
  // Only this file: `add .` at the root would also stage .worktrees/ gitlinks.
  await git(dir, 'add', file)
  await git(dir, 'commit', '-q', '-m', message)
}

test('prune removes a squash that landed alongside other changes', async () => {
  const repo = await makeRepo()
  const topic = (await wt(repo, 'add', 'topic')).stdout
  await commitFile(topic, 'one.txt', '1\n', 'c1')

  // The squash commit also carries an unrelated change, so its patch isn't
  // identical to the branch's and `git cherry` can't match it.
  await git(repo, 'merge', '--squash', '-q', 'topic')
  await commitFile(repo, 'extra.txt', 'x\n', 'topic (squashed) + extra')

  const res = await wt(repo, 'prune')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('removed topic')
  expect((await git(repo, 'branch', '--list', 'topic')).stdout).toBe('')
})

test('prune flags a ticket-matched squash as likely merged but keeps it without a TTY', async () => {
  const repo = await makeRepo()
  const ticket = (await wt(repo, 'add', 'abc-123-thing')).stdout
  await commitFile(ticket, 'one.txt', '1\n', 'wip')
  const unrelated = (await wt(repo, 'add', 'abc-124-other')).stdout
  await commitFile(unrelated, 'two.txt', '2\n', 'wip')

  // Landed with a different diff (a review tweak), so it isn't provably merged.
  await commitFile(repo, 'one.txt', '1 reviewed\n', 'ABC-123: thing (#4)')
  // Names the other ticket but touches none of its files.
  await commitFile(repo, 'other.txt', 'o\n', 'ABC-124: prep (#5)')

  const res = await wt(repo, 'prune')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('abc-123-thing looks merged')
  expect(res.stderr).toContain('mentions ABC-123')
  expect(res.stderr).not.toContain('abc-124-other')
  expect(existsSync(ticket)).toBe(true)
  expect(existsSync(unrelated)).toBe(true)
}, 15_000)

test('prune flags a squash whose diff is ≥ 90% the same as likely merged', async () => {
  const repo = await makeRepo()
  const lines = Array.from({length: 100}, (_, i) => `line ${i}`)
  const text = (ls: string[]) => `${ls.join('\n')}\n`

  const big = (await wt(repo, 'add', 'big')).stdout
  await commitFile(big, 'big.txt', text(lines), 'big')
  const half = (await wt(repo, 'add', 'half')).stdout
  await commitFile(half, 'half.txt', text(lines), 'half')

  const tweaked = lines.map((l, i) => (i % 33 === 1 ? `${l} tweaked` : l))
  await commitFile(repo, 'big.txt', text(tweaked), 'big work (#6)')
  const rewritten = lines.map((l, i) => (i % 2 ? `${l} rewritten` : l))
  await commitFile(repo, 'half.txt', text(rewritten), 'half work (#7)')

  const res = await wt(repo, 'prune')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('big looks merged')
  expect(res.stderr).toContain('97% same diff')
  expect(res.stderr).not.toContain('half')
  expect(existsSync(big)).toBe(true)
}, 15_000)

test('prune sees merges on the remote trunk when local main is behind', async () => {
  const src = await makeRepo()
  const repo = join(scratch, 'clone-prune')
  await git(scratch, 'clone', '-q', src, repo)

  const topic = (await wt(repo, 'add', 'topic')).stdout
  await commitFile(topic, 'one.txt', '1\n', 'c1')
  await git(topic, 'push', '-q', 'origin', 'topic')

  await git(src, 'merge', '--squash', '-q', 'topic')
  await git(src, 'commit', '-q', '-m', 'topic (squashed)')
  await git(repo, 'fetch', '-q', 'origin')
  expect(await tip(repo, 'main')).not.toBe(await tip(repo, 'origin/main'))

  const res = await wt(repo, 'prune')
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('removed topic')
  expect((await git(repo, 'branch', '--list', 'topic')).stdout).toBe('')
})

// Without a TTY there's nobody to answer the delete-branch prompt, so rm
// falls back to auto-deleting only when that's safe.
test('rm without a TTY deletes a squash-merged branch but keeps an unmerged one', async () => {
  const repo = await makeRepo()

  const merged = (await wt(repo, 'add', 'merged')).stdout
  writeFileSync(join(merged, 'm.txt'), 'm\n')
  await git(merged, 'add', '.')
  await git(merged, 'commit', '-q', '-m', 'm')
  await git(repo, 'merge', '--squash', '-q', 'merged')
  await git(repo, 'commit', '-q', '-m', 'merged (squashed)')

  const unmerged = (await wt(repo, 'add', 'unmerged')).stdout
  writeFileSync(join(unmerged, 'u.txt'), 'u\n')
  await git(unmerged, 'add', '.')
  await git(unmerged, 'commit', '-q', '-m', 'u')

  const mergedHash = (await git(repo, 'rev-parse', '--short', 'merged')).stdout
  const rmMerged = await wt(repo, 'rm', 'merged')
  expect(rmMerged.stderr).toContain(`deleted branch merged (was ${mergedHash})`)
  expect((await git(repo, 'branch', '--list', 'merged')).stdout).toBe('')

  const rmUnmerged = await wt(repo, 'rm', 'unmerged')
  expect(rmUnmerged.stderr).toContain('kept branch unmerged')
  expect((await git(repo, 'branch', '--list', 'unmerged')).stdout).not.toBe('')
})

test('rm recognizes a branch with no matching worktree', async () => {
  const repo = await makeRepo()
  await git(repo, 'branch', 'stale')

  const prompted = await wt(repo, 'rm', 'stale')
  expect(prompted.code).toBe(1)
  expect(prompted.stderr).toContain('no worktree matching "stale"')
  expect(prompted.stderr).toContain('requires a terminal')
  expect((await git(repo, 'branch', '--list', 'stale')).stdout).not.toBe('')

  const forced = await wt(repo, 'rm', 'stale', '--force-branch')
  expect(forced.code).toBe(0)
  expect(forced.stderr).toContain('deleted branch stale')
  expect((await git(repo, 'branch', '--list', 'stale')).stdout).toBe('')
})

test('rm on a dirty worktree errors without a TTY, lists changes, and --force removes it', async () => {
  const repo = await makeRepo()
  const feature = (await wt(repo, 'add', 'feature')).stdout
  writeFileSync(join(feature, 'wip.txt'), 'wip\n')

  // No TTY here, so there's nobody to prompt — it must error and name --force.
  const refused = await wt(repo, 'rm', 'feature')
  expect(refused.code).toBe(1)
  expect(refused.stderr).toContain('uncommitted changes')
  expect(refused.stderr).toContain('--force')
  expect(refused.stderr).toContain('wip.txt') // lists the changed files

  const forced = await wt(repo, 'rm', 'feature', '-f')
  expect(forced.code).toBe(0)
  expect(forced.stderr).toContain('removed feature')
})

test('rm preserves the status column of an unstaged change', async () => {
  const repo = await makeRepo()
  const feature = (await wt(repo, 'add', 'feature')).stdout
  // The first `git status --short` line is a tracked-but-unstaged change,
  // printed as ` M a-mod.txt` — a leading space in the index column. A blanket
  // stdout trim would drop it, shifting that filename one column left of the
  // untracked line below it (and making an unstaged change read as staged).
  writeFileSync(join(feature, 'file.txt'), 'changed\n') // -> " M file.txt"
  writeFileSync(join(feature, 'z-new.txt'), 'new\n') // -> "?? z-new.txt"

  const refused = await wt(repo, 'rm', 'feature')
  expect(refused.code).toBe(1)
  const modLine = refused.stderr.split('\n').find((l) => l.includes('file.txt'))
  const newLine = refused.stderr
    .split('\n')
    .find((l) => l.includes('z-new.txt'))
  // Both status columns are two chars wide, so the filenames must line up.
  expect(modLine?.indexOf('file.txt')).toBe(newLine?.indexOf('z-new.txt') ?? -1)
})

test('bare repos: add forks from trunk, root is labeled and unsuggested', async () => {
  const src = await makeRepo()
  const bare = join(scratch, 'bare.git')
  await git(scratch, 'clone', '-q', '--bare', src, bare)

  const add = await wt(bare, 'add', 'feat')
  expect(add.code).toBe(0)
  expect(await tip(bare, 'feat')).toBe(await tip(bare, 'main'))

  expect((await wt(bare, 'ls')).stderr).toContain('(bare)')
  expect((await wt(bare, '__complete', 'cd')).stdout).toBe('feat')
  expect((await wt(bare, 'root')).stdout).toBe(bare)
})

test('interactive commands fail cleanly without a TTY', async () => {
  const repo = await makeRepo()
  await wt(repo, 'add', 'feature')

  const picker = await wt(repo)
  expect(picker.code).toBe(1)
  expect(picker.stderr).toContain('requires a terminal')

  const noMatch = await wt(repo, 'nosuchtree')
  expect(noMatch.code).toBe(1)
  expect(noMatch.stderr).toContain('no worktree matching')

  const fuzzyRm = await wt(repo, 'rm', 'feat')
  expect(fuzzyRm.code).toBe(1)
  expect(fuzzyRm.stderr).toContain('closest match is feature')
})

test('bare cd with only the root worktree explains instead of showing a picker', async () => {
  const repo = await makeRepo()
  const picker = await wt(repo)
  expect(picker.code).toBe(0)
  expect(picker.stdout).toBe('')
  expect(picker.stderr).toContain('no other worktrees')
})

test('cd resolves names and toggles with -', async () => {
  const repo = await makeRepo()
  const feature = (await wt(repo, 'add', 'feature')).stdout

  expect((await wt(repo, 'feature')).stdout).toBe(feature)
  expect((await wt(repo, 'cd', '-')).stdout).toBe(repo)
})

test('cd preserves the current subdirectory when it exists', async () => {
  const repo = await makeRepo()
  const subdir = join(repo, 'packages', 'app')
  mkdirSync(subdir, {recursive: true})
  writeFileSync(join(subdir, 'index.ts'), '')
  await git(repo, 'add', '.')
  await git(repo, 'commit', '-q', '-m', 'add package')
  const feature = (await wt(repo, 'add', 'feature')).stdout

  const switched = await wt(subdir, 'feature')
  expect(switched.code).toBe(0)
  expect(switched.stdout).toBe(join(feature, 'packages', 'app'))
})

test('cd uses the worktree root when the current subdirectory is absent', async () => {
  const repo = await makeRepo()
  const feature = (await wt(repo, 'add', 'feature')).stdout
  const localOnly = join(repo, 'local-only')
  mkdirSync(localOnly)

  const switched = await wt(localOnly, 'feature')
  expect(switched.code).toBe(0)
  expect(switched.stdout).toBe(feature)
})

test('help and version are subcommands', async () => {
  const repo = await makeRepo()
  expect((await wt(repo, 'help')).code).toBe(0)
  const version = await wt(repo, 'version')
  expect(version.code).toBe(0)
  expect(version.stderr).toMatch(/^\d+\.\d+\.\d+$/)
})

test('status reports the current worktree and prints no cd path', async () => {
  const repo = await makeRepo()
  const res = await wt(repo, 'status')
  expect(res.code).toBe(0)
  expect(res.stdout).toBe('') // stdout stays empty so the shell doesn't cd
  expect(res.stderr).toContain('root')
  expect(res.stderr).toContain('main')
  expect(res.stderr).toContain('clean')
  expect(res.stderr).toContain('1 worktree')
})

test('status shows a linked worktree and its dirty count', async () => {
  const repo = await makeRepo()
  await wt(repo, 'add', 'feature')
  const dir = join(repo, '.worktrees', 'feature')
  writeFileSync(join(dir, 'file.txt'), 'changed\n')
  const res = await wt(dir, 'st') // alias
  expect(res.code).toBe(0)
  expect(res.stderr).toContain('feature')
  expect(res.stderr).toContain('1 file changed')
  expect(res.stderr).toContain('2 worktrees')
})

test('exec runs in the root worktree and 127s on unknown commands', async () => {
  const repo = await makeRepo()
  const echo = await wt(repo, 'exec', '--', 'echo', 'hi')
  expect(echo.code).toBe(0)
  expect(echo.stdout).toBe('hi')

  const missing = await wt(repo, 'exec', '--', 'wt-no-such-cmd')
  expect(missing.code).toBe(127)
  expect(missing.stderr).toContain('command not found')
})

test('ff fast-forwards the root worktree from its upstream by default', async () => {
  const src = await makeRepo()
  const repo = join(scratch, 'clone-ff-root')
  await git(scratch, 'clone', '-q', src, repo)

  // Advance the remote's main past the clone.
  writeFileSync(join(src, 'more.txt'), 'more\n')
  await git(src, 'add', '.')
  await git(src, 'commit', '-q', '-m', 'remote advance')

  const res = await wt(repo, 'ff')
  expect(res.code).toBe(0)
  expect(res.stdout).toBe('') // pure action: no path, so the shell stays put
  expect(res.stderr).toContain('fast-forwarded main')
  expect(await tip(repo, 'main')).toBe(await tip(src, 'main'))
})

test('ff fast-forwards a named worktree', async () => {
  const src = await makeRepo()
  await git(src, 'checkout', '-q', '-b', 'feat')
  writeFileSync(join(src, 'f.txt'), 'f\n')
  await git(src, 'add', '.')
  await git(src, 'commit', '-q', '-m', 'feat work')
  await git(src, 'checkout', '-q', 'main')

  const repo = join(scratch, 'clone-ff-named')
  await git(scratch, 'clone', '-q', src, repo)
  await wt(repo, 'add', 'feat') // tracks origin/feat

  // Advance the remote's feat branch past the worktree.
  await git(src, 'checkout', '-q', 'feat')
  writeFileSync(join(src, 'f2.txt'), 'f2\n')
  await git(src, 'add', '.')
  await git(src, 'commit', '-q', '-m', 'feat advance')
  await git(src, 'checkout', '-q', 'main')

  const res = await wt(repo, 'ff', 'feat')
  expect(res.code).toBe(0)
  expect(res.stdout).toBe('')
  expect(res.stderr).toContain('fast-forwarded feat')
  expect(await tip(repo, 'feat')).toBe(await tip(src, 'feat'))
})

test('ff errors when the branch has no upstream', async () => {
  const repo = await makeRepo()
  await wt(repo, 'add', 'local') // new local branch, no upstream to pull from

  const res = await wt(repo, 'ff', 'local')
  expect(res.code).not.toBe(0)
  expect(res.stderr).toMatch(/tracking|upstream/i)
})

test('detatch detaches a worktree at its current commit by name', async () => {
  const repo = await makeRepo()
  const feature = (await wt(repo, 'add', 'feature')).stdout
  writeFileSync(join(feature, 'feature.txt'), 'feature\n')
  await git(feature, 'add', '.')
  await git(feature, 'commit', '-q', '-m', 'feature work')
  const before = await tip(feature, 'HEAD')

  const res = await wt(repo, 'detatch', 'feature')

  expect(res.code).toBe(0)
  expect(res.stdout).toBe('')
  expect(res.stderr).toContain(`detached feature at ${before.slice(0, 7)}`)
  expect(await tip(feature, 'HEAD')).toBe(before)
  expect(
    (await git(feature, 'symbolic-ref', '-q', '--short', 'HEAD')).code,
  ).toBe(1)
})

test('detatch resolves a worktree by its checked-out branch', async () => {
  const repo = await makeRepo()
  const feature = (await wt(repo, 'add', 'worktree-name')).stdout
  await git(feature, 'branch', '-m', 'branch-name')
  const before = await tip(feature, 'HEAD')

  const res = await wt(repo, 'detatch', 'branch-name')

  expect(res.code).toBe(0)
  expect(await tip(feature, 'HEAD')).toBe(before)
  expect(
    (await git(feature, 'symbolic-ref', '-q', '--short', 'HEAD')).code,
  ).toBe(1)
})

test('install is idempotent across repeated runs and repos', async () => {
  // Fully isolated home so nothing leaks into the host machine or other tests.
  const home = join(scratch, 'install-home')
  const env = {
    ...ENV,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
    SHELL: '/bin/zsh',
  }
  const install = (cwd: string) =>
    Bun.spawn(['bun', MAIN, 'install'], {cwd, env, stdin: 'ignore'}).exited

  const repoA = await makeRepo()
  const repoB = await makeRepo()
  expect(await install(repoA)).toBe(0)
  expect(await install(repoA)).toBe(0) // same repo twice
  expect(await install(repoB)).toBe(0) // then a different repo

  const once = async (path: string) => {
    const lines = (await Bun.file(path).text()).split('\n')
    expect(lines.filter((l) => l === '.worktrees/')).toHaveLength(1)
    expect(lines.filter((l) => l === '.claude/worktrees/')).toHaveLength(1)
    // Never the whole .claude dir — repos commit settings and commands there.
    expect(lines).not.toContain('.claude/')
  }

  // Global files gained exactly one entry despite three runs.
  await once(join(home, '.gitignore_global'))
  const rc = await Bun.file(join(home, '.zshrc')).text()
  expect(rc.match(/command wt shell-init/g)).toHaveLength(1)
  const config = await Bun.file(join(home, 'gitconfig')).text()
  expect(config.match(/excludesfile/gi)).toHaveLength(1)

  // Each repo's local excludes gained exactly one entry.
  await once(join(repoA, '.git', 'info', 'exclude'))
  await once(join(repoB, '.git', 'info', 'exclude'))
})

test('shell-init emits the wrapper with per-shell completion', async () => {
  const repo = await makeRepo()
  const zsh = await wt(repo, 'shell-init', 'zsh')
  expect(zsh.stdout).toContain('wt() {')
  expect(zsh.stdout).toContain('compdef')

  const bash = await wt(repo, 'shell-init', 'bash')
  expect(bash.stdout).toContain('wt() {')
  expect(bash.stdout).toContain('complete -F _wt wt')
})

test('the shell wrapper still works from a deleted worktree', async () => {
  const repo = await makeRepo()
  const path = join(repo, '.worktrees', 'doomed')

  // A `wt` on PATH for the wrapper's `command wt` to reach.
  const bin = join(scratch, 'bin')
  mkdirSync(bin, {recursive: true})
  writeFileSync(join(bin, 'wt'), `#!/bin/sh\nexec bun ${MAIN} "$@"\n`, {
    mode: 0o755,
  })
  const env = {...ENV, PATH: `${bin}:${process.env.PATH}`}

  for (const shell of ['bash', 'zsh']) {
    if (!Bun.which(shell)) continue
    await git(repo, 'worktree', 'add', '-q', '--detach', path)
    // Delete the worktree from inside it, as removing it elsewhere would.
    const script = [
      `eval "$(command wt shell-init ${shell})"`,
      `cd '${path}'`,
      `rm -rf '${path}'`,
      'wt @',
      'pwd',
    ].join('\n')
    const res = await run([shell, '-c', script], repo, env)
    expect(res.code).toBe(0)
    expect(res.stdout).toBe(repo)
    await git(repo, 'worktree', 'prune')
  }
})

test('rename moves the worktree and its branch, printing the new path when current', async () => {
  const repo = await makeRepo()
  const oldPath = (await wt(repo, 'add', 'feature-x')).stdout

  // Run from inside the worktree so it's the current one: stdout should be the
  // new path for the shell wrapper to follow the move.
  const res = await wt(oldPath, 'rename', 'feature-y')
  expect(res.code).toBe(0)
  const newPath = join(repo, '.worktrees', 'feature-y')
  expect(res.stdout).toBe(newPath)
  expect(existsSync(oldPath)).toBe(false)
  expect(existsSync(newPath)).toBe(true)

  // Branch renamed in lockstep, and the registration points at the new path.
  const branches = (await git(repo, 'branch', '--format=%(refname:short)'))
    .stdout
  expect(branches).toContain('feature-y')
  expect(branches).not.toContain('feature-x')
  expect((await git(repo, 'worktree', 'list')).stdout).toContain(newPath)
})

test('rename with two args targets a named worktree and prints nothing when not current', async () => {
  const repo = await makeRepo()
  await wt(repo, 'add', 'one')

  const res = await wt(repo, 'rename', 'one', 'two')
  expect(res.code).toBe(0)
  expect(res.stdout).toBe('') // not the current worktree, so no cd
  expect(existsSync(join(repo, '.worktrees', 'one'))).toBe(false)
  expect(existsSync(join(repo, '.worktrees', 'two'))).toBe(true)
})

test('rename refuses the root worktree and a reserved name', async () => {
  const repo = await makeRepo()
  await wt(repo, 'add', 'a')

  const root = await wt(repo, 'rename', 'root', 'x')
  expect(root.code).toBe(1)
  expect(root.stderr).toContain('root')

  const reserved = await wt(repo, 'rename', 'a', 'main')
  expect(reserved.code).toBe(1)
  expect(existsSync(join(repo, '.worktrees', 'a'))).toBe(true) // unchanged
})

test('rename refuses when the destination directory or branch is taken', async () => {
  const repo = await makeRepo()
  await wt(repo, 'add', 'a')
  await wt(repo, 'add', 'b')
  await git(repo, 'branch', 'taken')

  // Destination directory already exists.
  const dir = await wt(repo, 'rename', 'a', 'b')
  expect(dir.code).toBe(1)

  // Destination branch already exists (no worktree holds it).
  const branch = await wt(repo, 'rename', 'a', 'taken')
  expect(branch.code).toBe(1)
  expect(branch.stderr).toContain('taken')
  expect(existsSync(join(repo, '.worktrees', 'a'))).toBe(true) // unchanged
})

test('rename leaves an independently-named branch alone, moving only the directory', async () => {
  const repo = await makeRepo()
  const path = (await wt(repo, 'add', 'feat')).stdout
  // Rename the branch out from under the worktree so name != branch.
  await git(path, 'branch', '-m', 'feat', 'renamed-branch')

  const res = await wt(repo, 'rename', 'feat', 'moved')
  expect(res.code).toBe(0)
  expect(existsSync(join(repo, '.worktrees', 'moved'))).toBe(true)

  const branches = (await git(repo, 'branch', '--format=%(refname:short)'))
    .stdout
  expect(branches).toContain('renamed-branch')
  expect(branches).not.toContain('moved')
})

test('rename works on a locked worktree', async () => {
  const repo = await makeRepo()
  const path = (await wt(repo, 'add', 'locked')).stdout
  // Claude Code leaves worktrees locked; git worktree move refuses a locked one
  // unless it's unlocked first.
  await git(repo, 'worktree', 'lock', path)

  const res = await wt(repo, 'rename', 'locked', 'unlocked')
  expect(res.code).toBe(0)
  expect(existsSync(join(repo, '.worktrees', 'unlocked'))).toBe(true)
})

test('add records creation as two frecency visits', async () => {
  const repo = await makeRepo()
  const res = await wt(repo, 'add', 'feature')
  expect(res.code).toBe(0)
  const db = JSON.parse(
    readFileSync(join(repo, '.git', 'wt', 'frecency.json'), 'utf8'),
  )
  expect(db[realpathSync(res.stdout)].score).toBe(2)
})

describe('frecency commit recency', () => {
  const DAY = 24 * 3_600_000

  // Two worktrees last visited days ago, `feat-a` the more visited one.
  async function staleRepo() {
    const repo = await makeRepo()
    const a = realpathSync((await wt(repo, 'add', 'feat-a')).stdout)
    const b = realpathSync((await wt(repo, 'add', 'feat-b')).stdout)
    const lastAccess = Date.now() - 3 * DAY
    writeFileSync(
      join(repo, '.git', 'wt', 'frecency.json'),
      JSON.stringify({
        [a]: {score: 3, lastAccess},
        [b]: {score: 2, lastAccess},
      }),
    )
    return {repo, a, b}
  }

  const commitIn = async (dir: string) => {
    writeFileSync(join(dir, 'work.txt'), 'work\n')
    await git(dir, 'add', '.')
    await git(dir, 'commit', '-q', '-m', 'work')
  }

  test('without commits the more visited worktree wins', async () => {
    const {repo, a} = await staleRepo()
    expect((await wt(repo, 'cd', 'feat')).stdout).toBe(a)
  })

  test('a fresh branch commit counts as recent activity', async () => {
    const {repo, b} = await staleRepo()
    await commitIn(b)
    expect((await wt(repo, 'cd', 'feat')).stdout).toBe(b)
  })

  test('a commit already on main does not count', async () => {
    const {repo, a, b} = await staleRepo()
    await commitIn(b)
    await git(repo, 'merge', '-q', '--ff-only', 'feat-b')
    expect((await wt(repo, 'cd', 'feat')).stdout).toBe(a)
  })

  test('commits order never-visited worktrees among themselves', async () => {
    const {repo, b} = await staleRepo()
    writeFileSync(join(repo, '.git', 'wt', 'frecency.json'), '{}')
    await commitIn(b)
    expect((await wt(repo, 'cd', 'feat')).stdout).toBe(b)
  })
})

describe('config', () => {
  const wtConfig = (repo: string, config: unknown) =>
    writeFileSync(join(repo, '.treefortrc.json'), JSON.stringify(config))

  test('add copies gitignored .env files by default', async () => {
    const repo = await makeRepo()
    writeFileSync(join(repo, '.env'), 'SECRET=1\n')
    const res = await wt(repo, 'add', 'feature')
    expect(res.code).toBe(0)
    expect(readFileSync(join(res.stdout, '.env'), 'utf8')).toBe('SECRET=1\n')
  })

  // A repo whose root and `parent` worktree disagree on .env, and where each
  // also has an env file the other lacks.
  async function repoWithParent(): Promise<{repo: string; parent: string}> {
    const repo = await makeRepo()
    writeFileSync(join(repo, '.gitignore'), '.env*\n.worktrees\n')
    await git(repo, 'add', '.')
    await git(repo, 'commit', '-q', '-m', 'ignore env files')
    const parent = (await wt(repo, 'add', 'parent')).stdout
    writeFileSync(join(repo, '.env'), 'FROM=root\n')
    writeFileSync(join(repo, '.env.root'), 'root\n')
    writeFileSync(join(parent, '.env'), 'FROM=parent\n')
    writeFileSync(join(parent, '.env.parent'), 'parent\n')
    return {repo, parent}
  }

  function expectParentThenRoot(path: string): void {
    expect(readFileSync(join(path, '.env'), 'utf8')).toBe('FROM=parent\n')
    expect(existsSync(join(path, '.env.parent'))).toBe(true)
    expect(existsSync(join(path, '.env.root'))).toBe(true)
  }

  test('add with head copies from the current worktree, then the root', async () => {
    const {parent} = await repoWithParent()
    const res = await wt(parent, 'add', 'child', 'head')
    expect(res.code).toBe(0)
    expectParentThenRoot(res.stdout)
    expect(res.stderr).toContain('copied .env from the parent worktree')
    expect(res.stderr).toContain('copied .env.root from the root worktree')
  })

  test('add with a branch start-point copies from its worktree first', async () => {
    const {repo} = await repoWithParent()
    const res = await wt(repo, 'add', 'child', 'parent')
    expect(res.code).toBe(0)
    expectParentThenRoot(res.stdout)
  })

  test('copy globs prefer the base worktree too', async () => {
    const {repo} = await repoWithParent()
    wtConfig(repo, {copy: ['.env*']})
    const res = await wt(repo, 'add', 'child', 'parent')
    expect(res.code).toBe(0)
    expectParentThenRoot(res.stdout)
  })

  test('add of a branch held by the current worktree copies from it first', async () => {
    const {parent} = await repoWithParent()
    await git(parent, 'checkout', '-q', '-b', 'spinoff')
    const res = await wt(parent, 'add')
    expect(res.code).toBe(0)
    expectParentThenRoot(res.stdout)
  })

  test('add off the trunk ignores the worktree it is run from', async () => {
    const {parent} = await repoWithParent()
    const res = await wt(parent, 'add', 'child')
    expect(res.code).toBe(0)
    expect(readFileSync(join(res.stdout, '.env'), 'utf8')).toBe('FROM=root\n')
    expect(existsSync(join(res.stdout, '.env.parent'))).toBe(false)
  })

  test('copy globs replace the default .env copying', async () => {
    const repo = await makeRepo()
    writeFileSync(join(repo, '.env'), 'SECRET=1\n')
    mkdirSync(join(repo, '.vscode', 'nested'), {recursive: true})
    writeFileSync(join(repo, '.vscode', 'nested', 'settings.json'), '{}')
    mkdirSync(join(repo, 'config'))
    writeFileSync(join(repo, 'config', 'master.key'), 'key')
    wtConfig(repo, {copy: ['.vscode', '**/*.key']})

    const res = await wt(repo, 'add', 'feature')
    expect(res.code).toBe(0)
    const path = res.stdout
    expect(existsSync(join(path, '.vscode', 'nested', 'settings.json'))).toBe(
      true,
    )
    expect(readFileSync(join(path, 'config', 'master.key'), 'utf8')).toBe('key')
    expect(existsSync(join(path, '.env'))).toBe(false)
  })

  test('copy globs skip other worktrees and never overwrite tracked files', async () => {
    const repo = await makeRepo()
    wtConfig(repo, {copy: ['**/*.txt']})
    expect((await wt(repo, 'add', 'one')).code).toBe(0)
    writeFileSync(join(repo, 'file.txt'), 'changed in root\n')
    writeFileSync(join(repo, '.worktrees', 'one', 'only-in-one.txt'), '')

    const res = await wt(repo, 'add', 'two')
    expect(res.code).toBe(0)
    expect(readFileSync(join(res.stdout, 'file.txt'), 'utf8')).toBe('hello\n')
    expect(existsSync(join(res.stdout, 'only-in-one.txt'))).toBe(false)
    expect(existsSync(join(res.stdout, '.worktrees'))).toBe(false)
  })

  test('an empty copy list copies nothing', async () => {
    const repo = await makeRepo()
    writeFileSync(join(repo, '.env'), 'SECRET=1\n')
    wtConfig(repo, {copy: []})
    const res = await wt(repo, 'add', 'feature')
    expect(res.code).toBe(0)
    expect(existsSync(join(res.stdout, '.env'))).toBe(false)
  })

  test('postAdd runs in the new worktree without touching stdout', async () => {
    const repo = await makeRepo()
    wtConfig(repo, {
      postAdd: [
        'echo "$WT_BRANCH $WT_ROOT" > hook.txt',
        'pwd >> hook.txt && echo noisy',
      ],
    })
    const res = await wt(repo, 'add', 'feature')
    expect(res.code).toBe(0)
    const path = join(repo, '.worktrees', 'feature')
    expect(res.stdout).toBe(path)
    expect(res.stderr).toContain('noisy')
    const lines = readFileSync(join(path, 'hook.txt'), 'utf8')
      .trim()
      .split('\n')
    expect(lines).toEqual([`feature ${repo}`, realpathSync(path)])
  })

  test('a failing postAdd command stops the rest but keeps the worktree', async () => {
    const repo = await makeRepo()
    wtConfig(repo, {postAdd: ['exit 3', 'touch ran.txt']})
    const res = await wt(repo, 'add', 'feature')
    expect(res.code).toBe(0)
    expect(res.stdout).toBe(join(repo, '.worktrees', 'feature'))
    expect(res.stderr).toContain('exit 3')
    expect(existsSync(join(res.stdout, 'ran.txt'))).toBe(false)
  })

  // A fresh home dir holding `config` as ~/.config/treefort.json. Only these
  // tests swap HOME: with an unfamiliar HOME, macOS's xcrun git shim slows
  // every git call down noticeably.
  let homeCount = 0
  function userHome(
    config: object | ((home: string) => object),
  ): Record<string, string | undefined> {
    const home = join(scratch, `home${homeCount++}`)
    mkdirSync(join(home, '.config'), {recursive: true})
    const value = typeof config === 'function' ? config(home) : config
    writeFileSync(join(home, '.config', 'treefort.json'), JSON.stringify(value))
    return {...ENV, HOME: home, XDG_CONFIG_HOME: join(home, '.config')}
  }
  const wtWith = (env: Record<string, string | undefined>, cwd: string) =>
    run(['bun', MAIN, 'add', 'feature'], cwd, env)

  test('home config applies its defaults to every repo', async () => {
    const repo = await makeRepo()
    const env = userHome({postAdd: 'touch from-home.txt'})
    const res = await wtWith(env, repo)
    expect(res.code).toBe(0)
    expect(existsSync(join(res.stdout, 'from-home.txt'))).toBe(true)
  })

  test('home repos entries override the repo file per key', async () => {
    const repo = await makeRepo()
    const other = await makeRepo()
    writeFileSync(join(repo, 'a.key'), '')
    writeFileSync(join(repo, 'b.key'), '')
    wtConfig(repo, {copy: ['a.key'], postAdd: 'touch from-repo.txt'})
    const env = userHome({
      copy: [],
      postAdd: 'touch from-home.txt',
      repos: {
        [repo]: {postAdd: 'touch from-entry.txt'},
        [other]: {postAdd: 'touch wrong-repo.txt'},
      },
    })

    const res = await wtWith(env, repo)
    expect(res.code).toBe(0)
    const path = res.stdout
    // copy: the repo file beats the home default; no entry overrides it.
    expect(existsSync(join(path, 'a.key'))).toBe(true)
    expect(existsSync(join(path, 'b.key'))).toBe(false)
    // postAdd: the repos entry beats both the repo file and the home default.
    expect(existsSync(join(path, 'from-entry.txt'))).toBe(true)
    expect(existsSync(join(path, 'from-repo.txt'))).toBe(false)
    expect(existsSync(join(path, 'from-home.txt'))).toBe(false)
    expect(existsSync(join(path, 'wrong-repo.txt'))).toBe(false)
  })

  test('repos keys may start with ~/', async () => {
    const repo = await makeRepo()
    const env = userHome((home) => ({
      repos: {[`~/${relative(home, repo)}`]: {postAdd: 'touch hit.txt'}},
    }))
    const res = await wtWith(env, repo)
    expect(res.code).toBe(0)
    expect(existsSync(join(res.stdout, 'hit.txt'))).toBe(true)
  })

  test('an invalid home config reports the bad repos key', async () => {
    const repo = await makeRepo()
    const env = userHome({repos: {[repo]: {copy: 5}}})
    const res = await wtWith(env, repo)
    expect(res.code).toBe(1)
    expect(res.stderr).toContain(`repos.${repo}.copy`)
  })

  test('an invalid config fails before creating anything', async () => {
    const repo = await makeRepo()
    wtConfig(repo, {postAdd: [1]})
    const res = await wt(repo, 'add', 'feature')
    expect(res.code).toBe(1)
    expect(res.stdout).toBe('')
    expect(res.stderr).toContain('postAdd')
    expect(await branchExistsIn(repo, 'feature')).toBe(false)
  })
})

async function branchExistsIn(repo: string, branch: string): Promise<boolean> {
  return (await git(repo, 'rev-parse', '--verify', '-q', branch)).code === 0
}
