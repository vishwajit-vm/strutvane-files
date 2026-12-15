// Throwaway Docker containers for integration tests (ADR-0006: Docker is local-only; nothing
// Docker-related is committed besides this helper). Containers bind to 127.0.0.1 on a random
// port, carry the label `strutvane-files-test=1` plus this suite's hygiene labels, and are
// force-removed in afterAll together with their anonymous volumes (`docker rm -fv`: postgres
// declares a data volume, and plain `rm -f` left it behind on every run). They are also removed
// on exit or a termination signal, and a killed run's containers are swept at the next start
// (`test/support/docker-hygiene.ts`).
//
// They do NOT run with `--rm`: a server that crashes during startup would vanish together with
// its logs, and the suite would only see "not ready" after the whole wait. Keeping the stopped
// container lets `waitFor` fail at once with the exit code and the last log lines; `stop()`
// (`docker rm -fv`) removes it either way.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import {
  containerLabels,
  removeContainer,
  sweepStaleContainers,
  trackContainer,
} from '../support/docker-hygiene.ts'

const run = promisify(execFile)

export interface Container {
  id: string
  host: string
  port: (containerPort: number) => Promise<number>
  /** `running`, or why not (`exited (code 255)`, `gone`, ...). Never throws. */
  state: () => Promise<string>
  /** The container's output (stdout and stderr), or only its last `lines` lines. Never throws. */
  logs: (lines?: number) => Promise<string>
  stop: () => Promise<void>
}

export async function startContainer(
  image: string,
  ports: number[],
  args: string[] = [],
  env: Record<string, string> = {},
  volumes: Record<string, string> = {},
): Promise<Container> {
  await sweepOnce()
  // Named, and tracked before `docker run`, so a run that fails half-way is still removed.
  const name = `strutvane-files-test-${process.pid}-${randomBytes(4).toString('hex')}`
  const untrack = trackContainer(name)
  const started = run('docker', [
    'run',
    '-d',
    '--name',
    name,
    '--label',
    'strutvane-files-test=1',
    ...containerLabels(),
    ...ports.flatMap((p) => ['-p', `127.0.0.1::${p}`]),
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    ...Object.entries(volumes).flatMap(([host, inside]) => ['-v', `${host}:${inside}:ro`]),
    image,
    ...args,
  ])
  const { stdout } = await started.catch(async (error: unknown) => {
    await removeContainer(name)
    untrack()
    throw error
  })
  const id = stdout.trim()
  return {
    id,
    host: '127.0.0.1',
    async port(containerPort) {
      const out = await run('docker', ['port', id, `${containerPort}/tcp`])
      const match = /:(\d+)\s*$/m.exec(out.stdout.trim().split('\n')[0] ?? '')
      if (!match?.[1]) throw new Error(`no mapped port for ${containerPort}`)
      return Number(match[1])
    },
    async state() {
      try {
        const out = await run('docker', [
          'inspect',
          '--format',
          '{{.State.Status}} {{.State.ExitCode}}',
          id,
        ])
        const [status = 'unknown', code = '?'] = out.stdout.trim().split(' ')
        return status === 'running' ? 'running' : `${status} (code ${code})`
      } catch {
        return 'gone'
      }
    },
    async logs(lines) {
      try {
        const out = await run(
          'docker',
          ['logs', '--tail', lines === undefined ? 'all' : String(lines), id],
          {
            maxBuffer: 32 * 1024 * 1024,
          },
        )
        return `${out.stdout}${out.stderr}`.trim()
      } catch (error) {
        return `(no logs: ${error instanceof Error ? error.message : String(error)})`
      }
    },
    async stop() {
      await removeContainer(id)
      untrack()
    },
  }
}

let swept: Promise<unknown> | undefined

/** Remove containers a killed run of this suite left behind, once per process. */
function sweepOnce(): Promise<unknown> {
  swept ??= sweepStaleContainers()
  return swept
}

/**
 * Poll until `check` resolves truthy, or fail after `timeoutMs` (the wait is always bounded).
 *
 * With `container`, the wait also stops as soon as the container is no longer running (a crash
 * at startup, a bad flag, an unreadable config file), and both failures carry the container's
 * state and last log lines, so CI says why the server never came up.
 */
export async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs = 60_000,
  container?: Container,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const failure = async (reason: string): Promise<Error> => {
    if (!container) return new Error(reason)
    // A crashing server often ends with a long stack dump (Go prints every goroutine), which
    // pushes the one line that explains the crash out of a plain tail. Show the error-looking
    // lines first, then the tail.
    const lines = (await container.logs()).split('\n')
    const errors = lines.filter((l) => /\b(error|fatal|panic|denied|fail(ed)?)\b/i.test(l))
    return new Error(
      `${reason}\n--- container error lines ---\n${errors.slice(0, 20).join('\n')}` +
        `\n--- last container output ---\n${lines.slice(-20).join('\n')}`,
    )
  }
  for (;;) {
    try {
      if (await check()) return
    } catch {
      // not ready yet
    }
    if (container) {
      const state = await container.state()
      if (state !== 'running')
        throw await failure(`container stopped while waiting for it to be ready: ${state}`)
    }
    if (Date.now() > deadline)
      throw await failure(`service did not become ready within ${timeoutMs} ms`)
    await new Promise((r) => setTimeout(r, 500))
  }
}
