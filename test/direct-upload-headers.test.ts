// Direct uploads on every presigning disk (S3 and Azure, single PUT and resumable parts): whatever
// the client stores with its upload (Content-Type, Content-Disposition, metadata claiming
// `public` visibility, a fake checksum, its own keys), the object that is finally served carries
// only values the server set from the record, or the upload is rejected. Visibility is decided by
// the record alone.
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StorageSharedKeyCredential } from '@azure/storage-blob'
import { NotFoundError, ValidationError } from '@strutvane/framework/core'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { AzureBlobDisk } from '../src/azure/disk.ts'
import { contentDisposition, stagingKey } from '../src/keys.ts'
import { createFileManager, type FileManager } from '../src/manager.ts'
import { MemoryFileStore } from '../src/records.ts'
import { S3Disk } from '../src/s3/disk.ts'
import { decodeMetadata } from '../src/storage-metadata.ts'
import { ACCOUNT, fakeContainer, KEY, NOW } from './helpers/fake-azure.ts'
import { createFakeS3 } from './helpers/fake-s3.ts'
import { HTML, PDF } from './helpers/fixtures.ts'

/** Everything a client could try to set on the object it uploads. */
const CLIENT_HEADERS = {
  contentType: 'text/html',
  contentDisposition: 'inline; filename="page.html"',
  metadata: {
    sv_visibility: 'public',
    sv_name: 'page.html',
    sv_sha256: '0'.repeat(64),
    sv_created: '2000-01-01T00:00:00.000Z',
    u_role: 'admin',
    'x-extra': 'y',
  },
} as const

const TEXT = new TextEncoder().encode('quarterly numbers, plain text\n')

interface Stored {
  readonly body: Buffer
  readonly contentType: string | undefined
  readonly contentDisposition: string | undefined
  readonly metadata: Readonly<Record<string, string>>
}

/** One presigning disk behind the manager, with raw access to what the provider stores. */
interface Harness {
  readonly files: FileManager
  readonly name: string
  /** The provider's raw object, or undefined. */
  raw(key: string): Stored | undefined
  /** What a client with an upload URL can do: store any bytes with any headers at `key`. */
  clientPut(key: string, body: Uint8Array): void
  /** Complete-side tampering for resumable uploads: the assembled staging object's headers. */
  partsUpload(fileId: string, body: Uint8Array): Promise<void>
}

let tempDir = ''
beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'sv-files-headers-'))
})
afterEach(async () => {
  expect(await readdir(tempDir)).toEqual([])
  await rm(tempDir, { recursive: true, force: true })
})

function manager(disk: S3Disk | AzureBlobDisk): FileManager {
  let n = 0
  return createFileManager({
    disks: { [disk.name]: disk },
    defaultDisk: disk.name,
    store: new MemoryFileStore(),
    imageProcessor: false,
    id: () => `0190aaaa-bbbb-7ccc-8ddd-${String(++n).padStart(12, '0')}`,
    tempDir,
  })
}

function s3Harness(): Harness {
  const fake = createFakeS3()
  const disk = new S3Disk({
    bucket: 'uploads',
    client: fake.client,
    retry: { sleep: async () => {}, attempts: 1 },
    now: () => NOW,
    tempDir,
  })
  const files = manager(disk)
  return {
    files,
    name: 's3',
    raw(key) {
      const o = fake.objects.get(key)
      return o && { ...o, contentType: o.contentType, contentDisposition: o.contentDisposition }
    },
    clientPut(key, body) {
      fake.objects.set(key, {
        body: Buffer.from(body),
        ...CLIENT_HEADERS,
        metadata: { ...CLIENT_HEADERS.metadata },
        lastModified: NOW,
      })
    },
    async partsUpload(fileId, body) {
      const record = await files.get('t1', fileId)
      const uploadId = record.upload?.id ?? ''
      // The client cannot change what CreateMultipartUpload fixed on S3; assume the worst anyway.
      const pending = fake.objects.get(`__pending__/${uploadId}`)
      if (pending) {
        pending.contentType = CLIENT_HEADERS.contentType
        pending.metadata = { ...CLIENT_HEADERS.metadata }
      }
      fake.putPart(uploadId, 1, Buffer.from(body))
    },
  }
}

function azureHarness(): Harness {
  const fake = fakeContainer(new StorageSharedKeyCredential(ACCOUNT, KEY))
  const disk = new AzureBlobDisk({
    container: fake.container,
    retry: { sleep: async () => {}, attempts: 1 },
    now: () => NOW,
    tempDir,
  })
  const files = manager(disk)
  const clientPut = (key: string, body: Uint8Array): void => {
    fake.blobs.set(key, {
      body: Buffer.from(body),
      ...CLIENT_HEADERS,
      metadata: { ...CLIENT_HEADERS.metadata },
      lastModified: NOW,
    })
  }
  return {
    files,
    name: 'azure',
    raw(key) {
      const b = fake.blobs.get(key)
      return b && { ...b, contentType: b.contentType, contentDisposition: b.contentDisposition }
    },
    clientPut,
    async partsUpload(fileId, body) {
      // A create SAS for the staging blob also allows Put Block List: the client commits the
      // blob itself, with headers and metadata of its choice.
      const record = await files.get('t1', fileId)
      clientPut(stagingKey(record.key), body)
    },
  }
}

