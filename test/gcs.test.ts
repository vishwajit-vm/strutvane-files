import { tenantDisk } from '@strutvane/framework'
import { NotFoundError } from '@strutvane/framework/core'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { isCopying, isPresigning, isResumable, isSpoolAware } from '../src/disk.ts'
import { StorageUnavailableError, UnsafeKeyError } from '../src/errors.ts'
import { createGcsClient } from '../src/gcs/client.ts'
import { GcsDisk, type GcsDiskOptions } from '../src/gcs/disk.ts'
import { apiError, CLIENT_EMAIL, fakeGcs, NOW } from './helpers/fake-gcs.ts'
import { PDF } from './helpers/fixtures.ts'
import { readAll } from './helpers/memory-disk.ts'

const fastRetry = { sleep: async () => {}, attempts: 3 }
const TENANT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'

function gcsDisk(options: Partial<Omit<GcsDiskOptions, 'client'>> = {}) {
  const fake = fakeGcs()
  const disk = new GcsDisk({
    bucket: 'uploads',
    client: fake.client,
    retry: fastRetry,
    now: () => NOW,
    ...options,
  })
  return { ...fake, disk }
}

describe('GcsDisk (in-memory objects behind the real Storage client)', () => {
  // The signer refuses an expiry in the real past, so the system clock follows the test clock.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  test('implements the optional capabilities it claims (and not resumable uploads)', () => {
    const { disk } = gcsDisk()
    expect(isSpoolAware(disk)).toBe(true)
    expect(isPresigning(disk)).toBe(true)
    expect(isCopying(disk)).toBe(true)
    expect(isResumable(disk)).toBe(false)
  })

  test('put/get/stat/exists/delete round trip with metadata, inside the root', async () => {
    const { disk, objects } = gcsDisk({ root: 'app' })
    const stored = await disk.put('tenants/t1/a.pdf', PDF, {
      contentType: 'application/pdf',
      originalName: 'Ré.pdf',
      contentDisposition: 'attachment',
      metadata: { purpose: 'invoice' },
    })
    expect(stored).toMatchObject({
      disk: 'gcs',
      key: 'tenants/t1/a.pdf',
      size: PDF.length,
      visibility: 'private',
      contentType: 'application/pdf',
    })
    const raw = objects.get('app/tenants/t1/a.pdf')
    expect(raw?.metadata).toMatchObject({
      sv_visibility: 'private',
      sv_name: 'R%C3%A9.pdf',
      u_purpose: 'invoice',
    })
    expect(raw?.contentDisposition).toBe('attachment')
    expect(await readAll(await disk.get('tenants/t1/a.pdf'))).toEqual(PDF)
    expect(await disk.stat('tenants/t1/a.pdf')).toEqual({ ...stored, originalName: 'Ré.pdf' })
    expect(await disk.exists('tenants/t1/a.pdf')).toBe(true)
    await disk.delete('tenants/t1/a.pdf')
    await disk.delete('tenants/t1/a.pdf') // idempotent
    expect(await disk.stat('tenants/t1/a.pdf')).toBeUndefined()
    expect(await disk.exists('tenants/t1/a.pdf')).toBe(false)
    await expect(disk.get('tenants/t1/a.pdf')).rejects.toBeInstanceOf(NotFoundError)
  })

  test('reads are pinned to the generation stat saw', async () => {
    const { disk, reads, objects } = gcsDisk()
    await disk.put('a.txt', 'one')
    const stream = await disk.get('a.txt')
    expect(reads.at(-1)).toBe(objects.get('a.txt')?.generation)
    expect(new TextDecoder().decode(await readAll(stream))).toBe('one')
  })

  test('large files use a resumable session; small ones a single request', async () => {
    const { disk, calls } = gcsDisk({ resumableThreshold: 4 })
    await disk.put('small.txt', 'abcd')
    await disk.put('big.txt', 'abcde')
    expect(calls.filter((c) => c.startsWith('upload'))).toEqual(['upload', 'upload:resumable'])
  })

  test('unsafe keys, prefixes and roots are refused before any request', async () => {
    const { disk, calls } = gcsDisk()
    for (const key of ['../x', '/a', 'a\\b', 'a\u0000b']) {
      await expect(disk.put(key, 'x')).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(disk.get(key)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(disk.delete(key)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(disk.temporaryUrl(key)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(
        disk.presignUpload(key, { contentType: 'x/y', contentLength: 1 }),
      ).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(disk.copy('a', key)).rejects.toBeInstanceOf(UnsafeKeyError)
      await expect(disk.move(key, 'a')).rejects.toBeInstanceOf(UnsafeKeyError)
    }
    await expect(disk.list('..')).rejects.toBeInstanceOf(UnsafeKeyError)
    expect(calls).toEqual([])
    expect(() => gcsDisk({ root: '../x' })).toThrow(UnsafeKeyError)
    expect(() => new GcsDisk({ bucket: '', client: fakeGcs().client })).toThrow(/bucket/)
  })

  test('429 and 5xx are retried; exhausted → STORAGE_UNAVAILABLE; 4xx are not retried', async () => {
    const { disk, failures, objects } = gcsDisk()
    failures.push(apiError(503))
    await disk.put('a.txt', 'x') // the second attempt re-sends the whole file
    expect(objects.get('a.txt')?.body.toString()).toBe('x')
    failures.push(apiError(429), apiError(500), apiError(503))
    const unavailable = await disk.stat('a.txt').catch((e: unknown) => e)
    expect(unavailable).toBeInstanceOf(StorageUnavailableError)
    expect((unavailable as StorageUnavailableError).status).toBe(503)
    const denied = apiError(403, 'Forbidden')
    failures.push(denied)
    await expect(disk.get('a.txt')).rejects.toBe(denied)
    failures.push(denied)
    await expect(disk.delete('a.txt')).rejects.toBe(denied)
    failures.push(apiError(404))
    await expect(disk.delete('a.txt')).resolves.toBeUndefined()
    const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    failures.push(reset)
    await expect(disk.exists('a.txt')).resolves.toBe(true) // a reset is retried
  })

  test('list pages with metadata; the cursor is a key inside the prefix', async () => {
    const { disk, calls } = gcsDisk({ root: 'r' })
    for (const k of ['p/1', 'p/2', 'p/3', 'q/1']) await disk.put(k, k)
    calls.length = 0
    const first = await disk.list('p/', { limit: 2 })
    expect(first.items.map((i) => i.key)).toEqual(['p/1', 'p/2'])
    expect(first.items[0]?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(first.nextCursor).toBe('p/3')
    expect(calls).toEqual(['getFiles']) // metadata comes with the listing, no stat per item
    const second = await disk.list('p/', first.nextCursor ? { cursor: first.nextCursor } : {})
    expect(second.items.map((i) => i.key)).toEqual(['p/3'])
    expect(second.nextCursor).toBeUndefined()
    await expect(disk.list('p/', { cursor: 'q/1' })).rejects.toThrow(/cursor/)
    await expect(disk.list('p/', { cursor: 'p/../q' })).rejects.toBeInstanceOf(UnsafeKeyError)
  })

  test('list keeps reading short pages until it has a full page', async () => {
    const { disk, pageSize } = gcsDisk()
    for (let i = 0; i < 7; i++) await disk.put(`k/${i}`, 'x')
    pageSize.value = 2 // the server answers two items at a time
    const page = await disk.list('k/', { limit: 5 })
    expect(page.items.map((i) => i.key)).toEqual(['k/0', 'k/1', 'k/2', 'k/3', 'k/4'])
    expect(page.nextCursor).toBe('k/5')
    const rest = await disk.list('k/', { limit: 5, cursor: 'k/5' })
    expect(rest.items.map((i) => i.key)).toEqual(['k/5', 'k/6'])
    expect(rest.nextCursor).toBeUndefined()
  })

  test("pagination works inside the framework's tenantDisk, and never leaves the tenant", async () => {
    const { disk } = gcsDisk()
    const other = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c'
    await disk.put(`tenants/${other}/docs/0`, 'theirs')
    const tenant = tenantDisk(disk, TENANT)
    for (let i = 0; i < 5; i++) await tenant.put(`docs/${i}`, String(i))
    const seen: string[] = []
    let cursor: string | undefined
    for (let n = 0; n < 10; n++) {
      const page = await tenant.list('docs/', { limit: 2, ...(cursor ? { cursor } : {}) })
      seen.push(...page.items.map((i) => i.key))
      cursor = page.nextCursor
      if (!cursor) break
    }
    expect(seen).toEqual(['docs/0', 'docs/1', 'docs/2', 'docs/3', 'docs/4'])
    // A cursor pointing into another tenant is refused, not followed.
    await expect(tenant.list('docs/', { cursor: `../${other}/docs/0` })).rejects.toThrow(/cursor/)
    await expect(
      tenant.list('docs/', { cursor: `docs/../../${other}/docs/0` }),
    ).rejects.toBeInstanceOf(UnsafeKeyError)
  })

  test('url(): public files with a publicUrl only', async () => {
    const { disk } = gcsDisk({ publicUrl: 'https://cdn.example.com/', root: 'app' })
    await disk.put('pub/a.png', 'x', { visibility: 'public' })
    await disk.put('priv.pdf', 'x')
    expect(await disk.url('pub/a.png')).toBe('https://cdn.example.com/app/pub/a.png')
    await expect(disk.url('priv.pdf')).rejects.toThrow(/no public URL/)
    await expect(disk.url('missing')).rejects.toBeInstanceOf(NotFoundError)
    const { disk: noCdn } = gcsDisk()
    await noCdn.put('pub.png', 'x', { visibility: 'public' })
    // Without a CDN there is no public URL: a bucket-wide public grant would expose private files.
    await expect(noCdn.url('pub.png')).rejects.toThrow(/no public URL/)
  })

  test('V4 download URLs: read only, 5 minutes by default, clamped, response overrides', async () => {
    const { disk } = gcsDisk({ maxExpirySeconds: 600, root: 'app' })
    const url = new URL(
      await disk.temporaryUrl('tenants/t1/a.pdf', {
        contentDisposition: 'attachment; filename="a.pdf"',
        contentType: 'application/pdf',
      }),
    )
    expect(url.origin).toBe('https://storage.googleapis.com')
    expect(url.pathname).toBe('/uploads/app/tenants/t1/a.pdf')
    expect(url.searchParams.get('X-Goog-Algorithm')).toBe('GOOG4-RSA-SHA256')
    expect(url.searchParams.get('X-Goog-Credential')).toContain(CLIENT_EMAIL)
    expect(url.searchParams.get('X-Goog-Date')).toBe('20261114T120000Z')
    expect(url.searchParams.get('X-Goog-Expires')).toBe('300')
    expect(url.searchParams.get('X-Goog-SignedHeaders')).toBe('host')
    expect(url.searchParams.get('response-content-disposition')).toBe(
      'attachment; filename="a.pdf"',
    )
    expect(url.searchParams.get('response-content-type')).toBe('application/pdf')
    expect(url.searchParams.get('X-Goog-Signature')).toMatch(/^[0-9a-f]+$/)
    const long = new URL(await disk.temporaryUrl('a.pdf', { expiresInSeconds: 99_999 }))
    expect(long.searchParams.get('X-Goog-Expires')).toBe('600')
    await expect(disk.temporaryUrl('a.pdf', { expiresInSeconds: 0 })).rejects.toThrow(RangeError)
  })

  test('maxExpirySeconds can never exceed the 7 days V4 allows', () => {
    expect(() => gcsDisk({ maxExpirySeconds: 604_801 })).toThrow(/7 days/)
    expect(() => gcsDisk({ maxExpirySeconds: 0 })).toThrow(RangeError)
    expect(() => gcsDisk({ maxExpirySeconds: 604_800 })).not.toThrow()
  })

  test('presigned uploads: create only, exact size, type and metadata all signed', async () => {
    const { disk } = gcsDisk({ root: 'app' })
    const target = await disk.presignUpload('staging/tenants/t1/u.pdf', {
      contentType: 'application/pdf',
      contentLength: 10,
      originalName: 'u.pdf',
    })
    expect(target.method).toBe('PUT')
    expect(target.headers).toEqual({
      'content-type': 'application/pdf',
      'x-goog-if-generation-match': '0',
      'x-goog-content-length-range': '10,10',
      'x-goog-meta-sv_visibility': 'private',
      'x-goog-meta-sv_created': NOW.toISOString(),
      'x-goog-meta-sv_name': 'u.pdf',
    })
    const url = new URL(target.url)
    expect(url.pathname).toBe('/uploads/app/staging/tenants/t1/u.pdf')
    const signed = (url.searchParams.get('X-Goog-SignedHeaders') ?? '').split(';')
    for (const header of Object.keys(target.headers)) expect(signed).toContain(header)
    expect(target.expiresAt).toBe('2026-11-14T12:05:00.000Z')
    for (const contentLength of [1.5, -1, Number.NaN])
      await expect(
        disk.presignUpload('a', { contentType: 'x/y', contentLength }),
      ).rejects.toBeInstanceOf(RangeError)
  })

  test('copy and move stay inside the bucket and keep metadata', async () => {
    const { disk, objects } = gcsDisk({ root: 'app' })
    await disk.put('a.pdf', PDF, { contentType: 'application/pdf', originalName: 'a.pdf' })
    const copied = await disk.copy('a.pdf', 'b.pdf')
    expect(copied).toMatchObject({ key: 'b.pdf', size: PDF.length, originalName: 'a.pdf' })
    expect(objects.has('app/a.pdf')).toBe(true)
    const moved = await disk.move('b.pdf', 'c.pdf')
    expect(moved).toMatchObject({ key: 'c.pdf', contentType: 'application/pdf' })
    expect(objects.has('app/b.pdf')).toBe(false)
    expect(await readAll(await disk.get('c.pdf'))).toEqual(PDF)
    await expect(disk.copy('missing', 'x')).rejects.toBeInstanceOf(NotFoundError)
    await expect(disk.move('missing', 'x')).rejects.toBeInstanceOf(NotFoundError)
    // Moving onto itself keeps the file (copy-then-delete would lose it).
    expect(await disk.move('c.pdf', 'c.pdf')).toMatchObject({ key: 'c.pdf' })
    expect(objects.has('app/c.pdf')).toBe(true)
    await expect(disk.move('gone', 'gone')).rejects.toBeInstanceOf(NotFoundError)
  })

  test('move deletes only the version it copied: a newer write to the source survives', async () => {
    const { disk, objects, hooks } = gcsDisk()
    await disk.put('a.txt', 'old')
    hooks.before = (call) => {
      if (call !== 'delete') return
      hooks.before = undefined
      // Another writer replaces the source between the copy and the delete.
      const current = objects.get('a.txt')
      if (current) objects.set('a.txt', { ...current, body: Buffer.from('new'), generation: 999 })
    }
    await disk.move('a.txt', 'b.txt')
    expect(objects.get('b.txt')?.body.toString()).toBe('old')
    expect(objects.get('a.txt')?.body.toString()).toBe('new') // kept, not deleted
  })

  test('a move with a missing source fails even when the target exists', async () => {
    const { disk } = gcsDisk()
    await disk.put('b.txt', 'unrelated')
    await expect(disk.move('a.txt', 'b.txt')).rejects.toBeInstanceOf(NotFoundError)
  })

  test('list: too many short pages is an error, never a silently complete listing', async () => {
    const { disk, pageSize } = gcsDisk()
    for (let i = 0; i < 30; i++) await disk.put(`k/${String(i).padStart(2, '0')}`, 'x')
    pageSize.value = 1
    await expect(disk.list('k/', { limit: 25 })).rejects.toBeInstanceOf(StorageUnavailableError)
  })

  test('list skips objects with names this disk cannot address (they never become the cursor)', async () => {
    const { disk, objects } = gcsDisk()
    await disk.put('k/1', 'x')
    await disk.put('k/3', 'x')
    const written = objects.get('k/1')
    if (written) objects.set('k/2/../evil', { ...written }) // written by another tool
    const page = await disk.list('k/', { limit: 1 })
    expect(page.items.map((i) => i.key)).toEqual(['k/1'])
    expect(page.nextCursor).toBe('k/3')
    expect((await disk.list('k/')).items.map((i) => i.key)).toEqual(['k/1', 'k/3'])
  })

  test('signing at the 7-day cap uses one clock reading', async () => {
    let ticks = 0
    // A clock that moves on by a second every time it is read.
    const { disk } = gcsDisk({
      maxExpirySeconds: 604_800,
      now: () => new Date(NOW.getTime() + 1000 * ticks++),
    })
    const url = new URL(await disk.temporaryUrl('a.pdf', { expiresInSeconds: 604_800 }))
    expect(url.searchParams.get('X-Goog-Expires')).toBe('604800')
    const upload = await disk.presignUpload('u', {
      contentType: 'x/y',
      contentLength: 1,
      expiresInSeconds: 604_800,
    })
    expect(new URL(upload.url).searchParams.get('X-Goog-Expires')).toBe('604800')
  })

  test('an aborted upload stops before anything is stored', async () => {
    const { disk, objects } = gcsDisk()
    const controller = new AbortController()
    controller.abort()
    await expect(disk.put('a.txt', 'x', { signal: controller.signal })).rejects.toThrow()
    expect(objects.size).toBe(0)
  })
})

describe('createGcsClient', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test('ADC by default, client retries off', () => {
    const client = createGcsClient({ projectId: 'p' })
    expect(client.projectId).toBe('p')
    expect(client.retryOptions.autoRetry).toBe(false)
  })

  test('a key file path is accepted; key material never is, raw or base64', () => {
    const raw = '{"type":"service_account","private_key":"x"}'
    expect(() => createGcsClient({ keyFilename: '/run/secrets/gcs-key.json' })).not.toThrow()
    expect(() => createGcsClient({ keyFilename: 'C:\\keys\\gcs.json' })).not.toThrow()
    for (const keyFilename of [
      raw,
      '  {',
      'x private_key y',
      Buffer.from(raw).toString('base64'),
      Buffer.from(raw).toString('base64url'),
      '-----BEGIN PRIVATE KEY-----',
      `/${'a'.repeat(1100)}`,
    ]) {
      const error = (() => {
        try {
          createGcsClient({ keyFilename })
        } catch (e) {
          return e
        }
        return undefined
      })()
      expect(error).toBeInstanceOf(TypeError)
      // The message names the setting and the fix, never the value.
      expect((error as Error).message).toMatch(/keyFilename must be the path/)
      expect((error as Error).message).not.toContain(keyFilename.slice(0, 20))
    }
  })

  test('GOOGLE_APPLICATION_CREDENTIALS holding a key (not a path) is refused', () => {
    vi.stubEnv(
      'GOOGLE_APPLICATION_CREDENTIALS',
      Buffer.from('{"private_key":"x"}').toString('base64'),
    )
    expect(() => createGcsClient()).toThrow(/GOOGLE_APPLICATION_CREDENTIALS must be the path/)
    vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', '/run/secrets/gcs.json')
    expect(() => createGcsClient()).not.toThrow()
  })

  test('endpoints: Google hosts, loopback emulators, others only when opted in', () => {
    expect(() => createGcsClient({ apiEndpoint: 'http://127.0.0.1:4443' })).not.toThrow()
    expect(() =>
      createGcsClient({ apiEndpoint: 'https://storage-acme.p.googleapis.com' }),
    ).not.toThrow()
    expect(() =>
      createGcsClient({ apiEndpoint: 'https://storage.us-east1.rep.googleapis.com' }),
    ).not.toThrow()
    // The client sends an OAuth token with every request: not to a host that isn't Google's.
    expect(() => createGcsClient({ apiEndpoint: 'https://gcs-proxy.example.net' })).toThrow(
      /not a Google API host/,
    )
    expect(() => createGcsClient({ apiEndpoint: 'https://googleapis.com.evil.net' })).toThrow(
      /not a Google API host/,
    )
    expect(() =>
      createGcsClient({ apiEndpoint: 'https://gcs-proxy.example.net', allowCustomEndpoint: true }),
    ).not.toThrow()
    expect(() => createGcsClient({ apiEndpoint: 'http://storage.example.com' })).toThrow(/https/)
    expect(() => createGcsClient({ apiEndpoint: 'http://10.0.0.5:4443' })).toThrow(/https/)
    expect(() => createGcsClient({ apiEndpoint: 'not a url' })).toThrow(/URL/)
  })

  test('STORAGE_EMULATOR_HOST (which the Google client obeys) passes the same check', () => {
    vi.stubEnv('STORAGE_EMULATOR_HOST', 'http://10.0.0.5:4443')
    expect(() => createGcsClient()).toThrow(/STORAGE_EMULATOR_HOST must use https/)
    vi.stubEnv('STORAGE_EMULATOR_HOST', 'https://gcs-proxy.example.net')
    expect(() => createGcsClient()).toThrow(/STORAGE_EMULATOR_HOST "gcs-proxy.example.net"/)
    vi.stubEnv('STORAGE_EMULATOR_HOST', 'http://localhost:4443')
    expect(() => createGcsClient()).not.toThrow()
  })
})
