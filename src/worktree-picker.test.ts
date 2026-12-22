import {expect, test} from 'bun:test'
import type {Worktree} from './git'
import {
  currentWorktreeFirst,
  currentWorktreeLine,
  demoteRoot,
  pickerState,
  restorePickerState,
} from './worktree-picker'

const worktree = (path: string, isCurrent = false): Worktree => ({
  path,
  branch: path,
  head: 'abc123',
  isMain: path === 'root',
  isBare: false,
  isCurrent,
})

test('puts the current worktree first in picker results', () => {
  const worktrees = [
    worktree('recent'),
    worktree('current', true),
    worktree('older'),
  ]

  expect(currentWorktreeFirst(worktrees).map((w) => w.path)).toEqual([
    'current',
    'recent',
    'older',
  ])
})

test('preserves ranked picker results when none is current', () => {
  const worktrees = [worktree('root'), worktree('feature')]

  expect(currentWorktreeFirst(worktrees)).toBe(worktrees)
})

test('preserves ranked picker results when current is already first', () => {
  const worktrees = [worktree('current', true), worktree('feature')]

  expect(currentWorktreeFirst(worktrees)).toBe(worktrees)
})

const paths = (worktrees: Worktree[]) => worktrees.map((w) => w.path)

test('pushes a highly ranked root worktree down to fourth', () => {
  const worktrees = ['root', 'a', 'b', 'c', 'd'].map((p) => worktree(p))

  expect(paths(demoteRoot(worktrees))).toEqual(['a', 'b', 'c', 'root', 'd'])
})

test('puts root last in a list of exactly 3', () => {
  const worktrees = ['root', 'a', 'b'].map((p) => worktree(p))

  expect(paths(demoteRoot(worktrees))).toEqual(['a', 'b', 'root'])
})

test('leaves a root that already ranks below the top 3 in place', () => {
  const worktrees = ['a', 'b', 'c', 'd', 'root'].map((p) => worktree(p))

  expect(demoteRoot(worktrees)).toBe(worktrees)
})

test('leaves root alone when there are fewer than 3 worktrees', () => {
  const worktrees = ['root', 'a'].map((p) => worktree(p))

  expect(demoteRoot(worktrees)).toBe(worktrees)
})

test('names the current worktree', () => {
  const line = currentWorktreeLine(worktree('feature', true))

  expect(Bun.stripANSI(line)).toBe('  (current: feature)')
})

test('hands off a left-out worktree as the first option', () => {
  const current = worktree('current', true)
  const state = pickerState([worktree('b'), worktree('a')], 1, current)

  const restored = restorePickerState(
    [worktree('a'), worktree('b'), current],
    state,
  )

  expect(paths(restored.worktrees)).toEqual(['current', 'b', 'a'])
  expect(restored.initialIndex).toBe(2)
})

test('restores shared option order and selection in another picker', () => {
  const original = [
    worktree('feature-c'),
    worktree('root'),
    worktree('feature-a'),
    worktree('feature-b'),
  ]
  const state = pickerState(original, 2)
  const available = [
    worktree('feature-a'),
    worktree('feature-b'),
    worktree('feature-c'),
  ]

  const restored = restorePickerState(available, state)

  expect(restored.worktrees.map((w) => w.path)).toEqual([
    'feature-c',
    'feature-a',
    'feature-b',
  ])
  expect(restored.initialIndex).toBe(1)
})

test('appends options absent from the previous picker without reordering them', () => {
  const state = {
    order: ['feature-b', 'feature-a'],
    selectedPath: 'feature-b',
  }
  const available = [
    worktree('root'),
    worktree('feature-a'),
    worktree('new'),
    worktree('feature-b'),
  ]

  const restored = restorePickerState(available, state)

  expect(restored.worktrees.map((w) => w.path)).toEqual([
    'feature-b',
    'feature-a',
    'root',
    'new',
  ])
  expect(restored.initialIndex).toBe(0)
})
