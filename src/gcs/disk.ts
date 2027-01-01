/**
 * A Google Cloud Storage `StorageDisk`.
 *
 * Design choices, and why:
 * - **No key by default.** `createGcsClient` uses Application Default Credentials (workload
 *   identity on GKE / Cloud Run, the attached service account on Compute Engine, `gcloud auth
 *   application-default login` on a laptop). A service-account key file is the fallback, named by
 *   path only; the key itself never enters config, code or logs. Signed URLs then come from the
 *   IAM `signBlob` API (the service account needs `iam.serviceAccountTokenCreator` on itself), or
 *   from the key file's private key.
 * - **Bodies are spooled to a temp file** and streamed to GCS from a fresh read stream on every
 *   attempt, so a retry never re-sends half a stream. The client checks a CRC32C of what it sent
 *   against what GCS stored, and deletes the object on a mismatch.
 * - **Private by default.** With uniform bucket-level access (Google's default, and the only safe
 *   setting here) there are no per-object ACLs, so visibility is metadata, as on S3: `url()`
 *   answers only for `public` files and only with `publicUrl` (a CDN, or a prefix made readable
 *   through an IAM condition). Private files are reached through short-lived V4 signed URLs
 *   (default 5 minutes, at most `maxExpirySeconds`, never more than V4's 7 days).
 * - **Uploads can't overwrite, and can't be larger than planned.** Upload URLs sign
 *   `x-goog-if-generation-match: 0` (create only) and `x-goog-content-length-range` pinned to the
 *   planned size, plus the content type and metadata headers. GCS refuses a request that differs
 *   (Google's documented behaviour; the emulator in the integration suite doesn't check it).
 * - **Moves are pinned to a generation:** the copy reads the version `stat` saw and the delete
 *   removes only that version, so a concurrent write to the source survives.
 * - **Reads are pinned to a generation.** `get()` reads the generation `stat` saw, so a concurrent
 *   overwrite can never splice two versions into one download.
 * - **Listing cursors are keys** (the next key to return), not provider page tokens, so the
 *   framework's `tenantDisk` can prefix and unprefix them and pagination works inside a tenant.
 * - **Failures:** throttling (429), 5xx and network errors are retried with backoff + jitter, then
 *   surface as `STORAGE_UNAVAILABLE` (503 + `Retry-After`). Missing objects are `NotFoundError`
 *   (404). The client's own retries are off (`createGcsClient`), so attempts don't multiply.
 *
 * Resumable (multi-part) direct uploads are not offered yet: direct uploads are a single signed
 * PUT (up to GCS's 5 TiB object limit). See the README.
 *
 * @module
 */
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Bucket, File, FileMetadata, Storage } from '@google-cloud/storage'
import type { FileBody, FileListPage, StoredFile } from '@strutvane/framework/contracts'
import { NotFoundError } from '@strutvane/framework/core'
import {
  type CopyingDisk,
  clampExpiry,
  type DirectUploadTarget,
  type FilesPutOptions,
  type FilesTemporaryUrlOptions,
  type PresigningDisk,
  type PresignUploadOptions,
  type SpoolAwareDisk,
} from '../disk.ts'
import { StorageUnavailableError } from '../errors.ts'
import { assertSafeKey, assertSafePrefix } from '../keys.ts'
import { type RetryOptions, statusOf, withRetry } from '../retry.ts'
import { type SpooledFile, spool } from '../spool.ts'
import { decodeMetadata, encodeMetadata, publicObjectUrl } from '../storage-metadata.ts'

const MiB = 1024 * 1024

/** V4 signed URLs live at most 7 days (Google's limit). */
export const GCS_MAX_SIGNED_URL_SECONDS = 604_800

/** Options for {@link GcsDisk}. */
export interface GcsDiskOptions {
  /** Disk name as configured. Default `"gcs"`. */
  readonly name?: string
  /** The bucket name (`GOOGLE_CLOUD_STORAGE_BUCKET`). */
  readonly bucket: string
  /** A configured client. See `createGcsClient`. */
  readonly client: Storage
  /** Optional root inside the bucket, e.g. `"app-prod"`. Keys are stored below it. */
  readonly root?: string
  /** Base URL for public files (a CDN), e.g. `https://cdn.example.com`. */
  readonly publicUrl?: string
  readonly retry?: RetryOptions
  /** Upper bound for signed URL lifetimes. Default 3600 (1 hour); at most 604 800 (7 days). */
  readonly maxExpirySeconds?: number
  /** Files above this size use a resumable upload session. Default 8 MiB. */
  readonly resumableThreshold?: number
  /** Parent directory for temp files. */
  readonly tempDir?: string
  /** Injected for tests. */
  readonly now?: () => Date
}

