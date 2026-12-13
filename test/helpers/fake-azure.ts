// An in-memory Azure Blob container behind a REAL ContainerClient: SAS generation runs the real
// SDK code offline, while every network call is answered from memory. Shared by the disk tests
// and the direct-upload header tests.
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { TokenCredential } from '@azure/identity'
import { ContainerClient, type StorageSharedKeyCredential } from '@azure/storage-blob'
import { expect } from 'vitest'

// Azurite's published development account (not a secret).
export const ACCOUNT = 'devstoreaccount1'
export const KEY: string =
  'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==' // trufflehog:ignore
export const NOW: Date = new Date('2026-11-14T12:00:00.000Z')

export interface FakeBlob {
  body: Buffer
  contentType?: string | undefined
  contentDisposition?: string | undefined
  metadata: Record<string, string>
  lastModified: Date
}

export const restError = (status: number, code: string): Error =>
  Object.assign(new Error(code), { name: 'RestError', statusCode: status, code })

/**
 * A real ContainerClient (so SAS generation is the real SDK code, offline) whose network
 * methods are answered from memory.
 */
export interface FakeAzure {
  container: ContainerClient
  blobs: Map<string, FakeBlob>
  blocks: Map<string, Map<string, Buffer>>
  failures: unknown[]
  stageBlock: (name: string, blockId: string, body: Buffer) => void
}

export function fakeContainer(credential: StorageSharedKeyCredential | TokenCredential): FakeAzure {
  const real = new ContainerClient(
    `https://${ACCOUNT}.blob.core.windows.net/files`,
    credential as StorageSharedKeyCredential,
  )
  const blobs = new Map<string, FakeBlob>()
  /** Uncommitted blocks per blob name (what Put Block with a part URL leaves behind). */
  const blocks = new Map<string, Map<string, Buffer>>()
  const failures: unknown[] = []
  const takeFailure = () => {
    const f = failures.shift()
    if (f) throw f
  }
  const container = Object.create(real) as ContainerClient
  Object.defineProperty(container, 'getBlockBlobClient', {
    value: (name: string) => {
      const blob = real.getBlockBlobClient(name)
      return Object.assign(Object.create(blob), {
        async uploadFile(
          path: string,
          options: {
            blobHTTPHeaders?: { blobContentType?: string; blobContentDisposition?: string }
            metadata?: Record<string, string>
          },
        ) {
          takeFailure()
          blobs.set(name, {
            body: await readFile(path),
            contentType: options.blobHTTPHeaders?.blobContentType,
            contentDisposition: options.blobHTTPHeaders?.blobContentDisposition,
            metadata: { ...options.metadata },
            lastModified: NOW,
          })
          return {}
        },
        async download() {
          takeFailure()
          const b = blobs.get(name)
          if (!b) throw restError(404, 'BlobNotFound')
          return { readableStreamBody: Readable.from([b.body]) }
        },
        async getProperties() {
          takeFailure()
          const b = blobs.get(name)
          if (!b) throw restError(404, 'BlobNotFound')
          return {
            contentLength: b.body.length,
            contentType: b.contentType,
            metadata: b.metadata,
            lastModified: b.lastModified,
          }
        },
        async deleteIfExists() {
          takeFailure()
          return { succeeded: blobs.delete(name) }
        },
        async getBlockList(kind: string) {
          takeFailure()
          expect(kind).toBe('uncommitted')
          const staged = blocks.get(name)
          if (!staged && !blobs.has(name)) throw restError(404, 'BlobNotFound')
          return {
            uncommittedBlocks: [...(staged ?? new Map()).entries()].map(([id, body]) => ({
              name: id,
              size: body.length,
            })),
          }
        },
        async commitBlockList(
          ids: string[],
          options: {
            blobHTTPHeaders?: { blobContentType?: string }
            metadata?: Record<string, string>
          },
        ) {
          takeFailure()
          const staged = blocks.get(name) ?? new Map<string, Buffer>()
          const parts = ids.map((id) => {
            const body = staged.get(id)
            if (!body) throw restError(400, 'InvalidBlockList')
            return body
          })
          blobs.set(name, {
            body: Buffer.concat(parts),
            contentType: options.blobHTTPHeaders?.blobContentType,
            metadata: { ...options.metadata },
            lastModified: NOW,
          })
          blocks.delete(name) // committing discards every other uncommitted block
          return {}
        },
      })
    },
  })
  Object.defineProperty(container, 'listBlobsFlat', {
    value: (options: { prefix: string }) => ({
      byPage: (page: { maxPageSize: number; continuationToken?: string }) => {
        const all = [...blobs.keys()].filter((k) => k.startsWith(options.prefix)).sort()
        const start = page.continuationToken ? Number(page.continuationToken) : 0
        const names = all.slice(start, start + page.maxPageSize)
        const next = start + page.maxPageSize < all.length ? String(start + page.maxPageSize) : ''
        return (async function* () {
          takeFailure()
          yield {
            continuationToken: next,
            segment: {
              blobItems: names.map((n) => {
                const b = blobs.get(n) as FakeBlob
                return {
                  name: n,
                  metadata: b.metadata,
                  properties: {
                    contentLength: b.body.length,
                    contentType: b.contentType,
                    lastModified: b.lastModified,
                  },
                }
              }),
            },
          }
        })()
      },
    }),
  })
  /** What the browser's part PUT does. */
  const stageBlock = (name: string, blockId: string, body: Buffer): void => {
    const staged = blocks.get(name) ?? new Map<string, Buffer>()
    staged.set(blockId, body)
    blocks.set(name, staged)
  }
  return { container, blobs, blocks, failures, stageBlock }
}
