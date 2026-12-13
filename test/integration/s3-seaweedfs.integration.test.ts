// S3Disk against a real S3-compatible server: SeaweedFS's S3 gateway (real SigV4 signatures,
// presigned URL expiry, multipart). MinIO no longer publishes public container images, so
// SeaweedFS stands in; the disk only uses the standard S3 API either way.
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CreateBucketCommand, HeadObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import { NotFoundError } from '@strutvane/framework/core'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { contentDisposition, stagingKey } from '../../src/keys.ts'
import { createFileManager } from '../../src/manager.ts'
import { MemoryFileStore } from '../../src/records.ts'
import { createS3Client } from '../../src/s3/client.ts'
import { S3Disk } from '../../src/s3/disk.ts'
import { EXIF_MARKER, jpegWithGps, PDF } from '../helpers/fixtures.ts'
import { readAll } from '../helpers/memory-disk.ts'
import { type Container, startContainer, waitFor } from './docker.ts'

// Pinned, not `latest`: a new SeaweedFS release can change flags or startup behaviour under the
// suite. 4.57 is the version this suite was last verified against (2026-12-12).
const IMAGE = 'chrislusf/seaweedfs:4.57'

// Throwaway local credentials for a throwaway container (not secrets).
const USER = 'svtestuser' // trufflehog:ignore
const PASS = 'svtestpassword123' // trufflehog:ignore

let server: Container
let configDir = ''
let s3: S3Disk
let raw: S3Client

beforeAll(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'sv-s3-config-'))
  await writeFile(
    join(configDir, 's3.json'),
    JSON.stringify({
      identities: [
        {
          name: 'test',
          credentials: [{ accessKey: USER, secretKey: PASS }],
          actions: ['Admin', 'Read', 'Write', 'List', 'Tagging'],
        },
      ],
    }),
  )
  // The image's entrypoint drops root and runs the server as its own `seaweed` user. On Linux a
  // bind mount keeps the host's owner and mode, and mkdtemp creates the folder as 0700 for the
  // CI user, so `seaweed` could not open s3.json and the server exited at once (CI then waited
  // the whole timeout). Docker Desktop (Windows, macOS) hides host permissions, which is why it
  // only failed on GitHub's Linux runner. The file holds throwaway test credentials only.
  await chmod(join(configDir, 's3.json'), 0o644)
  await chmod(configDir, 0o755)
  server = await startContainer(
    IMAGE,
    [8333],
    ['server', '-s3', '-s3.config=/etc/sv/s3.json', '-dir=/data'],
    {},
    { [configDir]: '/etc/sv' },
  )
  const port = await server.port(8333)
  const endpoint = `http://127.0.0.1:${port}`
  const client = createS3Client({
    region: 'us-east-1',
    endpoint,
    credentials: { accessKeyId: USER, secretAccessKey: PASS },
  })
  await waitFor(
    async () => {
      await client.send(new CreateBucketCommand({ Bucket: 'uploads' }))
      return true
    },
    90_000,
    server,
  )
  raw = client
  s3 = new S3Disk({
    bucket: 'uploads',
    client,
    root: 'app',
    publicUrl: 'https://cdn.test',
    multipartThreshold: 5 * 1024 * 1024,
    partSize: 5 * 1024 * 1024,
  })
})

afterAll(async () => {
  await server?.stop()
  await rm(configDir, { recursive: true, force: true })
})

