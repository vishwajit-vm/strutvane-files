# @strutvane/storage

[![npm](https://img.shields.io/npm/v/@strutvane/storage)](https://www.npmjs.com/package/@strutvane/storage)

**File uploads that are safe by default:** cloud disks (AWS S3, Cloudflare R2, MinIO, Azure Blob), file and image fields, magic-byte type checks, image decoding with a decompression-bomb guard, EXIF/GPS stripping, virus scanning, per-tenant quotas, attachments with orphan cleanup, and presigned direct-to-cloud uploads.

Part of [Strutvane](https://github.com/vishwajit-vm/strutvane). Spec: [RFC-0002](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0002-file-storage-and-uploads.md). Status: preparing the first release, `0.1.0`; it works with `@strutvane/framework` 0.4, 0.5, 0.6 or 0.7. Formerly named `@strutvane/files` (never published under that name).

## What it does for you (in plain words)

| You upload… | What happens |
|---|---|
| `invoice.pdf` that is really an `.exe` | Refused. The type comes from the file's bytes, never its name or the browser. |
| A 50 KB PNG that claims to be 50 000 × 50 000 pixels | Refused from its header, before a single pixel is decoded. |
| A phone photo with your home's GPS location inside | Stored without it. Metadata is stripped; the photo keeps its rotation. |
| An SVG with a `<script>` | Refused, even if you allowed `image/*`. Opt in explicitly, and it is always served as a download. |
| `../../etc/passwd` as a file name | Kept for display only (`passwd`). Storage keys are UUIDs the server generates. |
| A file while the virus scanner is down | Refused with a 503 (fail closed), or stored hidden until scanned — your choice. |
| A file while S3 is throttling | Retried with backoff and jitter, then a clean 503 with `Retry-After`. Nothing half-saved. |
| Tenant B guessing tenant A's file id | `404 Not Found`, never `403` (that would confirm it exists). |
| A form that never gets saved | The orphaned file is deleted by the cleanup job. |
| Someone else's file id in your form | `404`. A file is bound to the user, resource and field rules it was uploaded with, and stays in the field it was saved to. |
| A direct upload that sends its own `Content-Type`, `Content-Disposition` or metadata | Ignored. The browser writes to a staging key; the served file is written by the server with its own headers. |

## Install

```bash
npm install @strutvane/storage
# then only what you use:
npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner   # S3, R2, MinIO
npm install @azure/storage-blob @azure/identity                 # Azure Blob
npm install sharp                                               # images
```

## Quick start

```ts
import { createFileManager, createQuotaGuard, MemoryFileStore, MemoryQuotaCounter } from '@strutvane/storage'
import { S3Disk, createS3Client } from '@strutvane/storage/s3'

const s3 = new S3Disk({ bucket: process.env.S3_BUCKET!, client: createS3Client({ region: 'eu-central-1' }) })

const files = createFileManager({
  disks: { s3 },
  defaultDisk: 's3',
  store: new MemoryFileStore(),            // use SqlFileStore from '@strutvane/storage/sql' in production
  quota: createQuotaGuard({ counter: new MemoryQuotaCounter(), limitFor: () => 5 * 1024 ** 3 }),
})

// 1. Store an upload (validated, stripped, scanned, quota-checked) → status "pending"
const pdf = await files.store({
  body: request.body,                      // a stream, bytes, or the framework's temp file
  tenantId: 'acme',
  resource: 'invoices',
  rules: { accept: ['application/pdf'], maxSize: '10MB' },
  clientName: 'March invoice.pdf',
  ownerId: user.id,                        // from your auth layer, never the client
})

// 2. Attach it when the record is saved (pass a transaction-bound store to commit atomically).
//    Same resource, same field rules, same user as the upload, or the commit is refused.
await files.commit({
  tenantId: 'acme', resource: 'invoices', recordId: '42', field: 'pdf', fileIds: [pdf.id],
  rules: { accept: ['application/pdf'], maxSize: '10MB' },
  ownerId: user.id,
})

// 3. Serve it: a signed URL valid for 5 minutes
const url = await files.temporaryUrl('acme', pdf.id)
```

### Fields (for models)

```ts
import { fileField, imageField, filesField } from '@strutvane/storage'

fileField.validator({ accept: ['application/pdf'], maxSize: '10MB', required: true })
imageField.validator({ maxSize: '2MB', image: { maxWidth: 4000, maxHeight: 4000 } })
filesField.validator({ accept: ['image/*', 'application/pdf'], maxSize: '20MB', maxCount: 5 })
```

Each is a contracts `FieldType`: column per dialect, Standard Schema validator (issues carry stable codes such as `file_too_large`), JSON Schema for OpenAPI, and a UI widget name.

### Direct-to-cloud uploads

```ts
const { fileId, upload } = await files.createDirectUpload({
  tenantId: 'acme', resource: 'videos', contentType: 'video/mp4', size: 734_003_200,
})
// browser: fetch(upload.url, { method: upload.method, headers: upload.headers, body: file })
const record = await files.confirmDirectUpload({ tenantId: 'acme', fileId })
```

The browser uploads to `staging/<key>`, never to the final key. Confirm checks the staging object against the rules stored when the upload was created (size, magic bytes, image safety, virus scan), then writes the final object from the checked bytes with `Content-Type`, `Content-Disposition` (`inline` only for images, PDF, audio and video; `attachment` for everything else) and metadata set by the server, and deletes the staging object. Anything that doesn't match is deleted. Visibility always comes from the record: `files.url(tenantId, fileId)` answers only for files whose record is `public`.

Add a lifecycle rule on the `staging/` prefix (for example: expire after 1 day) so abandoned uploads disappear, and never expose `staging/` through a CDN or a public bucket policy.

### Commit binding

`commit` (and `replace`) attach a file only when it is `pending`, was uploaded for the same `resource`, with rules that match the field's `rules` (compared by fingerprint), and, if it was uploaded with an `ownerId`, by that same user. A file that is already `committed` is accepted again only for the same record and field (a retry). Everything else is `404` (or `422 file_rules_mismatch` for different rules), so a file id copied from another form, user or record is useless.

### Dedupe

With `dedupe: true`, an upload whose bytes match a committed, private file of the same tenant on the same disk reuses the stored bytes. It still gets its own record (its own name and owner) and is charged to the quotas in full; the bytes are deleted with the last record that uses them.

### Images, scanning, SQL

```ts
import { createSharpImageProcessor, runVariantJob } from '@strutvane/storage/images'
import { createClamAvScanner } from '@strutvane/storage/clamav'
import { filesMigrations, SqlFileStore, SqlOwnerQuotaCounter, SqlQuotaCounter } from '@strutvane/storage/sql'

createFileManager({ …, scanner: createClamAvScanner({ host: 'clamav' }), scanPolicy: 'fail-closed' })
// Ordered, named migrations (tables + ADR-0007 RLS). Run every one you haven't run yet, in order.
for (const m of filesMigrations({ dialect: 'postgres', tenancy: true, runtimeRole: 'app_runtime' })) …
// Per-user quotas live in their own (tenant_key, owner_id) table:
createOwnerQuotaGuard({ counter: new SqlOwnerQuotaCounter({ client, dialect: 'postgres' }), limitFor: () => 500 * 1024 ** 2 })
```

The sharp processor is loaded automatically when `sharp` is installed. Variants (`createVariantJob` + `runVariantJob`) are generated on your queue, never during the request.

### Cleanup job

```ts
await files.cleanup() // unfinished uploads > 1 h, never-committed files > 24 h, deleted/quarantined > 30 days
```

Run it on a schedule. It is safe to run on several workers at once.

## Errors

| Code | Status | When |
|---|---|---|
| `VALIDATION_FAILED` with issues `file_too_large`, `file_too_small`, `file_empty`, `file_type_not_allowed`, `file_corrupt`, `image_dimensions_invalid`, `too_many_files` | 422 | A file breaks a field rule (the issue's `path` points at the file) |
| `VALIDATION_FAILED` with issue `file_rules_mismatch` | 422 | A file uploaded for other rules is committed into this field (or confirmed with other rules) |
| `QUOTA_EXCEEDED` | 422 | The tenant's quota would be exceeded |
| `FILE_INFECTED` | 422 | Malware found (the signature is logged, not sent) |
| `UPLOAD_INCOMPLETE` | 400 | A direct upload was confirmed before (or without) its bytes |
| `STORAGE_UNAVAILABLE` / `SCAN_UNAVAILABLE` | 503 + `Retry-After` | The provider or scanner is down |
| `NOT_FOUND` | 404 | Unknown file, another tenant's file, or a file that isn't servable |

Messages come from catalogs: `@strutvane/core`'s built-ins plus `FILES_MESSAGES_EN` from this package.

## Testing

`npm run ci` runs everything without Docker, using in-process fakes behind the real AWS and Azure SDK clients, a ClamAV-protocol server, real `sharp`, and real SQLite. `npm run test:integration` runs the disks against a real S3-compatible server (SeaweedFS), Azurite and PostgreSQL with RLS, in throwaway containers.

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).

## License

[MIT](LICENSE) © Vishwajit Mall
