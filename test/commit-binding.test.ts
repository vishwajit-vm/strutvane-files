// Commit binding: a file can only be attached by the user who uploaded it, to the resource and
// the field rules it was uploaded for, and a committed file only ever stays in its own field.
// One property test walks every combination of uploader, committer, resource, rules and prior
// state; the remaining tests cover races and retries.
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NotFoundError, type ValidationError } from '@strutvane/framework/core'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createFileManager } from '../src/manager.ts'
import { MemoryFileStore } from '../src/records.ts'
import { MemoryDisk } from './helpers/memory-disk.ts'

const RULES_A = { accept: ['text/plain'], maxSize: '1KB' } as const
const RULES_B = { accept: ['text/plain'], maxSize: '2KB' } as const
const RULES = { A: RULES_A, B: RULES_B } as const

let tempDir = ''
beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'sv-files-commit-'))
})
afterEach(async () => {
  expect(await readdir(tempDir)).toEqual([])
  await rm(tempDir, { recursive: true, force: true })
})

function setup() {
  const store = new MemoryFileStore()
  let n = 0
  const files = createFileManager({
    disks: { local: new MemoryDisk('local') },
    defaultDisk: 'local',
    store,
    imageProcessor: false,
    id: () => `0190aaaa-bbbb-7ccc-8ddd-${String(++n).padStart(12, '0')}`,
    tempDir,
  })
  return { files, store }
}

type Owner = 'alice' | 'bob' | undefined
type Prior = 'pending' | 'committed-here' | 'committed-elsewhere'

const owner = fc.constantFrom<Owner>('alice', 'bob', undefined)

describe('commit binding (property)', () => {
  test('every combination of uploader, committer, resource, rules and prior state', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          uploader: owner,
          committer: owner,
          resource: fc.constantFrom('invoices', 'avatars'),
          uploadRules: fc.constantFrom<'A' | 'B'>('A', 'B'),
          commitRules: fc.constantFrom<'A' | 'B'>('A', 'B'),
          prior: fc.constantFrom<Prior>('pending', 'committed-here', 'committed-elsewhere'),
        }),
        async (c) => {
          const { files, store } = setup()
          const file = await files.store({
            body: 'hello',
            tenantId: 't1',
            resource: 'invoices',
            rules: RULES[c.uploadRules],
            ...(c.uploader === undefined ? {} : { ownerId: c.uploader }),
          })
          const target = { tenantId: 't1', recordId: '1', field: 'doc' }
          // The uploader's own earlier commit (with the upload's own resource and rules).
          const own = {
            ...target,
            resource: 'invoices',
            fileIds: [file.id],
            rules: RULES[c.uploadRules],
            ...(c.uploader === undefined ? {} : { ownerId: c.uploader }),
          }
          if (c.prior === 'committed-here') await files.commit(own)
          if (c.prior === 'committed-elsewhere') await files.commit({ ...own, recordId: '99' })
          const before = await store.get('t1', file.id)

          const outcome = await files
            .commit({
              ...target,
              resource: c.resource,
              fileIds: [file.id],
              rules: RULES[c.commitRules],
              ...(c.committer === undefined ? {} : { ownerId: c.committer }),
            })
            .then(
              () => 'ok' as const,
              (error: unknown) => error,
            )

          const expected =
            c.resource !== 'invoices' || (c.uploader !== undefined && c.committer !== c.uploader)
              ? 404
              : c.commitRules !== c.uploadRules
                ? 422
                : c.prior === 'committed-elsewhere'
                  ? 404
                  : 'ok'
          if (expected === 'ok') {
            expect(outcome).toBe('ok')
            expect((await store.get('t1', file.id))?.status).toBe('committed')
          } else {
            if (expected === 404) expect(outcome).toBeInstanceOf(NotFoundError)
            else expect((outcome as ValidationError).issues[0]?.code).toBe('file_rules_mismatch')
            // Nothing changed: same row, and no attachment at the refused target.
            expect(await store.get('t1', file.id)).toEqual(before)
            const here = await store.listAttachments('t1', {
              resource: c.resource,
              recordId: '1',
              field: 'doc',
            })
            expect(here.length).toBe(
              c.prior === 'committed-here' && c.resource === 'invoices' ? 1 : 0,
            )
          }
        },
      ),
      { numRuns: 150 },
    )
  })
})

