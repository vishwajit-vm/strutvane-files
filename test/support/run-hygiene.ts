/**
 * Vitest global setup: nothing a test run creates in the temp folder may outlive the run.
 *
 * Why: developers' machines filled up with thousands of temp folders from Strutvane test runs
 * (tests that forgot to clean up, and runs killed half-way, whose cleanup never ran). The run
 * itself is therefore responsible, not each test alone:
 *
 * 1. Every run gets its own temp root (`<prefix>run-XXXXXX` in the OS temp folder) and points
 *    `TMPDIR`, `TMP` and `TEMP` at it before any test worker starts. `os.tmpdir()` in the tests,
 *    in the code under test and in child processes they spawn all lands inside that root.
 * 2. Teardown removes the root, whatever happened. If it still held anything, the run fails and
 *    names what leaked, so the leaking test gets fixed (this is the CI-checkable guard).
 * 3. A run that was killed (no teardown) leaves its root behind with its process id inside. The
 *    next run removes roots whose owner process is gone; roots of live runs are never touched.
 * 4. {@link onProcessExit} gives other global setups (Docker servers) a synchronous last-resort
 *    cleanup for `exit` and termination signals.
 *
 * Synced by hand between the Strutvane repos (only {@link PREFIX} differs). Wire it as the first
 * entry of `test.globalSetup` in vitest.config.ts.
 *
 * @module
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** This repo's temp prefix: every folder its tests create starts with it. */
export const PREFIX = 'sv-files-'

/** The file inside a run root that names the process owning it. */
export const OWNER_FILE = '.owner-pid'

/**
 * Caches that tools keep in the temp folder on purpose, not leaks: Node's module compile cache,
 * which TypeScript's `tsc` (Vitest's type-check run) and other CLIs enable in `os.tmpdir()`.
 * They are removed with the root like everything else; only the guard ignores them.
 */
export const TOOL_CACHES: ReadonlySet<string> = new Set(['node-compile-cache'])

/** A root without an owner file this old (ms) is abandoned (killed between create and write). */
const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000

const TEMP_KEYS = ['TMPDIR', 'TMP', 'TEMP'] as const

/**
 * Is a process with this id still running? `EPERM` means it exists but belongs to someone else.
 *
 * @example
 * isAlive(process.pid) // true
 */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Remove the run roots in `base` left by earlier runs of this repo that were killed before their
 * teardown. Only folders named `<prefix>run-*` are considered, and only when their owner process
 * is gone (or, without an owner file, when they are older than a day).
 *
 * @returns the names removed.
 * @example
 * sweepStaleRoots(tmpdir(), 'sv-health-') // ['sv-health-run-a1B2c3']
 */
export function sweepStaleRoots(
  base: string,
  prefix: string,
  alive: (pid: number) => boolean = isAlive,
  now: number = Date.now(),
): string[] {
  let names: string[]
  try {
    names = readdirSync(base)
  } catch {
    return []
  }
  const removed: string[] = []
  for (const name of names) {
    if (!name.startsWith(`${prefix}run-`)) continue
    const root = join(base, name)
    if (!isStale(root, alive, now)) continue
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      removed.push(name)
    } catch {
      // Still locked (Windows): the next run tries again.
    }
  }
  return removed
}

function isStale(root: string, alive: (pid: number) => boolean, now: number): boolean {
  let owner: string
  try {
    owner = readFileSync(join(root, OWNER_FILE), 'utf8')
  } catch {
    try {
      return now - statSync(root).mtimeMs > ORPHAN_AGE_MS
    } catch {
      return false
    }
  }
  return !alive(Number(owner.trim()))
}

/**
 * What a run root still holds, apart from its owner file and {@link TOOL_CACHES}: anything listed
 * is a leak.
 *
 * @example
 * leftovers(root) // ['sv-health-app-x1y2z3']
 */
export function leftovers(root: string): string[] {
  try {
    return readdirSync(root).filter((name) => name !== OWNER_FILE && !TOOL_CACHES.has(name))
  } catch {
    return []
  }
}

/** Synchronous tasks to run once when the process exits or is told to terminate. */
const exitTasks = new Set<() => void>()
let exitHooked = false

/**
 * Run `task` (synchronously, once) when the process exits or receives SIGINT, SIGTERM or SIGHUP,
 * unless it is cancelled first. For last-resort cleanup that must also happen when a run is
 * interrupted, such as removing Docker containers with `docker rm -fv`.
 *
 * @returns a function that cancels the task (call it after the normal cleanup ran).
 * @example
 * const cancel = onProcessExit(() => execFileSync('docker', ['rm', '-fv', name]))
 * // … normal teardown …
 * cancel()
 */
export function onProcessExit(task: () => void): () => void {
  exitTasks.add(task)
  if (!exitHooked) {
    exitHooked = true
    process.once('exit', runExitTasks)
    for (const [signal, code] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ] as const) {
      const onSignal = (): void => {
        runExitTasks()
        // Keep the default behaviour (terminate) unless someone else (Vitest) handles the signal.
        if (process.listenerCount(signal) === 1) {
          process.removeListener(signal, onSignal)
          process.exit(code)
        }
      }
      process.on(signal, onSignal)
    }
  }
  return () => {
    exitTasks.delete(task)
  }
}

/**
 * Run every registered exit task now, once each (they are forgotten afterwards). Called on exit
 * and on termination signals; exported for tests.
 */
export function runExitTasks(): void {
  for (const task of [...exitTasks]) {
    exitTasks.delete(task)
    try {
      task()
    } catch {
      // Best effort: one failing task must not stop the others.
    }
  }
}

/**
 * Create this run's temp root and point the temp variables at it; the returned teardown removes
 * it and fails the run if a test left anything inside.
 */
export default function setup(): () => void {
  const base = tmpdir()
  sweepStaleRoots(base, PREFIX)
  const root = mkdtempSync(join(base, `${PREFIX}run-`))
  writeFileSync(join(root, OWNER_FILE), String(process.pid))
  const saved = TEMP_KEYS.map((key) => [key, process.env[key]] as const)
  for (const key of TEMP_KEYS) process.env[key] = root
  const remove = (): void => {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
  const cancel = onProcessExit(remove)
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    const leaked = leftovers(root)
    cancel()
    remove()
    if (leaked.length > 0) {
      const shown = leaked.slice(0, 10).join(', ')
      const more = leaked.length > 10 ? ` and ${leaked.length - 10} more` : ''
      throw new Error(
        `The test run left ${leaked.length} item(s) in its temp folder: ${shown}${more}. ` +
          'They have been removed now, but every test must remove what it creates: use ' +
          'afterEach/afterAll or try/finally, and rmSync(dir, { recursive: true, force: true }).',
      )
    }
  }
}
