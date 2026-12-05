/**
 * The file manager: one object that runs the whole upload lifecycle on top of any disks and any
 * record store (RFC-0002 §2–4).
 *
 * - {@link FileManager.store}: spool → inspect (type, size, image decode + strip) → dedupe →
 *   scan → quota → intent row → bytes → `pending`.
 * - {@link FileManager.commit} / {@link FileManager.replace} / {@link FileManager.detach}: attach
 *   files to a record inside the caller's transaction; detaching the last reference marks the
 *   file `deleted` (reference counting).
 * - {@link FileManager.createDirectUpload} / {@link FileManager.confirmDirectUpload}:
 *   presigned direct-to-cloud uploads with a server-side confirm step.
 * - {@link FileManager.createResumableUpload} → {@link FileManager.presignResumableParts} →
 *   {@link FileManager.completeResumableUpload}: resumable direct uploads for large files, on
 *   the provider's own multipart protocol (see "Resumable uploads" below).
 * - {@link FileManager.open} / {@link FileManager.temporaryUrl}: tenant-checked downloads.
 * - {@link FileManager.cleanup}: the orphan job (expired uploads, never-committed files, purges).
 *
 * **Quotas:** bytes are reserved against the tenant's quota and, when the upload names an
 * `ownerId`, the uploading user's quota, *before* any byte is accepted; both are released again
 * on every failure path and when the file is purged.
 *
 * **Resumable uploads** (RFC-0002 open question 1, decided): the provider's native multipart
 * protocol, not tus. The browser sends each part straight to S3 or Azure with a short-lived URL
 * for that one part, so the app server carries no bytes and keeps no chunk state; a dropped
 * connection costs one part, and `resumableUploadStatus` tells the client which parts to resend.
 * tus would route every byte through the app (or a tus server) and need its own chunk storage and
 * cleanup. The price: resumable uploads need a disk that implements `ResumableDisk` (the S3 and
 * Azure disks do; the framework's `local` disk does not). Limits: the declared size is checked
 * against the rules first, the part size is the server's choice, every part's size is checked
 * against the plan before completion (and signed into the URL on S3), and the completed object
 * then goes through exactly the confirm pipeline of a single direct upload.
 *
 * **Direct uploads land in staging.** The browser writes to `staging/<key>` (see `stagingKey`),
 * never to the final key. Confirming reads the staging object, checks it, and writes the final
 * object from the checked bytes with `Content-Type`, `Content-Disposition` and metadata the server
 * sets from the record. So headers and metadata a client adds to its PUT (a provider cannot sign
 * them all: Azure SAS signs none) never reach a served file, and nothing is reachable under the
 * final layout before it has passed every check. Visibility always comes from the record.
 *
 * **Commit binding.** A file is bound to the resource, the rules and (when given) the user it was
 * uploaded with. {@link FileManager.commit} attaches only a `pending` file whose resource and
 * rules match the field and whose owner is the committing user; a file that is already
 * `committed` is accepted again only for the same `(resource, recordId, field)` (a retry), and
 * everything else is answered 404 (or 422 for different rules), so ids cannot be replayed into
 * other records.
 *
 * **Dedupe** (opt-in) reuses stored *bytes* only: every upload gets its own record, with its own
 * name, owner and quota charge; the shared bytes are deleted with the last record that uses them.
 *
 * Every failure path leaves no half-saved state: bytes are deleted, quota is released, temp
 * files are removed, and anything a crash interrupts is found and finished by `cleanup`.
 *
 * @module
 */
import type {
  DomainEvent,
  FileBody,
  FileVisibility,
  Logger,
  StorageDisk,
} from '@strutvane/framework/contracts'
import {
  type Clock,
  NotFoundError,
  systemClock,
  uuidv7,
  ValidationError,
} from '@strutvane/framework/core'
import {
  type DirectUploadTarget,
  type FilesTemporaryUrlOptions,
  isPresigning,
  isResumable,
  putSpooled,
  type ResumableDisk,
  type UploadedPart,
} from './disk.ts'
import {
  FileInfectedError,
  fileIssue,
  ScanUnavailableError,
  UploadIncompleteError,
} from './errors.ts'
import type { ImageProcessor } from './image-processor.ts'
import { type InspectedUpload, inspectUpload } from './inspect.ts'
import {
  assertSafeSegment,
  contentDisposition,
  generateFileKey,
  sanitizeFileName,
  stagingKey,
} from './keys.ts'
import { isSafeInline } from './mime.ts'
import { assertOwnerId, type OwnerQuotaGuard, type QuotaGuard } from './quota.ts'
import type { FileRecord, FileRecordStore, FileStatus, ResumableSession } from './records.ts'
import { ensureResolved, type FileRules, type ResolvedRules, rulesFingerprint } from './rules.ts'
import {
  type ScanFailurePolicy,
  type ScanVerdict,
  scanWithPolicy,
  type VirusScanner,
} from './scan.ts'
import { formatSize } from './size.ts'
import { type SpooledFile, SpoolLimitError, spool } from './spool.ts'
import { checkSize, checkType } from './validate.ts'

/** Domain event types emitted by the manager. */
export type FileEventType =
  | 'files.stored'
  | 'files.committed'
  | 'files.infected'
  | 'files.deleted'
  | 'files.purged'

/** Payload of every file event. No file contents, no client file names (they may hold PII). */
export interface FileEventPayload {
  readonly fileId: string
  readonly disk: string
  readonly key: string
  readonly size: number
  readonly contentType: string
  /** Only for `files.infected`. */
  readonly signature?: string
}

/** A file domain event. */
export type FileEvent = DomainEvent<FileEventType, FileEventPayload>

