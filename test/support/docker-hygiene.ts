/**
 * Docker hygiene for this repo's test servers: a container the tests start never outlives the
 * run, and neither do its volumes.
 *
 * Why: database images declare `VOLUME`s, so every container gets anonymous volumes. `docker rm
 * -f` without `-v` keeps them, and a developer's machine collected hundreds of them (over 100 GB)
 * from test runs. So:
 *
 * - containers are always removed with `docker rm -fv` ({@link removeContainer});
 * - each one is labelled with this suite and the process that started it ({@link containerLabels}),
 *   and {@link trackContainer} removes it on exit or a termination signal if the normal cleanup
 *   never ran;
 * - {@link sweepStaleContainers} removes containers a killed run of this suite left behind: only
 *   ones carrying this suite's label whose starting process is gone. It never lists or touches
 *   any other container.
 *
 * @module
 */
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { isAlive, onProcessExit } from './run-hygiene.ts'

const run = promisify(execFile)

/** The label value that marks this suite's containers. */
export const SUITE = 'files'

const SUITE_LABEL = 'strutvane.test.suite'
const PID_LABEL = 'strutvane.test.pid'

/**
 * The `docker run` arguments that label a container as this suite's, started by this process.
 *
 * @example
 * ['run', '-d', ...containerLabels(), image]
 */
export function containerLabels(): string[] {
  return ['--label', `${SUITE_LABEL}=${SUITE}`, '--label', `${PID_LABEL}=${process.pid}`]
}

/** Remove a container and its anonymous volumes (`docker rm -fv`); never fails. */
export async function removeContainer(nameOrId: string): Promise<void> {
  try {
    await run('docker', ['rm', '-fv', nameOrId], { timeout: 120_000, windowsHide: true })
  } catch {
    // Already gone, or Docker is not answering: the next run's sweep removes it.
  }
}

/** {@link removeContainer}, synchronously (for exit handlers); never fails. */
export function removeContainerSync(nameOrId: string): void {
  try {
    execFileSync('docker', ['rm', '-fv', nameOrId], {
      stdio: 'ignore',
      timeout: 60_000,
      windowsHide: true,
    })
  } catch {
    // Already gone, or Docker is not answering: the next run's sweep removes it.
  }
}

/**
 * Make sure a container is removed even when the run is interrupted. Call right after `docker
 * run` (by name, so also when `docker run` itself failed half-way); call the returned function
 * after the normal cleanup removed it.
 *
 * @example
 * const untrack = trackContainer(name)
 * try { … } finally { await removeContainer(name); untrack() }
 */
export function trackContainer(nameOrId: string): () => void {
  return onProcessExit(() => removeContainerSync(nameOrId))
}

/**
 * Remove this suite's containers whose starting process is gone (a run that was killed before
 * its cleanup). Containers of live runs, and every container without this suite's label, are left
 * alone. Never fails.
 *
 * @returns the names removed.
 */
export async function sweepStaleContainers(
  alive: (pid: number) => boolean = isAlive,
): Promise<string[]> {
  let listing: string
  try {
    const { stdout } = await run(
      'docker',
      [
        'ps',
        '-a',
        '--filter',
        `label=${SUITE_LABEL}=${SUITE}`,
        '--format',
        `{{.Names}}\t{{.Label "${PID_LABEL}"}}`,
      ],
      { timeout: 60_000, windowsHide: true },
    )
    listing = stdout
  } catch {
    return []
  }
  const stale = staleContainers(listing, alive)
  await Promise.all(stale.map((name) => removeContainer(name)))
  return stale
}

/**
 * The names in a `docker ps` listing (`<name>\t<pid>` per line) whose pid is not alive.
 *
 * @example
 * staleContainers('a\t1\nb\t2\n', (pid) => pid === 2) // ['a']
 */
export function staleContainers(listing: string, alive: (pid: number) => boolean): string[] {
  return listing
    .split(/\r?\n/)
    .map((line) => line.trim().split('\t'))
    .filter(([name, pid]) => name !== undefined && name !== '' && !alive(Number(pid)))
    .map(([name]) => name ?? '')
}