describe('S3Disk on an S3-compatible server (SeaweedFS)', () => {
  test('put/get/stat/list/delete with checksum and metadata', async () => {
    const stored = await s3.put('tenants/t1/a.pdf', PDF, {
      contentType: 'application/pdf',
      originalName: 'Ré.pdf',
    })
    expect(await readAll(await s3.get('tenants/t1/a.pdf'))).toEqual(PDF)
    expect(await s3.stat('tenants/t1/a.pdf')).toMatchObject({
      sha256: stored.sha256,
      contentType: 'application/pdf',
      originalName: 'Ré.pdf',
      visibility: 'private',
    })
    expect((await s3.list('tenants/t1/')).items.map((i) => i.key)).toEqual(['tenants/t1/a.pdf'])
    expect((await s3.list('tenants/t2/')).items).toEqual([])
    await s3.delete('tenants/t1/a.pdf')
    await s3.delete('tenants/t1/a.pdf')
    await expect(s3.get('tenants/t1/a.pdf')).rejects.toBeInstanceOf(NotFoundError)
  })

  test('multipart upload of an 11 MiB file', async () => {
    const big = new Uint8Array(11 * 1024 * 1024).map((_, i) => i % 253)
    const stored = await s3.put('big.bin', big)
    expect(await s3.stat('big.bin')).toMatchObject({ size: big.length, sha256: stored.sha256 })
    expect(await readAll(await s3.get('big.bin'))).toEqual(big)
  })

  test('signed download URLs work, and stop working after they expire', async () => {
    await s3.put('signed.txt', 'secret contents')
    const url = await s3.temporaryUrl('signed.txt', {
      expiresInSeconds: 2,
      contentDisposition: 'attachment; filename="s.txt"',
    })
    const ok = await fetch(url)
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe('secret contents')
    expect(ok.headers.get('content-disposition')).toBe('attachment; filename="s.txt"')
    // Tampering with the signed parameters is rejected.
    const tampered = await fetch(url.replace('signed.txt', 'other.txt'))
    expect(tampered.status).toBe(403)
    await new Promise((r) => setTimeout(r, 3500))
    expect((await fetch(url)).status).toBe(403)
    // Unsigned access to a private object is refused.
    expect((await fetch(url.split('?')[0] ?? '')).status).toBe(403)
  })

  test('presigned uploads: the signed size is enforced by the server', async () => {
    const target = await s3.presignUpload('direct/ok.pdf', {
      contentType: 'application/pdf',
      contentLength: PDF.length,
    })
    const ok = await fetch(target.url, {
      method: 'PUT',
      headers: target.headers,
      body: Buffer.from(PDF),
    })
    expect(ok.status).toBe(200)
    expect(await s3.stat('direct/ok.pdf')).toMatchObject({
      size: PDF.length,
      contentType: 'application/pdf',
    })
    const bigger = new Uint8Array(PDF.length + 100)
    const rejected = await fetch(target.url, {
      method: 'PUT',
      headers: { ...target.headers, 'content-length': String(bigger.length) },
      body: bigger,
    })
    expect(rejected.status).toBe(403)
  })

  test('end to end: direct upload → confirm (image stripped) → signed URL; tenant isolation', async () => {
    const files = createFileManager({
      disks: { s3 },
      defaultDisk: 's3',
      store: new MemoryFileStore(),
    })
    const photo = await jpegWithGps()
    const { fileId, upload } = await files.createDirectUpload({
      tenantId: 't1',
      resource: 'photos',
      contentType: 'image/jpeg',
      size: photo.length,
    })
    const put = await fetch(upload.url, {
      method: upload.method,
      headers: upload.headers,
      body: Buffer.from(photo),
    })
    expect(put.status).toBe(200)
    const record = await files.confirmDirectUpload({ tenantId: 't1', fileId })
    expect(record.status).toBe('pending')
    const downloaded = new Uint8Array(
      await (await fetch(await files.temporaryUrl('t1', fileId))).arrayBuffer(),
    )
    expect(Buffer.from(downloaded).includes(EXIF_MARKER)).toBe(false)
    expect(downloaded.length).toBe(record.size)
    await expect(files.temporaryUrl('t2', fileId)).rejects.toBeInstanceOf(NotFoundError)
  })
})

describe('direct uploads on SeaweedFS: client headers never reach the served object', () => {
  test('unsigned headers on the PUT are either refused or replaced on confirm', async () => {
    const files = createFileManager({
      disks: { s3 },
      defaultDisk: 's3',
      store: new MemoryFileStore(),
    })
    const { fileId, upload } = await files.createDirectUpload({
      tenantId: 't1',
      resource: 'hdr',
      contentType: 'application/pdf',
      size: PDF.length,
      rules: { accept: ['application/pdf'] },
      clientName: 'report.pdf',
    })
    const record = await files.get('t1', fileId)
    const hostile = await fetch(upload.url, {
      method: 'PUT',
      headers: {
        ...upload.headers,
        'content-disposition': 'inline; filename="page.html"',
        'cache-control': 'public, max-age=31536000',
        'x-amz-meta-sv_visibility': 'public',
      },
      body: Buffer.from(PDF),
    })
    if (hostile.status !== 200) {
      // Refused by the server (unsigned x-amz-* header): upload again the way the URL says.
      expect(hostile.status).toBe(403)
      const plain = await fetch(upload.url, {
        method: 'PUT',
        headers: { ...upload.headers, 'content-disposition': 'inline; filename="page.html"' },
        body: Buffer.from(PDF),
      })
      expect(plain.status).toBe(200)
    }
    const confirmed = await files.confirmDirectUpload({ tenantId: 't1', fileId })
    const head = await raw.send(
      new HeadObjectCommand({ Bucket: 'uploads', Key: `app/${record.key}` }), // root 'app'
    )
    expect(head.ContentType).toBe('application/pdf')
    expect(head.ContentDisposition).toBe(contentDisposition('inline', 'report.pdf'))
    expect(head.CacheControl).toBeUndefined()
    expect(head.Metadata?.['sv_visibility']).toBe('private')
    expect(head.Metadata?.['sv_sha256']).toBe(confirmed.sha256)
    expect(await s3.exists(stagingKey(record.key))).toBe(false)
    await expect(files.url('t1', fileId)).rejects.toBeInstanceOf(NotFoundError)
  })
})