/** Most short pages one `list()` call reads before it gives up. */
const MAX_LIST_PAGES = 20

/** An object's generation, when GCS reported a usable one. */
function generationOf(meta: FileMetadata): number | undefined {
  const generation = Number(meta.generation)
  return Number.isSafeInteger(generation) && generation > 0 ? generation : undefined
}

/** Whether this disk could address `key` (the same rules as `assertSafeKey`). */
function isSafeKey(key: string): boolean {
  try {
    assertSafeKey(key)
    return true
  } catch {
    return false
  }
}

function isNotFound(error: unknown): boolean {
  return statusOf(error) === 404
}

/** GCS metadata values may be numbers or booleans; ours are always strings. */
function stringMetadata(
  raw: FileMetadata['metadata'] | undefined,
): Readonly<Record<string, string | undefined>> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw ?? {})) if (typeof v === 'string') out[k] = v
  return out
}

/** A Google Cloud Storage disk. See the module docs. */
export class GcsDisk implements SpoolAwareDisk, PresigningDisk, CopyingDisk {
  readonly name: string
  readonly bucket: string
  readonly #bucket: Bucket
  readonly #root: string
  readonly #maxExpiry: number
  readonly #options: GcsDiskOptions

  constructor(options: GcsDiskOptions) {
    if (!options.bucket) throw new TypeError('GcsDisk: bucket is required')
    if (options.root !== undefined) assertSafeKey(options.root)
    const maxExpiry = options.maxExpirySeconds ?? 3600
    if (!Number.isSafeInteger(maxExpiry) || maxExpiry < 1 || maxExpiry > GCS_MAX_SIGNED_URL_SECONDS)
      throw new RangeError(
        `GcsDisk: maxExpirySeconds must be 1 to ${GCS_MAX_SIGNED_URL_SECONDS} (V4 signed URLs last at most 7 days)`,
      )
    this.name = options.name ?? 'gcs'
    this.bucket = options.bucket
    this.#bucket = options.client.bucket(options.bucket)
    this.#root = options.root ? `${options.root}/` : ''
    this.#maxExpiry = maxExpiry
    this.#options = options
  }