/** Options for {@link createFileManager}. */
export interface FileManagerOptions {
  /** Disks by name. */
  readonly disks: Readonly<Record<string, StorageDisk>>
  /** Disk used when a call names none. */
  readonly defaultDisk: string
  readonly store: FileRecordStore
  /** Per-tenant quota. */
  readonly quota?: QuotaGuard
  /** Per-user quota, applied to uploads that name an `ownerId`. */
  readonly ownerQuota?: OwnerQuotaGuard
  /** Resumable upload settings. */
  readonly resumable?: ResumableOptions
  readonly scanner?: VirusScanner
  /** What to do when the scanner is down. Default `fail-closed`. */
  readonly scanPolicy?: ScanFailurePolicy
  /**
   * Image processor for decoding and stripping raster images. `'auto'` (default) loads the
   * `sharp` processor on first use if `sharp` is installed; without it, raster uploads fail
   * closed with a clear developer error. `false` disables image processing (raster images are
   * then refused unless a rule sets `image.stripMetadata: false`).
   */
  readonly imageProcessor?: ImageProcessor | 'auto' | false
  /** Parent directory for temp files. Default: the OS temp directory. */
  readonly tempDir?: string
  /**
   * Reuse the stored bytes of an identical, committed, private file of the same tenant on the
   * same disk instead of writing a copy. Default false. Only the bytes are shared: the upload
   * still gets its own record (its own name and owner) and is charged to the quotas in full.
   */
  readonly dedupe?: boolean
  readonly clock?: Clock
  /** Id generator. Default UUIDv7. */
  readonly id?: () => string
  readonly logger?: Logger
  /** Receives domain events (wire it to the core event bus). Errors are logged, never thrown. */
  readonly onEvent?: (event: FileEvent) => void | Promise<void>
}

type Path = readonly (string | number)[]

/** Settings for resumable uploads. */
export interface ResumableOptions {
  /**
   * Preferred part size in bytes. Default 8 MiB. Raised automatically to the disk's minimum and
   * to whatever keeps the part count within the disk's limit.
   */
  readonly partSize?: number
  /** Most part URLs one {@link FileManager.presignResumableParts} call signs. Default 100. */
  readonly maxPartsPerRequest?: number
}

/** Input for {@link FileManager.store}. */
export interface StoreInput {
  /** The bytes, or an already spooled file (the framework's `UploadedFile` temp file). */
  readonly body: FileBody | SpooledFile
  readonly tenantId: string | null
  /** Logical group for the key, e.g. `"invoices"`. */
  readonly resource: string
  readonly rules?: FileRules | ResolvedRules
  /** The client's file name: sanitised and kept for display only. */
  readonly clientName?: string
  readonly disk?: string
  /** Default `private`. */
  readonly visibility?: FileVisibility
  /** The uploading user (from your auth layer, never the client), for per-user quotas. */
  readonly ownerId?: string
  /** Where the file sits in the input, for validation issues. Default `[]`. */
  readonly path?: Path
  readonly signal?: AbortSignal
}

/** Input for {@link FileManager.commit} and {@link FileManager.replace}. */
export interface AttachInput {
  readonly tenantId: string | null
  readonly resource: string
  readonly recordId: string
  readonly field: string
  /** Files in display order. */
  readonly fileIds: readonly string[]
  /**
   * The rules of the field the files go into. Each file must have been uploaded with the same
   * rules (compared by `rulesFingerprint`), or the commit is refused with a 422
   * `file_rules_mismatch` issue. Default: the default rules, as for an upload without rules.
   */
  readonly rules?: FileRules | ResolvedRules
  /**
   * The user saving the record (from your auth layer, never the client). A file uploaded with an
   * `ownerId` can only be committed by that same user; anyone else gets 404.
   */
  readonly ownerId?: string
  /** A store bound to the caller's transaction, so files commit with the record. */
  readonly store?: FileRecordStore
}

/** Input for {@link FileManager.createDirectUpload}. */
export interface DirectUploadInput {
  readonly tenantId: string | null
  readonly resource: string
  /** The type the client says it will upload. Verified against the bytes on confirm. */
  readonly contentType: string
  /** The exact size the client will upload. Signed (S3) and verified on confirm. */
  readonly size: number
  readonly rules?: FileRules | ResolvedRules
  readonly clientName?: string
  readonly disk?: string
  readonly visibility?: FileVisibility
  /** Upload URL lifetime. Default 300 seconds. */
  readonly expiresInSeconds?: number
  /** The uploading user (from your auth layer, never the client), for per-user quotas. */
  readonly ownerId?: string
  readonly path?: Path
}

/** What the client needs to run a resumable upload. */
export interface ResumableUpload {
  readonly fileId: string
  /** Bytes per part; every part except the last has exactly this size. */
  readonly partSize: number
  readonly partCount: number
}

/** Input for {@link FileManager.presignResumableParts}. */
export interface PresignPartsInput {
  readonly tenantId: string | null
  readonly fileId: string
  /** 1-based part numbers to sign (at most `maxPartsPerRequest`). */
  readonly partNumbers: readonly number[]
  /** URL lifetime. Default 300 seconds. */
  readonly expiresInSeconds?: number
}

/** One signed part URL. */
export interface PresignedPart {
  readonly partNumber: number
  /** Exact bytes this part must have. */
  readonly size: number
  readonly upload: DirectUploadTarget
}

/** Where a resumable upload stands, so a client can resume after a lost connection. */
export interface ResumableStatus {
  readonly fileId: string
  readonly partSize: number
  readonly partCount: number
  /** Parts the provider has, with the right size. */
  readonly uploadedParts: readonly number[]
  /** Parts still to send (or to send again: a part with the wrong size counts as missing). */
  readonly missingParts: readonly number[]
}

/** What the client needs to upload directly. */
export interface DirectUpload {
  readonly fileId: string
  readonly upload: DirectUploadTarget
}

/** Input for {@link FileManager.confirmDirectUpload}. */
export interface ConfirmInput {
  readonly tenantId: string | null
  readonly fileId: string
  /**
   * Optional. The upload is always checked against the rules stored when it was created; when
   * given, these must be the same rules (else 422 `file_rules_mismatch`), which catches a
   * confirm endpoint wired to the wrong field.
   */
  readonly rules?: FileRules | ResolvedRules
  readonly path?: Path
  readonly signal?: AbortSignal
}

/** Options for {@link FileManager.cleanup}. */
export interface CleanupOptions {
  /** Only this tenant; `undefined` = every tenant the store can see. */
  readonly tenantId?: string | null
  /** Unfinished uploads older than this are removed. Default 1 hour. */
  readonly uploadingTtlMs?: number
  /** Never-committed files older than this are removed. Default 24 hours. */
  readonly pendingTtlMs?: number
  /** Deleted and quarantined files are purged after this. Default 30 days. */
  readonly retentionMs?: number
  /** Rows per status per run. Default 100. */
  readonly limit?: number
}

/** What a cleanup run did. */
export interface CleanupReport {
  readonly removed: number
  /** Rows whose bytes could not be deleted; they are retried on the next run. */
  readonly failed: number
}

