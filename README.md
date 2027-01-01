# @strutvane/storage

[![npm](https://img.shields.io/npm/v/@strutvane/storage)](https://www.npmjs.com/package/@strutvane/storage)

**File uploads that are safe by default:** cloud disks (AWS S3, Cloudflare R2, MinIO, Azure Blob, Google Cloud Storage), file and image fields, magic-byte type checks, image decoding with a decompression-bomb guard, EXIF/GPS stripping, virus scanning, per-tenant quotas, attachments with orphan cleanup, and presigned direct-to-cloud uploads.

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
npm install @google-cloud/storage                               # Google Cloud Storage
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

### Cloud disks

| Provider | Import | Build it |
|---|---|---|
| AWS S3, Cloudflare R2, MinIO, Spaces | `@strutvane/storage/s3` | `new S3Disk({ bucket, client: createS3Client({ region }) })` |
| Azure Blob | `@strutvane/storage/azure` | `await createAzureBlobDisk({ account, containerName, auth: 'managed-identity' })` |
| Google Cloud Storage | `@strutvane/storage/gcs` | `new GcsDisk({ bucket, client: createGcsClient({ projectId }) })` |

All three implement the same contract and capabilities (streamed spooled uploads, private by default, short-lived signed URLs, presigned direct uploads that can't overwrite, retries with backoff and jitter ending in `STORAGE_UNAVAILABLE` 503 + `Retry-After`, `NotFound` for missing files), so a disk swap needs no code change. Differences: S3 and Azure also offer resumable (multi-part) direct uploads; GCS offers server-side `copy()` and `move()`.

#### Google Cloud Storage

```ts
import { GcsDisk, createGcsClient } from '@strutvane/storage/gcs'

const gcs = new GcsDisk({
  bucket: process.env.GOOGLE_CLOUD_STORAGE_BUCKET!,
  client: createGcsClient({ projectId: process.env.GOOGLE_CLOUD_PROJECT }),
  publicUrl: process.env.GOOGLE_CLOUD_STORAGE_URL,   // optional CDN for public files
})
await gcs.copy('reports/a.pdf', 'archive/a.pdf')      // server-side, the bytes never pass through the app
```

| `.env` key | What | Secret? |
|---|---|---|
| `GOOGLE_CLOUD_STORAGE_BUCKET` | The bucket | no |
| `GOOGLE_CLOUD_PROJECT` | Project id (optional with ADC) | no |
| `GOOGLE_APPLICATION_CREDENTIALS` | **Path** to a service-account key file, only where workload identity isn't available. Keep the file outside the project. | the file is; the path isn't |
| `GOOGLE_CLOUD_STORAGE_URL` | Base URL for `public` files (a CDN) | no |
| `GOOGLE_CLOUD_STORAGE_API_ENDPOINT` | An emulator (`http://127.0.0.1:4443`) or private endpoint | no |

- **Credentials:** Application Default Credentials first (workload identity on GKE and Cloud Run, the attached service account on Compute Engine, `gcloud auth application-default login` locally). A key file is the fallback, by path only: `createGcsClient` and the config refuse key JSON, so a key never lands in config, `.env` or logs.
- **Signed URLs** are V4. Without a key file they are signed through the IAM `signBlob` API: grant the runtime service account **Service Account Token Creator** on itself. Download URLs default to 5 minutes; `maxExpirySeconds` caps them (default 1 hour, never more than V4's 7 days).
- **Direct uploads** sign `x-goog-if-generation-match: 0` (create only: a client holding the URL can't replace a file after it was verified), `x-goog-content-length-range` pinned to the planned size, the content type and the metadata headers. Add a CORS rule on the bucket for your app's origin (`PUT`, those headers).
- **Keep the bucket private:** use uniform bucket-level access and public access prevention, and never grant `allUsers` on the bucket: that would make private files readable too. `url()` therefore answers only with `publicUrl` (a CDN, or a prefix opened with an IAM condition). Add a lifecycle rule that deletes `staging/` after a day.
- **Endpoints:** the Google client sends an OAuth token with every request, so `apiEndpoint` (and `STORAGE_EMULATOR_HOST`, which the client obeys) must be a `*.googleapis.com` host (Private Service Connect and regional endpoints included) or a loopback emulator; any other https host needs `allowCustomEndpoint: true`. For an emulator, pass an `authClient` with a static token so no real credential is sent to it.
- **Enforcement is Google's:** create-only, the size range and the signed headers are checked by GCS itself. The unit tests prove what is signed; the emulator in the integration suite does not check signatures, so verify CORS and uploads against a real bucket before going live.
- **Listing cursors are keys**, so paging works through the framework's `tenantDisk` (`storage.forTenant(...)`) and can never leave the tenant's prefix.

### Wiring a cloud disk into the app (today)

Laravel lets `config/filesystems.php` declare an `s3` disk and `FILESYSTEM_DISK` pick it. In a Strutvane app that doesn't work yet. The framework's `config/filesystems.ts` builds only `local` and `memory` disks, and an unknown `driver`, or a `FILESYSTEM_DISK` naming one, stops boot. [framework#204](https://github.com/vishwajit-vm/strutvane-framework/issues/204) proposes a driver registry that this package will use. Until it lands, do this:

1. Keep `config/filesystems.ts` as it is (`local`, `public`), with `FILESYSTEM_DISK=local`.
2. Build the cloud disk in your own provider's `boot()` and add it to the framework's storage manager, so `storage.disk('gcs')` and `storage.forTenant(...)` reach it:

   ```ts
   // app/providers/app.provider.ts
   import { type Application, ServiceProvider, StorageManagerToken } from '@strutvane/framework'
   import { GcsDisk, createGcsClient } from '@strutvane/storage/gcs'

   export class AppServiceProvider extends ServiceProvider {
     override boot(app: Application): void {
       const env = process.env
       const bucket = env.GOOGLE_CLOUD_STORAGE_BUCKET
       if (!bucket) throw new Error('Set GOOGLE_CLOUD_STORAGE_BUCKET in .env')
       app.make(StorageManagerToken).extend(
         new GcsDisk({ bucket, client: createGcsClient({ projectId: env.GOOGLE_CLOUD_PROJECT }) }),
       )
     }
   }
   ```

3. Choose the disk for uploads with `createFileManager({ disks, defaultDisk: 'gcs' })`, not with `FILESYSTEM_DISK`.
4. Put the keys from the tables above in `.env`, and the same keys with **empty** values in `.env.example`. Never commit a key file or key JSON.

There is no `node strut add storage` installer yet: it needs framework#204 so that the config it writes can be read.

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

`npm run ci` runs everything without Docker, using in-process fakes behind the real AWS, Azure and Google SDK clients (Google's V4 signing runs for real, offline, with a key generated per run), a ClamAV-protocol server, real `sharp`, and real SQLite. `npm run test:integration` runs the disks against a real S3-compatible server (SeaweedFS), Azurite, fake-gcs-server and PostgreSQL with RLS, in throwaway containers (the GCS suite is skipped when Docker isn't available).

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).

## License

[MIT](LICENSE) © Vishwajit Mall
