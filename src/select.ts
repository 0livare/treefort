import chalk from './chalk'
import {printError} from './helpers'

const tty = process.stderr

// True when stdin can host a raw-mode prompt (i.e. we're on a terminal).
export const isInteractive = () => process.stdin.isTTY === true

// Split a raw input chunk into individual key sequences, so batched arrow
// presses (e.g. '\x1b[B\x1b[B' arriving in one chunk) are all handled.
function splitKeys(chunk: string): string[] {
  const keys: string[] = []
  for (let i = 0; i < chunk.length; i++) {
    if (chunk[i] === '\x1b' && chunk[i + 1] === '[') {
      let end = i + 2
      while (end < chunk.length && !/[@-~]/.test(chunk[end])) end++
      keys.push(chunk.slice(i, end + 1))
      i = end
    } else {
      keys.push(chunk[i])
    }
  }
  return keys
}

export type BulkChoice = 'yes' | 'no' | 'each'

// Raw-mode yes/no/individually prompt on stderr. Enter = yes; esc/ctrl-c = no.
export async function confirmBulk(question: string): Promise<BulkChoice> {
  if (!isInteractive()) return 'no'

  tty.write(chalk.bold(`  ${question}`) + chalk.dim(' [Y/n/c(hoose)] '))

  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')

  return new Promise((resolve) => {
    const onKey = (key: string) => {
      let result: BulkChoice | null = null
      if (key === 'y' || key === 'Y' || key === '\r') result = 'yes'
      else if (key === 'n' || key === 'N') result = 'no'
      else if (key === 'c' || key === 'C') result = 'each'
      else if (key === '\x03' || key === '\x1b') result = 'no'
      if (result === null) return

      process.stdin.removeListener('data', onKey)
      process.stdin.setRawMode(false)
      process.stdin.pause()
      const shown = {
        yes: chalk.green('yes'),
        no: chalk.dim('no'),
        each: 'choose',
      }
      tty.write(`${shown[result]}\n`)
      resolve(result)
    }

    process.stdin.on('data', onKey)
  })
}

// Leave the terminal usable if we die mid-prompt (cursor shown, raw mode off).
const restoreTerminal = () => {
  if (process.stdin.isTTY) process.stdin.setRawMode(false)
  tty.write('\x1b[?25h')
}

export type SelectShortcut = {
  keys: string[]
  hint: string
  label: string
  run: (selectedIndex: number) => void | Promise<void>
}

export type SelectOptions<T> = {
  items: T[]
  label: (item: T) => string
  header?: string[] // full lines rendered above the list (caller styles them)
  hint?: string
  shortcuts?: SelectShortcut[]
  initialIndex?: number
  multiple?: boolean
  preselected?: boolean // multiple: start all checked; none checked = none
  emptyMessage?: string
}

export function resolveSelectedItems<T>(
  items: T[],
  selected: Set<number>,
  cursor: number,
): T[] {
  if (selected.size === 0) return [items[cursor]]
  return items.filter((_, index) => selected.has(index))
}

