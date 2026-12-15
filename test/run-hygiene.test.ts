import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  isAlive,
  leftovers,
  OWNER_FILE,
  onProcessExit,
  PREFIX,
  runExitTasks,
  sweepStaleRoots,
} from './support/run-hygiene.ts'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function base(): string {
  const dir = mkdtempSync(join(tmpdir(), `${PREFIX}hygiene-`))
  made.push(dir)
  return dir
}

function root(parent: string, name: string, owner?: string): string {
  const dir = join(parent, name)
  mkdirSync(dir)
  if (owner !== undefined) writeFileSync(join(dir, OWNER_FILE), owner)
  return dir
}

describe('run hygiene (the global setup that keeps test runs from leaving temp folders)', () => {
  test('the run points os.tmpdir() at its own root, so every test folder is inside it', () => {
    expect(tmpdir()).toMatch(new RegExp(`${PREFIX}run-`))
  })

  test('isAlive: this process is alive; impossible ids are not', () => {
    expect(isAlive(process.pid)).toBe(true)
    expect(isAlive(0)).toBe(false)
    expect(isAlive(-1)).toBe(false)
    expect(isAlive(Number.NaN)).toBe(false)
  })

  test('sweepStaleRoots removes roots of dead runs only, and nothing without the prefix', () => {
    const parent = base()
    root(parent, `${PREFIX}run-dead`, '111')
    root(parent, `${PREFIX}run-live`, '222')
    root(parent, `${PREFIX}other`, '111')
    root(parent, 'someone-else-run-x', '111')
    const removed = sweepStaleRoots(parent, PREFIX, (pid) => pid === 222)
    expect(removed).toEqual([`${PREFIX}run-dead`])
    expect(leftovers(parent).sort()).toEqual(
      [`${PREFIX}other`, `${PREFIX}run-live`, 'someone-else-run-x'].sort(),
    )
  })

  test('a root without an owner file is kept while young and removed once a day old', () => {
    const parent = base()
    root(parent, `${PREFIX}run-young`)
    const old = root(parent, `${PREFIX}run-old`)
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000)
    utimesSync(old, dayAgo, dayAgo)
    expect(sweepStaleRoots(parent, PREFIX, () => true)).toEqual([`${PREFIX}run-old`])
    expect(leftovers(parent)).toEqual([`${PREFIX}run-young`])
  })

  test('a missing folder sweeps nothing and lists no leftovers', () => {
    const missing = join(base(), 'missing')
    expect(sweepStaleRoots(missing, PREFIX)).toEqual([])
    expect(leftovers(missing)).toEqual([])
  })

  test('leftovers ignores the owner file and tool caches such as node-compile-cache', () => {
    const dir = root(base(), 'r', '1')
    mkdirSync(join(dir, 'node-compile-cache'))
    expect(leftovers(dir)).toEqual([])
    writeFileSync(join(dir, 'leak.txt'), 'x')
    expect(leftovers(dir)).toEqual(['leak.txt'])
  })

  test('onProcessExit runs each task once, keeps going past a failing one, and honours cancel', () => {
    const ran: string[] = []
    onProcessExit(() => {
      throw new Error('one cleanup failed')
    })
    onProcessExit(() => ran.push('kept'))
    const cancel = onProcessExit(() => ran.push('cancelled'))
    cancel()
    runExitTasks()
    runExitTasks()
    expect(ran).toEqual(['kept'])
  })
})