const HARNESSES = [
  ['s3', s3Harness],
  ['azure', azureHarness],
] as const

/** Assert the served object carries exactly the server's values for this record. */
function expectServerValues(
  h: Harness,
  key: string,
  expected: {
    readonly body: Uint8Array
    readonly contentType: string
    readonly name: string
    readonly sha256: string
    readonly inline: boolean
  },
): void {
  const stored = h.raw(key)
  expect(stored?.body).toEqual(Buffer.from(expected.body))
  expect(stored?.contentType).toBe(expected.contentType)
  expect(stored?.contentDisposition).toBe(
    contentDisposition(expected.inline ? 'inline' : 'attachment', expected.name),
  )
  const metadata = Object.fromEntries(
    Object.entries(stored?.metadata ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  )
  expect(Object.keys(metadata).sort()).toEqual([
    'sv_created',
    'sv_name',
    'sv_sha256',
    'sv_visibility',
  ])
  expect(decodeMetadata(metadata)).toMatchObject({
    visibility: 'private',
    originalName: expected.name,
    sha256: expected.sha256,
    createdAt: NOW.toISOString(),
  })
}

describe.each(HARNESSES)(
  'direct uploads on %s: only server values reach the served object',
  (_name, make) => {
    for (const [label, body, contentType, inline] of [
      ['a PDF (safe to show inline)', PDF, 'application/pdf', true],
      ['plain text (always a download)', TEXT, 'text/plain', false],
    ] as const) {
      test(`single PUT, ${label}: client headers and metadata are replaced`, async () => {
        const h = make()
        const { fileId, upload } = await h.files.createDirectUpload({
          tenantId: 't1',
          resource: 'docs',
          contentType,
          size: body.length,
          rules: { accept: [contentType] },
          clientName: 'report',
        })
        const record = await h.files.get('t1', fileId)
        expect(upload.url).toContain(stagingKey(record.key)) // the URL names the staging key
        h.clientPut(stagingKey(record.key), body)
        const confirmed = await h.files.confirmDirectUpload({ tenantId: 't1', fileId })
        expectServerValues(h, record.key, {
          body,
          contentType,
          name: 'report',
          sha256: confirmed.sha256,
          inline,
        })
        expect(h.raw(stagingKey(record.key))).toBeUndefined()
        // The client's `sv_visibility: public` changed nothing: the record says private.
        await expect(h.files.url('t1', fileId)).rejects.toBeInstanceOf(NotFoundError)
      })
    }

    test('resumable parts: the assembled object is replaced by server values', async () => {
      const h = make()
      const { fileId } = await h.files.createResumableUpload({
        tenantId: 't1',
        resource: 'docs',
        contentType: 'application/pdf',
        size: PDF.length,
        rules: { accept: ['application/pdf'] },
        clientName: 'scan.pdf',
      })
      const record = await h.files.get('t1', fileId)
      const [part] = await h.files.presignResumableParts({
        tenantId: 't1',
        fileId,
        partNumbers: [1],
      })
      expect(part?.upload.url).toContain(stagingKey(record.key))
      await h.partsUpload(fileId, PDF)
      const done = await h.files.completeResumableUpload({ tenantId: 't1', fileId })
      expectServerValues(h, record.key, {
        body: PDF,
        contentType: 'application/pdf',
        name: 'scan.pdf',
        sha256: done.sha256,
        inline: true,
      })
      expect(h.raw(stagingKey(record.key))).toBeUndefined()
    })

    test('bytes that are not the declared type are rejected; nothing is left anywhere', async () => {
      const h = make()
      const body = new Uint8Array(PDF.length)
      body.set(HTML.subarray(0, PDF.length))
      const { fileId } = await h.files.createDirectUpload({
        tenantId: 't1',
        resource: 'docs',
        contentType: 'application/pdf',
        size: body.length,
        rules: { accept: ['application/pdf'] },
      })
      const record = await h.files.get('t1', fileId)
      h.clientPut(stagingKey(record.key), body)
      const error = await h.files
        .confirmDirectUpload({ tenantId: 't1', fileId })
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ValidationError)
      expect(h.raw(record.key)).toBeUndefined()
      expect(h.raw(stagingKey(record.key))).toBeUndefined()
      await expect(h.files.get('t1', fileId)).rejects.toBeInstanceOf(NotFoundError)
    })

    test('a public record is public; its served object says so because the server wrote it', async () => {
      const h = make()
      const { fileId } = await h.files.createDirectUpload({
        tenantId: 't1',
        resource: 'docs',
        contentType: 'application/pdf',
        size: PDF.length,
        rules: { accept: ['application/pdf'] },
        visibility: 'public',
      })
      const record = await h.files.get('t1', fileId)
      h.clientPut(stagingKey(record.key), PDF)
      await h.files.confirmDirectUpload({ tenantId: 't1', fileId })
      const metadata = decodeMetadata(h.raw(record.key)?.metadata ?? {})
      expect(metadata.visibility).toBe('public')
    })
  },
)