/** The file manager. See the module docs. */
export interface FileManager {
  store(input: StoreInput): Promise<FileRecord>
  commit(input: AttachInput): Promise<readonly FileRecord[]>
  replace(input: AttachInput): Promise<readonly FileRecord[]>
  detach(input: {
    readonly tenantId: string | null
    readonly resource: string
    readonly recordId: string
    readonly field?: string
    readonly store?: FileRecordStore
  }): Promise<readonly string[]>
  get(tenantId: string | null, fileId: string): Promise<FileRecord>
  open(
    tenantId: string | null,
    fileId: string,
  ): Promise<{
    readonly record: FileRecord
    readonly stream: ReadableStream<Uint8Array>
  }>
  temporaryUrl(
    tenantId: string | null,
    fileId: string,
    options?: { readonly expiresInSeconds?: number; readonly download?: boolean },
  ): Promise<string>
  /**
   * The permanent public URL of a file whose **record** says `public` (the disk's `url()`, e.g.
   * a CDN). Private, unconfirmed, quarantined or unknown files are 404: visibility is decided by
   * the record, never by anything stored with the object.
   */
  url(tenantId: string | null, fileId: string): Promise<string>
  createDirectUpload(input: DirectUploadInput): Promise<DirectUpload>
  confirmDirectUpload(input: ConfirmInput): Promise<FileRecord>
  /** Start a resumable upload (checks rules and quotas against the declared size). */
  createResumableUpload(input: DirectUploadInput): Promise<ResumableUpload>
  /** Signed URLs for some parts of a resumable upload. */
  presignResumableParts(input: PresignPartsInput): Promise<readonly PresignedPart[]>
  /** Which parts the provider has received so far. */
  resumableUploadStatus(tenantId: string | null, fileId: string): Promise<ResumableStatus>
  /**
   * Complete a resumable upload: verify every part against the plan, assemble the object, then
   * run the same checks as {@link FileManager.confirmDirectUpload}. Idempotent.
   */
  completeResumableUpload(input: ConfirmInput): Promise<FileRecord>
  /** Cancel a resumable upload: discard its parts, its row and its quota. */
  abortResumableUpload(tenantId: string | null, fileId: string): Promise<void>
  scanStored(tenantId: string | null, fileId: string): Promise<FileRecord>
  markScanned(tenantId: string | null, fileId: string, verdict: ScanVerdict): Promise<FileRecord>
  cleanup(options?: CleanupOptions): Promise<CleanupReport>
}

const SILENT: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child: () => SILENT,
  isLevelEnabled: () => false,
  flush: async () => {},
}

const HOUR = 3_600_000
const MiB = 1024 * 1024
/** An `updatedAt` that is older than any retention period. */
const EXPIRED = new Date(0).toISOString()
const SERVABLE_STATUS: ReadonlySet<FileStatus> = new Set(['pending', 'committed'])

function isSpooled(body: FileBody | SpooledFile): body is SpooledFile {
  return typeof body === 'object' && body !== null && 'sha256' in body && 'path' in body
}

function errorFields(error: unknown): Readonly<Record<string, unknown>> {
  return error instanceof Error ? { err: { name: error.name, message: error.message } } : {}
}