  #key(key: string): string {
    assertSafeKey(key)
    return `${this.#root}${key}`
  }

  #retry<T>(operation: () => Promise<T>): Promise<T> {
    return withRetry(this.name, operation, this.#options.retry)
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date()
  }

  async put(key: string, body: FileBody, options: FilesPutOptions = {}): Promise<StoredFile> {
    this.#key(key) // validate before reading the body
    await using file = await spool(body, {
      ...(this.#options.tempDir === undefined ? {} : { tempDir: this.#options.tempDir }),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    // `return await`: the temp file must outlive the upload (disposal runs on return).
    return await this.putFile(key, file, options)
  }

  async putFile(
    key: string,
    file: SpooledFile,
    options: FilesPutOptions = {},
  ): Promise<StoredFile> {
    const target = this.#bucket.file(this.#key(key))
    const createdAt = this.#now().toISOString()
    const contentType = options.contentType ?? 'application/octet-stream'
    const visibility = options.visibility ?? 'private'
    const metadata = encodeMetadata({
      sha256: file.sha256,
      visibility,
      createdAt,
      ...(options.originalName === undefined ? {} : { originalName: options.originalName }),
      ...(options.metadata ? { user: options.metadata } : {}),
    })
    const resumable = file.size > (this.#options.resumableThreshold ?? 8 * MiB)
    await this.#retry(async () => {
      options.signal?.throwIfAborted()
      // A fresh read stream per attempt: a retry re-sends the whole file, never half a stream.
      const source = file.createReadStream()
      const sink = target.createWriteStream({
        resumable,
        contentType,
        validation: 'crc32c',
        metadata: {
          contentType,
          ...(options.contentDisposition ? { contentDisposition: options.contentDisposition } : {}),
          metadata,
        },
      })
      await pipeline(source, sink, ...(options.signal ? [{ signal: options.signal }] : []))
    })
    return {
      disk: this.name,
      key,
      size: file.size,
      contentType,
      sha256: file.sha256,
      visibility,
      createdAt,
      ...(options.originalName === undefined ? {} : { originalName: options.originalName }),
    }
  }

  async #metadata(fullKey: string): Promise<FileMetadata | undefined> {
    try {
      const [meta] = await this.#retry(() => this.#bucket.file(fullKey).getMetadata())
      return meta
    } catch (error) {
      if (isNotFound(error)) return undefined
      throw error
    }
  }

  async get(key: string): Promise<ReadableStream<Uint8Array>> {
    const fullKey = this.#key(key)
    const meta = await this.#metadata(fullKey)
    if (!meta) throw new NotFoundError('file')
    const generation = generationOf(meta)
    const stream = this.#bucket
      .file(fullKey, generation === undefined ? {} : { generation })
      .createReadStream()
    return Readable.toWeb(stream) as ReadableStream<Uint8Array>
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(key)) !== undefined
  }

  async stat(key: string): Promise<StoredFile | undefined> {
    const meta = await this.#metadata(this.#key(key))
    return meta ? this.#toStored(key, meta) : undefined
  }

  #toStored(key: string, meta: FileMetadata): StoredFile {
    const decoded = decodeMetadata(stringMetadata(meta.metadata))
    const size = Number(meta.size ?? 0)
    return {
      disk: this.name,
      key,
      size: Number.isSafeInteger(size) && size >= 0 ? size : 0,
      contentType: meta.contentType ?? 'application/octet-stream',
      sha256: decoded.sha256 ?? '',
      visibility: decoded.visibility ?? 'private',
      createdAt: decoded.createdAt ?? meta.timeCreated ?? this.#now().toISOString(),
      ...(decoded.originalName === undefined ? {} : { originalName: decoded.originalName }),
    }
  }

  async delete(key: string): Promise<void> {
    const target = this.#bucket.file(this.#key(key))
    try {
      await this.#retry(() => target.delete({ ignoreNotFound: true }))
    } catch (error) {
      if (!isNotFound(error)) throw error // deleting a missing file is not an error
    }
  }

  async list(
    prefix: string,
    options: { readonly cursor?: string; readonly limit?: number } = {},
  ): Promise<FileListPage> {
    assertSafePrefix(prefix)
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 1000)
    const cursor = options.cursor
    if (cursor !== undefined) {
      // The cursor is the next key to return. It must stay inside the listed prefix, so a
      // crafted cursor can only skip ahead within it, never start somewhere else.
      if (!cursor.startsWith(prefix)) throw new RangeError('invalid list cursor')
      assertSafeKey(cursor)
    }
    const keyOf = (f: File): string => f.name.slice(this.#root.length)
    const found: File[] = []
    let pageToken: string | undefined
    // GCS may return short pages; keep reading until there is one more item than asked for
    // (which becomes the next cursor) or the listing ends. Bounded, so a server that keeps
    // answering with empty pages and a token can't loop us forever; running out of pages is an
    // error, never a silently "complete" listing (cleanup jobs trust the last page).
    for (let page = 0; found.length <= limit; page++) {
      if (page === MAX_LIST_PAGES)
        throw new StorageUnavailableError(this.name, {
          cause: new Error(`listing returned ${MAX_LIST_PAGES} short pages without finishing`),
        })
      const [files, next] = await this.#retry(() =>
        this.#bucket.getFiles({
          prefix: `${this.#root}${prefix}`,
          autoPaginate: false,
          maxResults: limit + 1 - found.length,
          ...(cursor === undefined ? {} : { startOffset: `${this.#root}${cursor}` }),
          ...(pageToken === undefined ? {} : { pageToken }),
        }),
      )
      // Objects another tool wrote under unsafe names (`..`, control characters) are skipped: this
      // disk can't address them, and one as the cursor would stop paging.
      found.push(...files.filter((f) => keyOf(f) !== '' && isSafeKey(keyOf(f))))
      pageToken = (next as { pageToken?: string } | null)?.pageToken
      if (!pageToken) break
    }
    const items = found.slice(0, limit).map((f) => this.#toStored(keyOf(f), f.metadata))
    const after = found[limit]
    return {
      items,
      ...(after === undefined ? {} : { nextCursor: keyOf(after) }),
    }
  }

  async url(key: string): Promise<string> {
    const stat = await this.stat(key)
    if (!stat) throw new NotFoundError('file')
    if (stat.visibility !== 'public' || !this.#options.publicUrl)
      throw new Error(`"${key}" has no public URL on disk "${this.name}"`)
    return publicObjectUrl(this.#options.publicUrl, `${this.#root}${key}`)
  }

  async temporaryUrl(key: string, options: FilesTemporaryUrlOptions = {}): Promise<string> {
    const target = this.#bucket.file(this.#key(key))
    const expiresIn = clampExpiry(options.expiresInSeconds, this.#maxExpiry)
    // One clock reading: two could straddle a second and ask for 7 days + 1 s at the cap.
    const now = this.#now()
    const [url] = await this.#retry(() =>
      target.getSignedUrl({
        version: 'v4',
        action: 'read',
        accessibleAt: now,
        expires: now.getTime() + expiresIn * 1000,
        ...(options.contentDisposition ? { responseDisposition: options.contentDisposition } : {}),
        ...(options.contentType ? { responseType: options.contentType } : {}),
      }),
    )
    return url
  }

  async presignUpload(key: string, options: PresignUploadOptions): Promise<DirectUploadTarget> {
    const target = this.#bucket.file(this.#key(key))
    if (!Number.isSafeInteger(options.contentLength) || options.contentLength < 0)
      throw new RangeError('contentLength must be a whole number of bytes')
    const expiresIn = clampExpiry(options.expiresInSeconds, this.#maxExpiry)
    const now = this.#now()
    const metadata = encodeMetadata({
      visibility: options.visibility ?? 'private',
      createdAt: now.toISOString(),
      ...(options.originalName === undefined ? {} : { originalName: options.originalName }),
    })
    // Every header here is signed: GCS refuses an upload that leaves one out or changes it.
    // - if-generation-match 0: create only, so a client still holding the URL can't replace the
    //   object after the server verified and scanned it;
    // - content-length-range: exactly the planned size, no "small presign, huge upload".
    const extensionHeaders: Record<string, string> = {
      'x-goog-if-generation-match': '0',
      'x-goog-content-length-range': `${options.contentLength},${options.contentLength}`,
    }
    for (const [k, v] of Object.entries(metadata)) extensionHeaders[`x-goog-meta-${k}`] = v
    const [url] = await this.#retry(() =>
      target.getSignedUrl({
        version: 'v4',
        action: 'write',
        accessibleAt: now,
        expires: now.getTime() + expiresIn * 1000,
        contentType: options.contentType,
        extensionHeaders,
      }),
    )
    return {
      url,
      method: 'PUT',
      headers: { 'content-type': options.contentType, ...extensionHeaders },
      expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString(),
    }
  }

  async copy(from: string, to: string): Promise<StoredFile> {
    const source = this.#bucket.file(this.#key(from))
    const destination = this.#bucket.file(this.#key(to))
    try {
      // A server-side rewrite: metadata, type and disposition are copied with the bytes.
      await this.#retry(() => source.copy(destination))
    } catch (error) {
      if (isNotFound(error)) throw new NotFoundError('file', { cause: error })
      throw error
    }
    const copied = await this.stat(to)
    if (!copied) throw new NotFoundError('file')
    return copied
  }

  /**
   * Move `from` to `to`: a server-side copy of the generation read first, then a delete of
   * exactly that generation. If another writer replaces `from` in between, its new version is
   * kept (the delete's precondition fails and is ignored). A missing source is a not-found
   * error, even if `to` exists: the disk can't prove an earlier move put it there.
   *
   * Keys are this disk's own keys: a raw disk is not tenant-scoped, so pass keys the server built
   * (the framework's `tenantDisk` does not expose copy or move).
   */
  async move(from: string, to: string): Promise<StoredFile> {
    const fromKey = this.#key(from)
    const toKey = this.#key(to)
    const meta = await this.#metadata(fromKey)
    if (!meta) throw new NotFoundError('file')
    // Moving onto itself is a no-op; copy-then-delete would delete the file.
    if (fromKey === toKey) return this.#toStored(to, meta)
    const generation = generationOf(meta)
    const source = this.#bucket.file(fromKey, generation === undefined ? {} : { generation })
    try {
      await this.#retry(() => source.copy(this.#bucket.file(toKey)))
    } catch (error) {
      if (isNotFound(error)) throw new NotFoundError('file', { cause: error })
      throw error
    }
    try {
      await this.#retry(() =>
        source.delete({
          ignoreNotFound: true,
          ...(generation === undefined ? {} : { ifGenerationMatch: generation }),
        }),
      )
    } catch (error) {
      // 404: already gone; 412: replaced by a newer write, which must survive.
      const status = statusOf(error)
      if (status !== 404 && status !== 412) throw error
    }
    const moved = await this.stat(to)
    if (!moved) throw new NotFoundError('file')
    return moved
  }
}