// Raw-mode arrow-key list picker. Renders to stderr so it works even when the
// zsh wrapper is capturing stdout via $(). Returns the chosen item(s), or null
// on cancel / empty list.
export function select<T>(
  opts: SelectOptions<T> & {multiple: true},
): Promise<T[] | null>
export function select<T>(
  opts: SelectOptions<T> & {multiple?: false},
): Promise<T | null>
export async function select<T>(
  opts: SelectOptions<T>,
): Promise<T | T[] | null> {
  const {items, label} = opts
  const header = opts.header ?? []
  const shortcuts = opts.shortcuts ?? []
  const hint = [
    opts.hint ??
      (opts.multiple
        ? '↑↓  navigate   space  toggle   ⏎  confirm   esc  cancel'
        : '↑↓  navigate   ⏎  confirm   esc  cancel'),
    ...shortcuts.map((shortcut) => `${shortcut.hint}  ${shortcut.label}`),
  ].join('   ')

  if (items.length === 0) {
    tty.write(chalk.yellow(`  ${opts.emptyMessage ?? 'Nothing to select'}\n`))
    return null
  }

  if (!isInteractive()) {
    printError('interactive picker requires a terminal')
    process.exit(1)
  }

  let cursor = opts.initialIndex ?? 0
  if (cursor < 0 || cursor >= items.length) cursor = 0
  const selected = new Set<number>(
    opts.preselected ? items.map((_, i) => i) : [],
  )

  const totalLines = header.length + items.length + 2 // + blank + hint

  const render = (first = false) => {
    if (!first) tty.write(`\x1b[${totalLines}A\x1b[J`)

    for (const line of header) tty.write(`${line}\n`)

    for (let i = 0; i < items.length; i++) {
      const text = label(items[i])
      const marker = opts.multiple ? `${selected.has(i) ? '●' : '○'}  ` : ''
      if (i === cursor) {
        tty.write(chalk.cyan(`  ❯  ${marker}${chalk.bold(text)}\n`))
      } else {
        tty.write(`     ${chalk.dim(`${marker}${text}`)}\n`)
      }
    }

    tty.write('\n')
    tty.write(chalk.dim(`  ${hint}\n`))
  }

  process.on('exit', restoreTerminal)
  tty.write('\x1b[?25l') // hide cursor
  render(true)

  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')

  return new Promise((resolve, reject) => {
    let done = false

    const cleanup = () => {
      done = true
      process.stdin.removeListener('data', onData)
      process.removeListener('exit', restoreTerminal)
      process.stdin.setRawMode(false)
      process.stdin.pause()
      tty.write(`\x1b[${totalLines}A\x1b[J`)
      tty.write('\x1b[?25h') // show cursor
    }

    const onKey = (key: string) => {
      const shortcut = shortcuts.find((candidate) =>
        candidate.keys.includes(key),
      )
      if (shortcut) {
        cleanup()
        void Promise.resolve()
          .then(() => shortcut.run(cursor))
          .then(() => resolve(null), reject)
        return
      }

      switch (key) {
        case '\x1b[A': // up arrow
        case 'k':
          cursor = (cursor - 1 + items.length) % items.length
          render()
          break
        case '\x1b[B': // down arrow
        case 'j':
          cursor = (cursor + 1) % items.length
          render()
          break
        case ' ':
          if (!opts.multiple) break
          if (selected.has(cursor)) selected.delete(cursor)
          else selected.add(cursor)
          render()
          break
        case '\r': // enter
        case '\n':
          cleanup()
          resolve(
            opts.multiple
              ? opts.preselected
                ? items.filter((_, i) => selected.has(i))
                : resolveSelectedItems(items, selected, cursor)
              : items[cursor],
          )
          break
        case '\x03': // ctrl+c
        case '\x1b': // esc
        case 'q':
          cleanup()
          resolve(null)
          break
      }
    }

    const onData = (chunk: string) => {
      for (const key of splitKeys(chunk)) {
        if (done) return
        onKey(key)
      }
    }

    process.stdin.on('data', onData)
  })
}

// Raw-mode yes/no prompt on stderr. Enter = yes; esc/ctrl-c = no.
export async function confirm(question: string): Promise<boolean> {
  // Callers should pre-check isInteractive() to give a better error; this is
  // just a backstop so we never crash calling setRawMode off a terminal.
  if (!isInteractive()) return false

  tty.write(chalk.bold(`  ${question}`) + chalk.dim(' [Y/n] '))

  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')

  return new Promise((resolve) => {
    const onKey = (key: string) => {
      let result: boolean | null = null
      if (key === 'y' || key === 'Y') result = true
      else if (key === 'n' || key === 'N') result = false
      else if (key === '\r') result = true
      else if (key === '\x03' || key === '\x1b') result = false
      if (result === null) return

      process.stdin.removeListener('data', onKey)
      process.stdin.setRawMode(false)
      process.stdin.pause()
      tty.write(`${result ? chalk.green('yes') : chalk.dim('no')}\n`)
      resolve(result)
    }

    process.stdin.on('data', onKey)
  })
}
