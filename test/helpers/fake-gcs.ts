// An in-memory GCS bucket behind a REAL Storage client: V4 URL signing runs the real library code
// offline (with a key pair generated for the test run, never committed), while every network
// call is answered from memory.
import { generateKeyPairSync } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { type Bucket, type File, type FileMetadata, Storage } from '@google-cloud/storage'

export const NOW: Date = new Date('2026-11-14T12:00:00.000Z')
export const CLIENT_EMAIL = 'disk-test@strutvane-test.iam.gserviceaccount.com'

// Generated per run: a throwaway service-account key for offline signing only.
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

export interface FakeObject {
  body: Buffer
  contentType?: string | undefined
  contentDisposition?: string | undefined
  metadata: Record<string, string>
  generation: number
  timeCreated: string
}

/** An error shaped like the library's `ApiError` (a numeric `code`). */
export const apiError = (code: number, message = `HTTP ${code}`): Error =>
  Object.assign(new Error(message), { name: 'ApiError', code })

export interface FakeGcs {
  client: Storage
  objects: Map<string, FakeObject>
  /** Errors thrown, in order, by the next network calls. */
  failures: unknown[]
  /** Network calls, in order. */
  calls: string[]
  /** The generation each read asked for. */
  reads: (number | string | undefined)[]
  /** The most items one listing page returns (GCS may return short pages). */
  pageSize: { value: number }
  /** Runs before each network call (e.g. to simulate a concurrent writer). */
  hooks: { before?: ((call: string) => void) | undefined }
}

interface WriteOptions {
  readonly contentType?: string
  readonly resumable?: boolean
  readonly metadata?: {
    readonly contentDisposition?: string
    readonly metadata?: Record<string, string>
  }
}

export function fakeGcs(): FakeGcs {
  const client = new Storage({
    projectId: 'strutvane-test',
    credentials: { client_email: CLIENT_EMAIL, private_key: PRIVATE_KEY },
  })
  const objects = new Map<string, FakeObject>()
  const failures: unknown[] = []
  const calls: string[] = []
  const reads: (number | string | undefined)[] = []
  const pageSize = { value: 1000 }
  let generation = 1
  const hooks: FakeGcs['hooks'] = {}
  const takeFailure = (call: string): void => {
    calls.push(call)
    hooks.before?.(call)
    const f = failures.shift()
    if (f) throw f
  }
  const metadataOf = (name: string, o: FakeObject): FileMetadata => ({
    name,
    size: String(o.body.length),
    ...(o.contentType ? { contentType: o.contentType } : {}),
    ...(o.contentDisposition ? { contentDisposition: o.contentDisposition } : {}),
    metadata: o.metadata,
    generation: String(o.generation),
    timeCreated: o.timeCreated,
  })

  const realBucketOf = (name: string): Bucket => Storage.prototype.bucket.call(client, name)

  Object.defineProperty(client, 'bucket', {
    value: (bucketName: string): Bucket => {
      const real = realBucketOf(bucketName)
      const bucket = Object.create(real) as Bucket
      const fileOf = (name: string, options: { generation?: number | string } = {}): File => {
        const realFile = real.file(name, options)
        const fake = Object.create(realFile) as File
        Object.assign(fake, {
          createWriteStream(opts: WriteOptions = {}) {
            const chunks: Buffer[] = []
            return new Writable({
              write(chunk: Buffer, _enc, done) {
                chunks.push(chunk)
                done()
              },
              final(done) {
                try {
                  takeFailure(opts.resumable ? 'upload:resumable' : 'upload')
                } catch (error) {
                  done(error as Error)
                  return
                }
                objects.set(name, {
                  body: Buffer.concat(chunks),
                  contentType: opts.contentType,
                  contentDisposition: opts.metadata?.contentDisposition,
                  metadata: { ...opts.metadata?.metadata },
                  generation: generation++,
                  timeCreated: NOW.toISOString(),
                })
                done()
              },
            })
          },
          createReadStream() {
            reads.push(options.generation)
            const o = objects.get(name)
            if (
              !o ||
              (options.generation !== undefined && o.generation !== Number(options.generation))
            ) {
              const stream = new Readable({ read() {} })
              queueMicrotask(() => stream.destroy(apiError(404)))
              return stream
            }
            return Readable.from([o.body])
          },
          async getMetadata() {
            takeFailure('getMetadata')
            const o = objects.get(name)
            if (!o) throw apiError(404)
            return [metadataOf(name, o), {}]
          },
          async delete(opts: { ignoreNotFound?: boolean; ifGenerationMatch?: number } = {}) {
            takeFailure('delete')
            const current = objects.get(name)
            if (
              current &&
              opts.ifGenerationMatch !== undefined &&
              current.generation !== opts.ifGenerationMatch
            )
              throw apiError(412, 'Precondition Failed')
            if (!objects.delete(name) && !opts.ignoreNotFound) throw apiError(404)
            return [{}]
          },
          async copy(destination: File) {
            takeFailure('copy')
            const o = objects.get(name)
            if (
              !o ||
              (options.generation !== undefined && o.generation !== Number(options.generation))
            )
              throw apiError(404)
            objects.set(destination.name, {
              ...o,
              metadata: { ...o.metadata },
              generation: generation++,
            })
            return [destination, {}]
          },
        })
        return fake
      }
      Object.defineProperty(bucket, 'file', { value: fileOf })
      Object.defineProperty(bucket, 'getFiles', {
        value: async (query: {
          prefix?: string
          maxResults?: number
          startOffset?: string
          pageToken?: string
        }) => {
          takeFailure('getFiles')
          const all = [...objects.keys()]
            .filter((k) => k.startsWith(query.prefix ?? ''))
            .filter((k) => query.startOffset === undefined || k >= query.startOffset)
            .sort()
          const start = query.pageToken ? Number(query.pageToken) : 0
          const size = Math.min(query.maxResults ?? 1000, pageSize.value)
          const files = all.slice(start, start + size).map((n) => {
            const f = fileOf(n)
            Object.defineProperty(f, 'metadata', {
              value: metadataOf(n, objects.get(n) as FakeObject),
            })
            return f
          })
          const next = start + size < all.length ? { pageToken: String(start + size) } : null
          return [files, next, {}]
        },
      })
      return bucket
    },
  })
  return { client, objects, failures, calls, reads, pageSize, hooks }
}