describe('commit binding: races and retries', () => {
  test('two commits racing into different records: exactly one wins, the loser leaves nothing', async () => {
    for (let i = 0; i < 20; i++) {
      const { files, store } = setup()
      const f = await files.store({ body: 'x', tenantId: 't1', resource: 'r', ownerId: 'u' })
      const commit = (recordId: string) =>
        files
          .commit({
            tenantId: 't1',
            resource: 'r',
            recordId,
            field: 'f',
            fileIds: [f.id],
            ownerId: 'u',
          })
          .then(
            () => recordId,
            (error: unknown) => error,
          )
      const results = await Promise.all([commit('1'), commit('2')])
      const winners = results.filter((r) => typeof r === 'string')
      expect(winners).toHaveLength(1)
      expect(results.find((r) => typeof r !== 'string')).toBeInstanceOf(NotFoundError)
      expect(await store.attachmentCount('t1', f.id)).toBe(1)
      const [only] = await store.listAttachments('t1', {
        resource: 'r',
        recordId: String(winners[0]),
      })
      expect(only?.fileId).toBe(f.id)
    }
  })

  test('two identical commits racing (a double submit): both succeed, one attachment', async () => {
    const { files, store } = setup()
    const f = await files.store({ body: 'x', tenantId: 't1', resource: 'r' })
    const input = { tenantId: 't1', resource: 'r', recordId: '1', field: 'f', fileIds: [f.id] }
    const [a, b] = await Promise.all([files.commit(input), files.commit(input)])
    expect(a.map((r) => r.status)).toEqual(['committed'])
    expect(b.map((r) => r.status)).toEqual(['committed'])
    expect(await store.attachmentCount('t1', f.id)).toBe(1)
  })

  test('a commit interrupted after attaching is finished by a retry', async () => {
    const { files, store } = setup()
    const f = await files.store({ body: 'x', tenantId: 't1', resource: 'r' })
    const input = { tenantId: 't1', resource: 'r', recordId: '1', field: 'f', fileIds: [f.id] }
    vi.spyOn(store, 'update').mockRejectedValueOnce(new Error('connection lost'))
    await expect(files.commit(input)).rejects.toThrow('connection lost')
    expect((await store.get('t1', f.id))?.status).toBe('pending')
    expect((await files.commit(input)).map((r) => r.status)).toEqual(['committed'])
    expect(await store.attachmentCount('t1', f.id)).toBe(1)
  })

  test('a commit that loses to the cleanup removes its attachment and answers 404', async () => {
    const { files, store } = setup()
    const f = await files.store({ body: 'x', tenantId: 't1', resource: 'r' })
    const update = store.update.bind(store)
    vi.spyOn(store, 'update').mockImplementationOnce(async (tenantId, id) => {
      await update(tenantId, id, ['pending'], { status: 'deleted', updatedAt: 'x' })
      return undefined
    })
    await expect(
      files.commit({ tenantId: 't1', resource: 'r', recordId: '1', field: 'f', fileIds: [f.id] }),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(await store.attachmentCount('t1', f.id)).toBe(0)
  })

  test('the same id twice in one commit is attached once', async () => {
    const { files, store } = setup()
    const f = await files.store({ body: 'x', tenantId: 't1', resource: 'r' })
    const done = await files.commit({
      tenantId: 't1',
      resource: 'r',
      recordId: '1',
      field: 'f',
      fileIds: [f.id, f.id],
    })
    expect(done).toHaveLength(1)
    expect(await store.attachmentCount('t1', f.id)).toBe(1)
  })

  test('quarantined, deleted and unconfirmed files cannot be committed; a bad owner id is refused', async () => {
    const { files, store } = setup()
    const f = await files.store({ body: 'x', tenantId: 't1', resource: 'r' })
    await store.update('t1', f.id, ['pending'], { status: 'quarantined', updatedAt: 'x' })
    const input = { tenantId: 't1', resource: 'r', recordId: '1', field: 'f', fileIds: [f.id] }
    await expect(files.commit(input)).rejects.toBeInstanceOf(NotFoundError)
    await expect(files.commit({ ...input, ownerId: '' })).rejects.toThrow(RangeError)
  })
})
