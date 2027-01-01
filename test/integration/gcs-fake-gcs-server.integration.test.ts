// GcsDisk against fake-gcs-server (a GCS JSON-API emulator) in a throwaway container. The
// emulator does not check signatures, so signed URLs are covered by the unit tests (real
// library signing, offline); this suite proves the disk's requests against a real HTTP API:
// uploads with metadata, generation-pinned reads, listing pages, copy, move and delete.
//
// Skipped (not failed) when Docker is not available, so `npm run test:integration` still runs
// the other suites on a machine without it.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Storage } from '@google-cloud/storage'
import { tenantDisk } from '@strutvane/framework'
import { NotFoundError } from '@strutvane/framework/core'
import { OAuth2Client } from 'google-auth-library'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createGcsClient } from '../../src/gcs/client.ts'
import { GcsDisk } from '../../src/gcs/disk.ts'
import { PDF } from '../helpers/fixtures.ts'
import { readAll } from '../helpers/memory-disk.ts'
import { type Container, startContainer, waitFor } from './docker.ts'

const dockerAvailable = await promisify(execFile)('docker', ['version'])
  .then(() => true)
  .catch(() => false)

const TENANT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'

let server: Container | undefined
let client: Storage
let disk: GcsDisk

describe.skipIf(!dockerAvailable)('GcsDisk on fake-gcs-server', () => {
  beforeAll(async () => {
    server = await startContainer(
      'fsouza/fake-gcs-server:1.52.2',
      [4443],
      ['-scheme', 'http', '-port', '4443', '-backend', 'memory'],
    )
    const port = await server.port(4443)
    // The emulator ignores credentials, but the client always authenticates: a static token.
    const authClient = new OAuth2Client()
    authClient.setCredentials({ access_token: 'emulator', expiry_date: Date.now() + 86_400_000 })
    client = createGcsClient({
      projectId: 'test',
      apiEndpoint: `http://127.0.0.1:${port}`,
      authClient,
    })
    const running = server
    await waitFor(
      async () => {
        const [exists] = await client.bucket('uploads').exists()
        if (!exists) await client.createBucket('uploads')
        return true
      },
      60_000,
      running,
    )
    // Single-request uploads only: a resumable session's Location header would name the
    // emulator's in-container address.
    disk = new GcsDisk({
      bucket: 'uploads',
      client,
      root: 'app',
      resumableThreshold: 64 * 1024 * 1024,
    })
  })

  afterAll(async () => {
    await server?.stop()
  })

  test('put/get/stat/exists/delete with metadata', async () => {
    const stored = await disk.put('tenants/t1/a.pdf', PDF, {
      contentType: 'application/pdf',
      originalName: 'Ré.pdf',
      metadata: { purpose: 'invoice' },
    })
    expect(await readAll(await disk.get('tenants/t1/a.pdf'))).toEqual(PDF)
    expect(await disk.stat('tenants/t1/a.pdf')).toMatchObject({
      sha256: stored.sha256,
      originalName: 'Ré.pdf',
      size: PDF.length,
      contentType: 'application/pdf',
      visibility: 'private',
    })
    const [raw] = await client.bucket('uploads').file('app/tenants/t1/a.pdf').getMetadata()
    expect(raw.metadata).toMatchObject({ u_purpose: 'invoice', sv_visibility: 'private' })
    expect(await disk.exists('tenants/t1/a.pdf')).toBe(true)
    await disk.delete('tenants/t1/a.pdf')
    await disk.delete('tenants/t1/a.pdf')
    expect(await disk.exists('tenants/t1/a.pdf')).toBe(false)
    await expect(disk.get('tenants/t1/a.pdf')).rejects.toBeInstanceOf(NotFoundError)
  })

  test('list pages with key cursors, also inside a tenant disk', async () => {
    const tenant = tenantDisk(disk, TENANT)
    for (let i = 0; i < 5; i++) await tenant.put(`docs/${i}`, String(i))
    await disk.put('tenants/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c/docs/0', 'other tenant')
    const seen: string[] = []
    let cursor: string | undefined
    for (let n = 0; n < 10; n++) {
      const page = await tenant.list('docs/', { limit: 2, ...(cursor ? { cursor } : {}) })
      seen.push(...page.items.map((i) => i.key))
      cursor = page.nextCursor
      if (!cursor) break
    }
    expect(seen).toEqual(['docs/0', 'docs/1', 'docs/2', 'docs/3', 'docs/4'])
  })

  test('copy and move rewrite server-side and keep metadata', async () => {
    await disk.put('c/a.pdf', PDF, { contentType: 'application/pdf', originalName: 'a.pdf' })
    expect(await disk.copy('c/a.pdf', 'c/b.pdf')).toMatchObject({
      key: 'c/b.pdf',
      originalName: 'a.pdf',
      contentType: 'application/pdf',
    })
    expect(await disk.move('c/b.pdf', 'c/d.pdf')).toMatchObject({ key: 'c/d.pdf' })
    expect(await disk.exists('c/b.pdf')).toBe(false)
    expect(await readAll(await disk.get('c/d.pdf'))).toEqual(PDF)
    await expect(disk.copy('c/missing', 'c/x')).rejects.toBeInstanceOf(NotFoundError)
  })
})