/** Create a {@link FileManager}. */
export function createFileManager(options: FileManagerOptions): FileManager {
  const clock = options.clock ?? systemClock
  const newId = options.id ?? uuidv7
  const log = (options.logger ?? SILENT).child({ module: 'files' })
  const scanPolicy = options.scanPolicy ?? 'fail-closed'
  const baseStore = options.store
  const nowIso = (): string => new Date(clock.now()).toISOString()
  if (!options.disks[options.defaultDisk])
    throw new RangeError(`defaultDisk "${options.defaultDisk}" is not among the configured disks`)

  let processor: Promise<ImageProcessor | undefined> | undefined
  const imageProcessor = (): Promise<ImageProcessor | undefined> => {
    const configured = options.imageProcessor ?? 'auto'
    if (configured === false) return Promise.resolve(undefined)
    if (configured !== 'auto') return Promise.resolve(configured)
    processor ??= import('./images/sharp-processor.ts').then(
      (m) => m.createSharpImageProcessor(),
      () => undefined, // sharp not installed: inspection fails closed for raster images
    )
    return processor
  }

  const diskFor = (name: string | undefined): StorageDisk => {
    const disk = options.disks[name ?? options.defaultDisk]
    if (!disk) throw new RangeError(`Unknown disk "${name}"`)
    return disk
  }

  const emit = async (
    type: FileEventType,
    record: FileRecord,
    extra: { signature?: string } = {},
  ) => {
    if (!options.onEvent) return
    const event: FileEvent = {
      id: newId(),
      type,
      version: 1,
      occurredAt: nowIso(),
      idempotencyKey: `${type}:${record.id}`,
      ...(record.tenantId === null ? {} : { tenantId: record.tenantId }),
      payload: {
        fileId: record.id,
        disk: record.disk,
        key: record.key,
        size: record.size,
        contentType: record.contentType,
        ...(extra.signature === undefined ? {} : { signature: extra.signature }),
      },
    }
    try {
      await options.onEvent(event)
    } catch (error) {
      log.error('file event handler failed', { type, fileId: record.id, ...errorFields(error) })
    }
  }

  /** Discard a resumable upload's provider-side parts (best effort; they also expire). */
  const abortParts = async (record: FileRecord): Promise<void> => {
    const disk = options.disks[record.disk]
    if (!record.upload || !disk || !isResumable(disk)) return
    try {
      await disk.abortMultipartUpload(stagingKey(record.key), record.upload.id)
    } catch (error) {
      log.warn('could not abort a resumable upload; the provider expires it', {
        fileId: record.id,
        ...errorFields(error),
      })
    }
  }

  /** Whether another row (dedupe) still uses this row's bytes, which then must stay. */
  const bytesShared = async (record: FileRecord): Promise<boolean> =>
    (await baseStore.listByKey(record.tenantId, record.disk, record.key)).some(
      (row) => row.id !== record.id,
    )

  /**
   * Delete a row's bytes: the final object unless another row shares it, and, for a direct
   * upload, its staging object.
   */
  const deleteBytes = async (record: FileRecord, staging: boolean): Promise<void> => {
    const disk = diskFor(record.disk)
    if (!(await bytesShared(record))) await disk.delete(record.key)
    if (staging) await disk.delete(stagingKey(record.key))
  }

  /** Best-effort removal of bytes + row + quota after a failed upload. */
  const rollback = async (
    record: FileRecord,
    releaseQuota: () => Promise<void>,
    staging: boolean,
  ): Promise<void> => {
    await abortParts(record)
    try {
      await deleteBytes(record, staging)
      await baseStore.remove(record.tenantId, record.id)
      await releaseQuota()
    } catch (error) {
      // The row stays `uploading`; the cleanup job finishes the job (and releases the quota).
      log.warn('rollback after failed upload incomplete; cleanup will retry', {
        fileId: record.id,
        ...errorFields(error),
      })
    }
  }

  const servable = async (tenantId: string | null, fileId: string): Promise<FileRecord> => {
    const record = await baseStore.get(tenantId, fileId)
    if (
      !record ||
      !SERVABLE_STATUS.has(record.status) ||
      (record.scanStatus !== 'clean' && record.scanStatus !== 'not-scanned')
    )
      throw new NotFoundError('file')
    return record
  }

  const inspect = async (
    file: SpooledFile,
    rules: ResolvedRules,
    path: Path,
  ): Promise<InspectedUpload> =>
    inspectUpload(file, rules, {
      path,
      imageProcessor: await imageProcessor(),
      ...(options.tempDir === undefined ? {} : { tempDir: options.tempDir }),
    })

  const scan = (file: SpooledFile, signal: AbortSignal | undefined) =>
    scanWithPolicy(options.scanner, () => file.stream(), scanPolicy, signal ? { signal } : {})

  /**
   * Everything stored with an object comes from the record: type, visibility, name, and a
   * `Content-Disposition` that is `inline` only for {@link isSafeInline} types and `attachment`
   * for everything else, so a provider serving the object directly (a CDN, a public bucket)
   * never renders other content in the browser.
   */
  const putOptions = (record: Pick<FileRecord, 'contentType' | 'visibility' | 'originalName'>) => ({
    contentType: record.contentType,
    visibility: record.visibility,
    originalName: record.originalName,
    contentDisposition: contentDisposition(
      isSafeInline(record.contentType) ? 'inline' : 'attachment',
      record.originalName,
    ),
  })

  /** The rules a direct upload was created with; missing or unreadable rules fail closed. */
  const storedRules = (
    record: FileRecord,
    supplied: FileRules | ResolvedRules | undefined,
    path: Path,
  ): ResolvedRules => {
    if (!record.rules || rulesFingerprint(record.rules) !== record.rulesFingerprint)
      throw new NotFoundError('file')
    if (supplied !== undefined && rulesFingerprint(supplied) !== record.rulesFingerprint)
      throw new ValidationError([fileIssue('file_rules_mismatch', path)])
    return ensureResolved(record.rules)
  }

  /**
   * Reserve bytes against the tenant quota and, with an owner, the owner's quota. All or nothing:
   * if the owner's quota refuses, the tenant reservation is given back before the error surfaces.
   */
  const reserve = async (
    tenantId: string | null,
    ownerId: string | undefined,
    bytes: number,
  ): Promise<() => Promise<void>> => {
    const releaseTenant = options.quota
      ? await options.quota.reserve(tenantId, bytes)
      : async () => {}
    if (ownerId === undefined || !options.ownerQuota) return releaseTenant
    let releaseOwner: () => Promise<void>
    try {
      releaseOwner = await options.ownerQuota.reserve(tenantId, ownerId, bytes)
    } catch (error) {
      await releaseTenant()
      throw error
    }
    return async () => {
      await releaseTenant()
      await releaseOwner()
    }
  }

  const releaseBytes = async (
    tenantId: string | null,
    ownerId: string | undefined,
    bytes: number,
  ): Promise<void> => {
    if (bytes <= 0) return
    if (options.quota) await options.quota.release(tenantId, bytes)
    if (ownerId !== undefined && options.ownerQuota)
      await options.ownerQuota.release(tenantId, ownerId, bytes)
  }

  const owner = (ownerId: string | undefined): { readonly ownerId?: string } => {
    if (ownerId === undefined) return {}
    assertOwnerId(ownerId)
    return { ownerId }
  }

  /**
   * Attach files to one record field. See "Commit binding" in the module docs.
   *
   * Order of work, and why: every file is checked first (nothing is written if one fails), then
   * the attachments are written, then each `pending` file is moved to `committed` with a
   * compare-and-set. Writing the attachment *before* the status change means that whenever a file
   * is `committed`, the attachment of the commit that won is already there; so a commit that
   * loses a race can tell whether the winner targeted the same field (a retry: fine) or another
   * one (its own attachment is removed again and it answers 404). A retry after a crash between
   * the two steps finds the file still `pending` and simply finishes.
   */
  const commitInto = async (store: FileRecordStore, input: AttachInput): Promise<FileRecord[]> => {
    const fingerprint = rulesFingerprint(input.rules)
    if (input.ownerId !== undefined) assertOwnerId(input.ownerId)
    const target = { resource: input.resource, recordId: input.recordId, field: input.field }
    const fileIds = [...new Set(input.fileIds)]
    const now = nowIso()
    const checked: FileRecord[] = []
    for (const fileId of fileIds) {
      const file = await store.get(input.tenantId, fileId)
      // Another resource's or another user's file is answered exactly like a missing one: any
      // other answer would confirm that the id exists.
      if (
        !file ||
        file.resource !== input.resource ||
        (file.ownerId !== undefined && file.ownerId !== input.ownerId)
      )
        throw new NotFoundError('file')
      if (file.status === 'uploading') throw new UploadIncompleteError()
      if (file.status !== 'pending' && file.status !== 'committed') throw new NotFoundError('file')
      if (file.rulesFingerprint !== fingerprint)
        throw new ValidationError([fileIssue('file_rules_mismatch', [input.field])])
      if (
        file.status === 'committed' &&
        (await store.listAttachments(input.tenantId, { ...target, fileIds: [fileId] })).length === 0
      )
        throw new NotFoundError('file') // already attached to something else
      checked.push(file)
    }
    await store.attach(
      checked.map((file, position) => ({
        fileId: file.id,
        tenantId: input.tenantId,
        ...target,
        position,
        createdAt: now,
      })),
    )
    const result: FileRecord[] = []
    const newlyCommitted: FileRecord[] = []
    for (const file of checked) {
      if (file.status === 'committed') {
        result.push(file)
        continue
      }
      const updated = await store.update(input.tenantId, file.id, ['pending'], {
        status: 'committed',
        updatedAt: now,
      })
      if (updated) {
        result.push(updated)
        newlyCommitted.push(updated)
        continue
      }
      // Lost a race. One attachment in total means the winner committed into this same field.
      const current = await store.get(input.tenantId, file.id)
      if (
        current?.status === 'committed' &&
        (await store.attachmentCount(input.tenantId, file.id)) === 1
      ) {
        result.push(current)
        continue
      }
      await store.detach(input.tenantId, { ...target, fileIds: [file.id] })
      throw new NotFoundError('file')
    }
    for (const file of newlyCommitted) await emit('files.committed', file)
    return result
  }

  const markDeletedIfOrphan = async (
    store: FileRecordStore,
    tenantId: string | null,
    fileIds: readonly string[],
  ): Promise<string[]> => {
    const deleted: string[] = []
    const now = nowIso()
    for (const id of fileIds) {
      if ((await store.attachmentCount(tenantId, id)) > 0) continue // still shared
      const row = await store.update(tenantId, id, ['committed'], {
        status: 'deleted',
        deletedAt: now,
        updatedAt: now,
      })
      if (row) {
        deleted.push(id)
        await emit('files.deleted', row)
      }
    }
    return deleted
  }

  const partsPerRequest = options.resumable?.maxPartsPerRequest ?? 100

  /**
   * The checks and bookkeeping every direct upload (single or resumable) starts with: the
   * declared size and type against the rules, quota reservation for the declared size, and the
   * intent row (`uploading`) written before anything reaches the provider.
   */
  const planDirectUpload = async (
    input: DirectUploadInput,
    disk: StorageDisk,
    upload: (record: FileRecord) => Promise<ResumableSession | undefined>,
  ): Promise<FileRecord> => {
    const rules = ensureResolved(input.rules)
    const path = input.path ?? []
    assertSafeSegment(input.resource, 'resource')
    const ownerFields = owner(input.ownerId)
    if (!Number.isSafeInteger(input.size) || input.size < 0)
      throw new RangeError('size must be a whole number of bytes')
    const issues = [...checkSize(input.size, rules, path)]
    if (issues.length === 0) issues.push(...checkType(input.contentType, rules, path))
    if (issues.length > 0) throw new ValidationError(issues)
    const release = await reserve(input.tenantId, input.ownerId, input.size)
    const now = nowIso()
    const draft: FileRecord = {
      id: newId(),
      tenantId: input.tenantId,
      disk: disk.name,
      key: generateFileKey({
        tenantId: input.tenantId,
        resource: input.resource,
        contentType: input.contentType,
        id: newId,
      }),
      size: input.size,
      contentType: input.contentType.toLowerCase(),
      sha256: '',
      originalName: sanitizeFileName(input.clientName),
      visibility: input.visibility ?? 'private',
      status: 'uploading',
      scanStatus: 'not-scanned',
      ...ownerFields,
      resource: input.resource,
      rulesFingerprint: rulesFingerprint(rules),
      rules,
      createdAt: now,
      updatedAt: now,
    }
    let record = draft
    try {
      // The provider session is opened before the row is written, so the row always names it
      // and cleanup can abort it; a crash in between leaves only an expiring provider session.
      const session = await upload(draft)
      record = session === undefined ? draft : { ...draft, upload: session }
      await baseStore.insert(record)
    } catch (error) {
      await abortParts(record)
      await release()
      throw error
    }
    return record
  }

  /** The upload a resumable call names: `uploading`, with a session, on a resumable disk. */
  const resumableRecord = async (
    tenantId: string | null,
    fileId: string,
  ): Promise<{
    readonly record: FileRecord
    readonly session: ResumableSession
    readonly disk: ResumableDisk
  }> => {
    const record = await baseStore.get(tenantId, fileId)
    const disk = record ? options.disks[record.disk] : undefined
    if (!record?.upload || record.status !== 'uploading' || !disk || !isResumable(disk))
      throw new NotFoundError('file')
    return { record, session: record.upload, disk }
  }

  /** Bytes in part `n` (1-based) of an upload of `size` bytes in parts of `partSize`. */
  const partBytes = (size: number, partSize: number, n: number): number =>
    Math.min(partSize, size - (n - 1) * partSize)

  const partCountOf = (size: number, partSize: number): number =>
    Math.max(1, Math.ceil(size / partSize))

  /** Received parts checked against the plan: which are good, which must be (re)sent. */
  const checkParts = (
    record: FileRecord,
    session: ResumableSession,
    received: readonly UploadedPart[],
  ): { readonly good: UploadedPart[]; readonly missing: number[] } => {
    const byNumber = new Map(received.map((part) => [part.partNumber, part]))
    const good: UploadedPart[] = []
    const missing: number[] = []
    for (let n = 1; n <= partCountOf(record.size, session.partSize); n++) {
      const part = byNumber.get(n)
      // A part with the wrong size (possible on Azure, where a SAS can't pin it) is not good:
      // the client sends it again, and it is never committed.
      if (part && part.size === partBytes(record.size, session.partSize, n)) good.push(part)
      else missing.push(n)
    }
    return { good, missing }
  }

  /**
   * The confirm pipeline shared by single and resumable direct uploads, once the staging object
   * exists: size against the declared size, magic-byte type against the declared type, image
   * decode and strip, scan, quota adjustment for re-encoding; then the checked bytes are written
   * to the final key with server-set headers and metadata, and the row becomes `pending`.
   *
   * The final object is always written from the local copy that was checked, never copied from
   * the staging object, so a client cannot swap the staging bytes between the check and the
   * write, and no header or metadata the client sent survives. A rejected file is deleted with
   * its row and quota; a retryable failure (storage or scanner down) leaves the upload
   * `uploading` so the client can confirm again.
   */
  const finalizeUploaded = async (
    record: FileRecord,
    rules: ResolvedRules,
    path: Path,
    signal: AbortSignal | undefined,
  ): Promise<FileRecord> => {
    const disk = diskFor(record.disk)
    const staging = stagingKey(record.key)
    const reject = async (error: unknown): Promise<never> => {
      await rollback(record, () => releaseBytes(record.tenantId, record.ownerId, record.size), true)
      throw error
    }
    const stat = await disk.stat(staging)
    if (!stat) throw new UploadIncompleteError() // the client may still retry the PUT
    if (stat.size !== record.size) {
      if (stat.size > rules.maxSize)
        return reject(new ValidationError(checkSize(stat.size, rules, path)))
      return reject(new UploadIncompleteError())
    }
    let spooled: SpooledFile
    try {
      spooled = await spool(await disk.get(staging), {
        maxBytes: rules.maxSize,
        ...(options.tempDir === undefined ? {} : { tempDir: options.tempDir }),
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if (error instanceof SpoolLimitError)
        return reject(new ValidationError(checkSize(rules.maxSize + 1, rules, path)))
      throw error
    }
    try {
      if (spooled.size !== record.size) return await reject(new UploadIncompleteError())
      let inspected: InspectedUpload
      try {
        inspected = await inspect(spooled, rules, path)
      } catch (error) {
        if (error instanceof ValidationError) return await reject(error)
        throw error
      }
      await using _inspected = inspected
      if (inspected.detectedMime !== record.contentType)
        // The bytes are not what the client declared (and what the URL was signed for).
        return await reject(
          new ValidationError([
            fileIssue('file_type_not_allowed', path, {
              accept: rules.accept.join(', '),
              detected: inspected.detectedMime,
            }),
          ]),
        )
      let scanStatus: Awaited<ReturnType<typeof scan>>
      try {
        scanStatus = await scan(inspected.file, signal)
      } catch (error) {
        if (error instanceof ScanUnavailableError) throw error // retryable: keep the upload
        if (error instanceof FileInfectedError)
          log.warn('direct upload rejected: malware detected', {
            tenantId: record.tenantId,
            fileId: record.id,
            signature: error.signature,
          })
        return await reject(error)
      }
      const file = inspected.file
      // Quota was reserved for the declared size; re-encoding may change it slightly.
      const delta = file.size - record.size
      if (delta > 0) {
        try {
          await reserve(record.tenantId, record.ownerId, delta)
        } catch (error) {
          return await reject(error)
        }
      }
      let updated: FileRecord | undefined
      try {
        // Always rewritten, sanitised or not: the final object gets server-set type,
        // disposition, visibility and name, whatever the client put on the staging object.
        await putSpooled(disk, record.key, file, {
          ...putOptions(record),
          ...(signal ? { signal } : {}),
        })
        updated = await baseStore.update(record.tenantId, record.id, ['uploading'], {
          status: 'pending',
          size: file.size,
          sha256: file.sha256,
          scanStatus,
          ...(inspected.width === undefined ? {} : { width: inspected.width }),
          ...(inspected.height === undefined ? {} : { height: inspected.height }),
          updatedAt: nowIso(),
        })
      } catch (error) {
        // Storage down: the upload stays `uploading`, so the client can confirm again.
        if (delta > 0) await releaseBytes(record.tenantId, record.ownerId, delta)
        throw error
      }
      if (!updated) {
        // Cleaned up while we were confirming: the cleanup may have run before our write, so
        // remove what we wrote (best effort; nothing references it).
        if (delta > 0) await releaseBytes(record.tenantId, record.ownerId, delta)
        await deleteQuietly(disk, record.key, record.id)
        await deleteQuietly(disk, staging, record.id)
        throw new NotFoundError('file')
      }
      if (delta < 0) await releaseBytes(record.tenantId, record.ownerId, -delta)
      // The staging copy is no longer needed. A leftover is never served; a lifecycle rule on
      // `staging/` removes it if this delete fails.
      await deleteQuietly(disk, staging, record.id)
      await emit('files.stored', updated)
      return updated
    } finally {
      await spooled.dispose()
    }
  }

  /** Delete an object, logging (not throwing) a failure. */
  const deleteQuietly = async (disk: StorageDisk, key: string, fileId: string): Promise<void> => {
    try {
      await disk.delete(key)
    } catch (error) {
      log.warn('could not delete an upload object; a bucket lifecycle rule should remove it', {
        fileId,
        ...errorFields(error),
      })
    }
  }

  /** An upload a confirm call may finish: idempotent for finished ones, 404 for anything else. */
  const confirmable = async (
    tenantId: string | null,
    fileId: string,
  ): Promise<FileRecord | { readonly done: FileRecord }> => {
    const record = await baseStore.get(tenantId, fileId)
    if (!record) throw new NotFoundError('file')
    if (record.status === 'pending' || record.status === 'committed') return { done: record }
    if (record.status !== 'uploading') throw new NotFoundError('file')
    return record
  }

  /** The part size for a new resumable upload of `size` bytes on `disk`. */
  const choosePartSize = (disk: ResumableDisk, size: number): number => {
    const preferred = options.resumable?.partSize ?? 8 * MiB
    if (!Number.isSafeInteger(preferred) || preferred < 1)
      throw new RangeError('resumable.partSize must be a whole number of bytes')
    // Large enough for the provider's minimum and its part limit, rounded up to a whole MiB.
    const needed = Math.max(preferred, disk.minPartSize, Math.ceil(size / disk.maxParts))
    const rounded = needed >= MiB ? Math.ceil(needed / MiB) * MiB : needed
    if (rounded > disk.maxPartSize)
      throw new RangeError(`Disk "${disk.name}" cannot take ${size} bytes in one upload`)
    return rounded
  }

  const manager: FileManager = {
    async store(input) {
      const rules = ensureResolved(input.rules)
      const path = input.path ?? []
      assertSafeSegment(input.resource, 'resource')
      const ownerFields = owner(input.ownerId)
      const disk = diskFor(input.disk)
      let spooled: SpooledFile
      let ownSpool = false
      if (isSpooled(input.body)) spooled = input.body
      else {
        try {
          spooled = await spool(input.body, {
            maxBytes: rules.maxSize,
            ...(options.tempDir === undefined ? {} : { tempDir: options.tempDir }),
            ...(input.signal ? { signal: input.signal } : {}),
          })
        } catch (error) {
          if (error instanceof SpoolLimitError)
            throw new ValidationError([
              fileIssue('file_too_large', path, {
                max: formatSize(rules.maxSize),
                maxBytes: rules.maxSize,
              }),
            ])
          throw error
        }
        ownSpool = true
      }
      try {
        await using inspected = await inspect(spooled, rules, path)
        const file = inspected.file
        const visibility = input.visibility ?? 'private'
        // Dedupe shares bytes, never records, and only for private files: a public object is
        // served straight from the provider with its stored name, which must be the uploader's.
        const duplicate =
          options.dedupe && visibility === 'private'
            ? await baseStore.findDuplicate(input.tenantId, {
                sha256: file.sha256,
                size: file.size,
                disk: disk.name,
                visibility,
              })
            : undefined
        const scanStatus = await scan(file, input.signal).catch((error: unknown) => {
          if (error instanceof FileInfectedError)
            log.warn('upload rejected: malware detected', {
              tenantId: input.tenantId,
              resource: input.resource,
              signature: error.signature,
            })
          throw error
        })
        const release = await reserve(input.tenantId, input.ownerId, file.size)
        const now = nowIso()
        const record: FileRecord = {
          id: newId(),
          tenantId: input.tenantId,
          disk: disk.name,
          key:
            duplicate?.key ??
            generateFileKey({
              tenantId: input.tenantId,
              resource: input.resource,
              contentType: inspected.detectedMime,
              id: newId,
            }),
          size: file.size,
          contentType: inspected.detectedMime,
          sha256: file.sha256,
          originalName: sanitizeFileName(input.clientName),
          visibility,
          status: 'uploading',
          scanStatus,
          ...ownerFields,
          ...(inspected.width === undefined ? {} : { width: inspected.width }),
          ...(inspected.height === undefined ? {} : { height: inspected.height }),
          resource: input.resource,
          rulesFingerprint: rulesFingerprint(rules),
          rules,
          createdAt: now,
          updatedAt: now,
        }
        try {
          await baseStore.insert(record)
        } catch (error) {
          await release()
          throw error
        }
        try {
          input.signal?.throwIfAborted()
          // A duplicate's bytes are reused only while they are still there (its last record may
          // have been purged since); otherwise this upload writes them itself.
          const reuse = duplicate !== undefined && (await disk.stat(record.key))?.size === file.size
          if (!reuse)
            await putSpooled(disk, record.key, file, {
              ...putOptions(record),
              ...(input.signal ? { signal: input.signal } : {}),
            })
          const stored = await baseStore.update(record.tenantId, record.id, ['uploading'], {
            status: 'pending',
            updatedAt: nowIso(),
          })
          if (!stored) throw new Error(`file ${record.id} changed state during upload`)
          await emit('files.stored', stored)
          return stored
        } catch (error) {
          await rollback(record, release, false)
          throw error
        }
      } finally {
        if (ownSpool) await spooled.dispose()
      }
    },

    commit(input) {
      return commitInto(input.store ?? baseStore, input)
    },

    async replace(input) {
      const store = input.store ?? baseStore
      const current = await store.listAttachments(input.tenantId, {
        resource: input.resource,
        recordId: input.recordId,
        field: input.field,
      })
      const keep = new Set(input.fileIds)
      const dropped = current.filter((a) => !keep.has(a.fileId)).map((a) => a.fileId)
      const committed = await commitInto(store, input)
      if (dropped.length > 0) {
        await store.detach(input.tenantId, {
          resource: input.resource,
          recordId: input.recordId,
          field: input.field,
          fileIds: dropped,
        })
        await markDeletedIfOrphan(store, input.tenantId, dropped)
      }
      return committed
    },

    async detach(input) {
      const store = input.store ?? baseStore
      const ids = await store.detach(input.tenantId, {
        resource: input.resource,
        recordId: input.recordId,
        ...(input.field === undefined ? {} : { field: input.field }),
      })
      return markDeletedIfOrphan(store, input.tenantId, ids)
    },

    async get(tenantId, fileId) {
      const record = await baseStore.get(tenantId, fileId)
      if (!record) throw new NotFoundError('file')
      return record
    },

    async open(tenantId, fileId) {
      const record = await servable(tenantId, fileId)
      return { record, stream: await diskFor(record.disk).get(record.key) }
    },

    async temporaryUrl(tenantId, fileId, opts = {}) {
      const record = await servable(tenantId, fileId)
      const forceDownload = opts.download === true || !isSafeInline(record.contentType)
      const urlOptions: FilesTemporaryUrlOptions = {
        ...(opts.expiresInSeconds === undefined ? {} : { expiresInSeconds: opts.expiresInSeconds }),
        contentType: record.contentType,
        contentDisposition: contentDisposition(
          forceDownload ? 'attachment' : 'inline',
          record.originalName,
        ),
      }
      return diskFor(record.disk).temporaryUrl(record.key, urlOptions)
    },

    async url(tenantId, fileId) {
      const record = await servable(tenantId, fileId)
      if (record.visibility !== 'public') throw new NotFoundError('file')
      return diskFor(record.disk).url(record.key)
    },

    async createDirectUpload(input) {
      const disk = diskFor(input.disk)
      if (!isPresigning(disk))
        throw new TypeError(`Disk "${disk.name}" does not support direct uploads`)
      const record = await planDirectUpload(input, disk, async () => undefined)
      try {
        // The client writes to the staging key only; confirm writes the final object.
        const upload = await disk.presignUpload(stagingKey(record.key), {
          contentType: record.contentType,
          contentLength: record.size,
          visibility: record.visibility,
          originalName: record.originalName,
          ...(input.expiresInSeconds === undefined
            ? {}
            : { expiresInSeconds: input.expiresInSeconds }),
        })
        return { fileId: record.id, upload }
      } catch (error) {
        await rollback(
          record,
          () => releaseBytes(record.tenantId, record.ownerId, record.size),
          true,
        )
        throw error
      }
    },

    async confirmDirectUpload(input) {
      const found = await confirmable(input.tenantId, input.fileId)
      if ('done' in found) return found.done // idempotent
      const path = input.path ?? []
      return finalizeUploaded(found, storedRules(found, input.rules, path), path, input.signal)
    },

    async createResumableUpload(input) {
      const disk = diskFor(input.disk)
      if (!isResumable(disk))
        throw new TypeError(`Disk "${disk.name}" does not support resumable uploads`)
      if (!Number.isSafeInteger(input.size) || input.size < 1)
        throw new RangeError('size must be a whole number of bytes, at least 1')
      const partSize = choosePartSize(disk, input.size)
      const record = await planDirectUpload(input, disk, async (draft) => ({
        id: await disk.createMultipartUpload(stagingKey(draft.key), {
          contentType: draft.contentType,
          visibility: draft.visibility,
          originalName: draft.originalName,
        }),
        partSize,
      }))
      return { fileId: record.id, partSize, partCount: partCountOf(record.size, partSize) }
    },

    async presignResumableParts(input) {
      const { record, session, disk } = await resumableRecord(input.tenantId, input.fileId)
      const count = partCountOf(record.size, session.partSize)
      const numbers = [...new Set(input.partNumbers)]
      if (numbers.length === 0 || numbers.length > partsPerRequest)
        throw new RangeError(`partNumbers must list 1 to ${partsPerRequest} parts`)
      for (const n of numbers)
        if (!Number.isSafeInteger(n) || n < 1 || n > count)
          throw new RangeError(`part ${String(n)} is not in this upload (1 to ${count})`)
      return Promise.all(
        numbers.map(async (partNumber) => {
          const size = partBytes(record.size, session.partSize, partNumber)
          const upload = await disk.presignUploadPart(
            stagingKey(record.key),
            session.id,
            partNumber,
            {
              contentLength: size,
              ...(input.expiresInSeconds === undefined
                ? {}
                : { expiresInSeconds: input.expiresInSeconds }),
            },
          )
          return { partNumber, size, upload }
        }),
      )
    },

    async resumableUploadStatus(tenantId, fileId) {
      const { record, session, disk } = await resumableRecord(tenantId, fileId)
      const { good, missing } = checkParts(
        record,
        session,
        await disk.listUploadedParts(stagingKey(record.key), session.id),
      )
      return {
        fileId: record.id,
        partSize: session.partSize,
        partCount: partCountOf(record.size, session.partSize),
        uploadedParts: good.map((part) => part.partNumber),
        missingParts: missing,
      }
    },

    async completeResumableUpload(input) {
      const found = await confirmable(input.tenantId, input.fileId)
      if ('done' in found) return found.done // idempotent
      const disk = options.disks[found.disk]
      if (!found.upload || !disk || !isResumable(disk)) throw new NotFoundError('file')
      const path = input.path ?? []
      const rules = storedRules(found, input.rules, path)
      const staging = stagingKey(found.key)
      // A retried completion (say the scanner was down the first time) finds the staging object
      // already assembled: skip straight to the checks.
      const existing = await disk.stat(staging)
      if (existing?.size !== found.size) {
        const { good, missing } = checkParts(
          found,
          found.upload,
          await disk.listUploadedParts(staging, found.upload.id),
        )
        if (missing.length > 0) throw new UploadIncompleteError()
        await disk.completeMultipartUpload(staging, found.upload.id, good, {
          contentType: found.contentType,
          visibility: found.visibility,
          originalName: found.originalName,
        })
      }
      return finalizeUploaded(found, rules, path, input.signal)
    },

    async abortResumableUpload(tenantId, fileId) {
      const { record } = await resumableRecord(tenantId, fileId)
      // Claim the row first, so a completion racing with us either wins or finds nothing.
      const claimed = await baseStore.update(tenantId, fileId, ['uploading'], {
        status: 'deleted',
        deletedAt: nowIso(),
        updatedAt: EXPIRED,
      })
      if (!claimed) throw new NotFoundError('file')
      await rollback(record, () => releaseBytes(record.tenantId, record.ownerId, record.size), true)
    },

    async scanStored(tenantId, fileId) {
      const record = await baseStore.get(tenantId, fileId)
      if (!record || !SERVABLE_STATUS.has(record.status)) throw new NotFoundError('file')
      if (!options.scanner) throw new ScanUnavailableError()
      let verdict: ScanVerdict
      try {
        verdict = await options.scanner.scan(await diskFor(record.disk).get(record.key))
      } catch (error) {
        throw error instanceof ScanUnavailableError
          ? error
          : new ScanUnavailableError({ cause: error })
      }
      return manager.markScanned(tenantId, fileId, verdict)
    },

    async markScanned(tenantId, fileId, verdict) {
      const now = nowIso()
      const updated =
        verdict.status === 'clean'
          ? await baseStore.update(tenantId, fileId, ['pending', 'committed'], {
              scanStatus: 'clean',
              updatedAt: now,
            })
          : await baseStore.update(tenantId, fileId, ['pending', 'committed', 'deleted'], {
              status: 'quarantined',
              scanStatus: 'infected',
              updatedAt: now,
            })
      if (!updated) throw new NotFoundError('file')
      if (verdict.status === 'infected') {
        log.warn('stored file quarantined: malware detected', { fileId, tenantId })
        await emit('files.infected', updated, { signature: verdict.signature })
        // Records that share these bytes (dedupe) hold the same content: quarantine them too.
        for (const row of await baseStore.listByKey(tenantId, updated.disk, updated.key)) {
          if (row.id === updated.id) continue
          const sibling = await baseStore.update(
            tenantId,
            row.id,
            ['pending', 'committed', 'deleted'],
            { status: 'quarantined', scanStatus: 'infected', updatedAt: now },
          )
          if (sibling) await emit('files.infected', sibling, { signature: verdict.signature })
        }
      }
      return updated
    },

    async cleanup(opts = {}) {
      const now = clock.now()
      const limit = opts.limit ?? 100
      const plan: readonly [FileStatus, number][] = [
        ['uploading', opts.uploadingTtlMs ?? HOUR],
        ['pending', opts.pendingTtlMs ?? 24 * HOUR],
        ['deleted', opts.retentionMs ?? 30 * 24 * HOUR],
        ['quarantined', opts.retentionMs ?? 30 * 24 * HOUR],
      ]
      let removed = 0
      let failed = 0
      for (const [status, ttl] of plan) {
        const before = new Date(now - ttl).toISOString()
        const rows = await baseStore.findStale(opts.tenantId, { status, before, limit })
        for (const row of rows) {
          // Claim live rows first, so a confirm or commit racing with us wins or loses cleanly.
          if (status === 'uploading' || status === 'pending') {
            const claimed = await baseStore.update(row.tenantId, row.id, [status], {
              status: 'deleted',
              deletedAt: new Date(now).toISOString(),
              // Already past retention: if deleting the bytes fails below, the next run's
              // `deleted` pass retries at once instead of waiting 30 days.
              updatedAt: EXPIRED,
            })
            if (!claimed) continue
            // An abandoned resumable upload: its parts are invisible but billed until aborted.
            if (status === 'uploading') await abortParts(row)
          } else if ((await baseStore.attachmentCount(row.tenantId, row.id)) > 0) continue
          try {
            // A direct upload that never finished (no checksum yet) may have a staging object.
            // Bytes shared with another record (dedupe) stay until the last record goes.
            await deleteBytes(row, status === 'uploading' || row.sha256 === '')
          } catch (error) {
            failed++
            log.warn('cleanup could not delete file bytes; will retry', {
              fileId: row.id,
              ...errorFields(error),
            })
            continue
          }
          if (await baseStore.remove(row.tenantId, row.id)) {
            removed++
            await releaseBytes(row.tenantId, row.ownerId, row.size)
            await emit('files.purged', row)
          }
        }
      }
      return { removed, failed }
    },
  }
  return manager
}
