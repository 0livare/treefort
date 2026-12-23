import {afterAll, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {isStray, type Worktree} from './git'

const root = mkdtempSync(join(tmpdir(), 'wt-git-test-'))
afterAll(() => rmSync(root, {recursive: true, force: true}))

const worktree = (path: string, isMain = false): Worktree => ({
  path,
  branch: 'x',
  head: 'abc123',
  isMain,
  isBare: false,
  isCurrent: false,
})

const existing = (rel: string): Worktree => {
  const path = join(root, rel)
  mkdirSync(path, {recursive: true})
  return worktree(path)
}

test('worktrees in either worktrees dir, and the root, are not stray', () => {
  expect(isStray(root, worktree(root, true))).toBe(false)
  expect(isStray(root, existing('.worktrees/feat/x'))).toBe(false)
  expect(isStray(root, existing('.claude/worktrees/y'))).toBe(false)
})

test('a worktree outside the worktrees dirs is stray', () => {
  expect(isStray(root, existing('elsewhere'))).toBe(true)
  expect(isStray(root, existing('.worktrees-other/x'))).toBe(true)
})

test('a worktree whose directory is gone is stray', () => {
  expect(isStray(root, worktree(join(root, '.worktrees/gone')))).toBe(true)
})
