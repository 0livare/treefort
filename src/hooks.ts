import chalk from './chalk'
import {printError, say} from './helpers'

// Run the configured postAdd commands, in order, inside the new worktree.
// Each goes through `sh -c` so pipes and `&&` work. The command's stdout is
// sent to stderr: stdout is reserved for the path the shell wrapper cd's into.
// Stops at the first failure; the worktree itself is kept either way.
export async function runPostAdd(
  commands: string[],
  ctx: {path: string; root: string; branch: string},
): Promise<boolean> {
  const env = {
    ...process.env,
    WT_PATH: ctx.path,
    WT_ROOT: ctx.root,
    WT_BRANCH: ctx.branch,
  }
  for (const command of commands) {
    say(chalk.dim(`  $ ${command}`))
    let code: number
    try {
      const proc = Bun.spawn(['sh', '-c', command], {
        cwd: ctx.path,
        env,
        stdin: 'inherit',
        stdout: 2,
        stderr: 'inherit',
      })
      code = await proc.exited
    } catch (e) {
      printError(`postAdd: ${e instanceof Error ? e.message : e}`)
      return false
    }
    if (code !== 0) {
      printError(`postAdd command failed (exit ${code}): ${command}`)
      return false
    }
  }
  return true
}
