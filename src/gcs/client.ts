/**
 * Building a Google Cloud Storage client from plain configuration (the values the installer puts
 * in `.env`).
 *
 * @module
 */
import { Storage, type StorageOptions } from '@google-cloud/storage'
import { looksLikeKeyMaterial } from '../key-material.ts'

/** GCS connection settings. With none of them set, Application Default Credentials are used. */
export interface GcsClientConfig {
  /** `GOOGLE_CLOUD_PROJECT`. Optional: ADC and key files name their project. */
  readonly projectId?: string
  /**
   * Path to a service-account key file (`GOOGLE_APPLICATION_CREDENTIALS`). A fallback for hosts
   * without workload identity: prefer ADC, where no long-lived key exists to leak. Only a path is
   * accepted, never the key's JSON, so the key can't end up in config, `.env` or logs.
   */
  readonly keyFilename?: string
  /**
   * A custom API endpoint: an emulator such as `http://127.0.0.1:4443` (fake-gcs-server), or a
   * Private Service Connect / regional endpoint on `*.googleapis.com`. Plain `http` only on a
   * loopback host; another https host only with `allowCustomEndpoint`. For an emulator, pass an
   * `authClient` with a static token so no real credential is sent to it.
   */
  readonly apiEndpoint?: string
  /**
   * A ready auth client (google-auth-library `AuthClient` or `GoogleAuth`), for a credential
   * source ADC doesn't cover, or an emulator that needs no real credentials (the client always
   * authenticates, even against a custom endpoint). Never build one from a key in code.
   */
  readonly authClient?: StorageOptions['authClient']
  /**
   * Accept an https `apiEndpoint` outside `*.googleapis.com` (a proxy you run). Off by default:
   * the client sends an OAuth token to the endpoint with every request.
   */
  readonly allowCustomEndpoint?: boolean
  /** Per-request timeout in ms. Default 60 000. */
  readonly timeoutMs?: number
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

const KEY_IS_NOT_A_PATH =
  'must be the path to a service-account key file, not the key itself (raw or base64): store the file outside the project and point GOOGLE_APPLICATION_CREDENTIALS at it, or use workload identity and set nothing'

/**
 * Create a `Storage` client suited to `GcsDisk`:
 * - the client's own retries are off (the disk retries with backoff and jitter, then answers
 *   `STORAGE_UNAVAILABLE`), so attempts don't multiply;
 * - ADC first, a key file path as the fallback; key material (raw JSON or base64) is refused,
 *   in `keyFilename` and in `GOOGLE_APPLICATION_CREDENTIALS`, so it never reaches an error text;
 * - the client sends an OAuth token with every request, so an endpoint must be Google's
 *   (`*.googleapis.com`, which covers Private Service Connect and regional endpoints) or a
 *   loopback emulator. Any other host needs `allowCustomEndpoint: true`, a deliberate choice;
 * - `STORAGE_EMULATOR_HOST`, which the Google client obeys over `apiEndpoint`, must pass the
 *   same check, so a stray development value can't redirect production traffic.
 *
 * @throws TypeError for key material where a path belongs, or an endpoint that isn't allowed
 * @example
 * const client = createGcsClient({ projectId: env.GOOGLE_CLOUD_PROJECT })
 * const disk = new GcsDisk({ bucket: env.GOOGLE_CLOUD_STORAGE_BUCKET, client })
 */
export function createGcsClient(config: GcsClientConfig = {}): Storage {
  const keyFilename = config.keyFilename
  if (keyFilename !== undefined && looksLikeKeyMaterial(keyFilename))
    throw new TypeError(`keyFilename ${KEY_IS_NOT_A_PATH}`)
  const adcPath = process.env['GOOGLE_APPLICATION_CREDENTIALS']
  if (keyFilename === undefined && adcPath !== undefined && looksLikeKeyMaterial(adcPath))
    throw new TypeError(`GOOGLE_APPLICATION_CREDENTIALS ${KEY_IS_NOT_A_PATH}`)
  const custom = config.allowCustomEndpoint === true
  if (config.apiEndpoint !== undefined) assertEndpoint('apiEndpoint', config.apiEndpoint, custom)
  const emulator = process.env['STORAGE_EMULATOR_HOST']
  if (emulator !== undefined && emulator !== '')
    assertEndpoint('STORAGE_EMULATOR_HOST', emulator, custom)
  return new Storage({
    ...(config.projectId ? { projectId: config.projectId } : {}),
    ...(keyFilename ? { keyFilename } : {}),
    ...(config.apiEndpoint ? { apiEndpoint: config.apiEndpoint } : {}),
    ...(config.authClient ? { authClient: config.authClient } : {}),
    timeout: config.timeoutMs ?? 60_000,
    retryOptions: { autoRetry: false, maxRetries: 0 },
  })
}

/**
 * An endpoint must be https on a Google API host, or http on a loopback host (an emulator), or
 * any https host with the explicit opt-in. Exported for the config reader's tests.
 */
export function assertEndpoint(setting: string, value: string, allowCustom = false): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new TypeError(`${setting} must be a URL`)
  }
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return
  if (url.protocol !== 'https:')
    throw new TypeError(
      `${setting} must use https (plain http is allowed only for a localhost emulator)`,
    )
  const host = url.hostname.toLowerCase()
  if (allowCustom || host === 'googleapis.com' || host.endsWith('.googleapis.com')) return
  throw new TypeError(
    `${setting} "${host}" is not a Google API host: the client sends an OAuth token to it with every request. Use *.googleapis.com, or set allowCustomEndpoint: true if this host is yours`,
  )
}
