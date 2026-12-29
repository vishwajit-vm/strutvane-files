// The small pieces the upload binding is built from: rule fingerprints and their storage, the
// staging key layout, the inline allow-list, and public URLs decided by the record.
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NotFoundError } from '@strutvane/framework/core'
import * as fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { STAGING_PREFIX, stagingKey } from '../src/keys.ts'
import { createFileManager } from '../src/manager.ts'
import { ACTIVE_CONTENT, isSafeInline, SAFE_INLINE_TYPES } from '../src/mime.ts'
import { MemoryFileStore } from '../src/records.ts'
import { parseStoredRules, resolveRules, rulesFingerprint, serializeRules } from '../src/rules.ts'
import { PDF } from './helpers/fixtures.ts'
import { MemoryDisk } from './helpers/memory-disk.ts'

describe('rulesFingerprint', () => {
  test('equal rules give equal fingerprints whatever the key order, accept order or case', () => {
    expect(rulesFingerprint({ accept: ['image/*', 'application/pdf'], maxSize: '2MB' })).toBe(
      rulesFingerprint({ maxSize: 2 * 1024 * 1024, accept: ['APPLICATION/PDF', 'image/*'] }),
    )
    expect(rulesFingerprint(undefined)).toBe(rulesFingerprint({}))
    expect(rulesFingerprint(resolveRules({}))).toBe(rulesFingerprint({}))
  })

  test('any difference in a rule gives a different fingerprint', () => {
    const base = { accept: ['image/*'], maxSize: 1000 } as const
    const variants = [
      { ...base, maxSize: 1001 },
      { ...base, minSize: 2 },
      { ...base, accept: ['image/png'] },
      { ...base, allowActiveContent: true },
      { ...base, allowExecutables: true },
      { ...base, image: { maxWidth: 10 } },
      { ...base, image: { stripMetadata: false } },
    ]
    const prints = new Set([base, ...variants].map((r) => rulesFingerprint(r)))
    expect(prints.size).toBe(variants.length + 1)
    expect(rulesFingerprint(base)).toMatch(/^[0-9a-f]{64}$/)
  })

  test('stored rules come back only when they still match their fingerprint', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.boolean(),
        fc.constantFrom(['image/*'], ['application/pdf', 'text/plain'], ['*/*']),
        (maxSize, strip, accept) => {
          const rules = resolveRules({ maxSize, accept, image: { stripMetadata: strip } })
          const text = serializeRules(rules)
          expect(parseStoredRules(text, rulesFingerprint(rules))).toEqual(rules)
          expect(parseStoredRules(text, 'f'.repeat(64))).toBeUndefined()
        },
      ),
    )
    const print = rulesFingerprint({})
    for (const broken of ['', 'null', '[]', '42', '{"maxSize":-1}', '{"accept":[]}', '{'])
      expect(parseStoredRules(broken, print)).toBeUndefined()
  })
})

describe('staging keys and inline types', () => {
  test('staging keys sit under their own prefix and keep the key safe', () => {
    expect(stagingKey('tenants/t1/docs/a.pdf')).toBe('staging/tenants/t1/docs/a.pdf')
    expect(STAGING_PREFIX).toBe('staging/')
    expect(() => stagingKey('../a')).toThrow()
  })

  test('active content is never inline; parameters and case are ignored', () => {
    for (const type of ACTIVE_CONTENT) expect(isSafeInline(type)).toBe(false)
    for (const type of SAFE_INLINE_TYPES) expect(ACTIVE_CONTENT.has(type)).toBe(false)
    expect(isSafeInline('Application/PDF; x=1')).toBe(true)
    expect(isSafeInline('text/plain')).toBe(false)
    expect(isSafeInline('application/zip')).toBe(false)
  })
})

describe('FileManager.url: visibility comes from the record', () => {
  let tempDir = ''
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sv-files-url-'))
  })
  afterEach(async () => {
    expect(await readdir(tempDir)).toEqual([])
    await rm(tempDir, { recursive: true, force: true })
  })

  test('public records get the disk URL; private, unknown and foreign ones are 404', async () => {
    const disk = new MemoryDisk('m')
    const files = createFileManager({
      disks: { m: disk },
      defaultDisk: 'm',
      store: new MemoryFileStore(),
      tempDir,
    })
    const pub = await files.store({
      body: PDF,
      tenantId: 't1',
      resource: 'r',
      visibility: 'public',
    })
    const priv = await files.store({ body: PDF, tenantId: 't1', resource: 'r' })
    expect(await files.url('t1', pub.id)).toBe(`https://cdn.test/${pub.key}`)
    // Even if the stored object claimed to be public, the record decides.
    const object = disk.objects.get(priv.key)
    if (object) object.file = { ...object.file, visibility: 'public' }
    await expect(files.url('t1', priv.id)).rejects.toBeInstanceOf(NotFoundError)
    await expect(files.url('t2', pub.id)).rejects.toBeInstanceOf(NotFoundError)
    await expect(files.url('t1', '0190aaaa-bbbb-7ccc-8ddd-999999999999')).rejects.toBeInstanceOf(
      NotFoundError,
    )
  })
})
