# @strutvane/storage

## Before the rename: `@strutvane/files` (prepared, never published)

This package was prepared as `@strutvane/files` and renamed to `@strutvane/storage` before its first release. The `0.1.0` and `0.1.0-next.0` notes below describe that never-published preparation; every change in them is part of the first `@strutvane/storage` release.

## 0.1.0

### Minor Changes

- 822bc64: First release, under the new name `@strutvane/storage` (prepared as `@strutvane/files`, which was never published; the GitHub repository is now `vishwajit-vm/strutvane-storage`).
  
  - Install with `npm install @strutvane/storage` (or `node strut add storage`). Subpaths keep their names: `@strutvane/storage/s3`, `/azure`, `/images`, `/clamav`, `/sql`.
  - Everything described under "Before the rename" in this changelog is part of this release.
  - Accepts `@strutvane/framework` 0.4 to 0.7: the peer range and `strutvane.compat` are `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.6 or 0.7 and their CLIs load it. Built and tested against framework 0.6.3, the version npm serves as `latest`.
  - Kept as they were (they describe files, not the package): the `files`, `file_attachments` and quota table names, the `files.*` domain events and the `files.variants` job type, and exported names such as `createFileManager`, `FILES_MESSAGES_EN` and `FilesConfigError`.

### 0.1.0

#### Minor Changes

- bd9d573: Direct uploads, commits, dedupe and per-user quotas now bind every file to what it was uploaded for.
  
  - **Direct uploads land in staging.** Presigned and resumable uploads write to `staging/<key>`. Confirming checks the staging object against the rules stored with the upload, then writes the served object from the checked bytes with `Content-Type`, `Content-Disposition` and metadata set by the server, and deletes the staging object. `Content-Disposition` is `inline` only for images, PDF, audio and video (`SAFE_INLINE_TYPES`, `isSafeInline`), `attachment` otherwise; signed download URLs follow the same list. New `FileManager.url()` returns a public URL only when the record is `public`. Add a lifecycle rule on `staging/` and keep it private.
  - **Commit binding.** Records store `resource`, `rulesFingerprint` and the resolved `rules`. `commit`/`replace` take the field's `rules` and the committing user's `ownerId`, and attach only a `pending` file with the same resource and rules, owned by that user when the upload named one; a `committed` file is accepted again only for the same record and field. Other cases answer 404, or 422 with the new `file_rules_mismatch` issue. `confirmDirectUpload`/`completeResumableUpload` use the stored rules; rules passed by the caller must match them.
  - **Dedupe shares bytes only.** Every upload gets its own record (name, owner, quota charge); shared bytes are deleted with the last record and quarantine applies to every record that uses them. `FileRecordStore.findDuplicate` now takes a `DuplicateQuery`, and stores add `listByKey`.
  - **Per-user quotas in SQL.** New migration `0002_files_upload_binding` (via `filesMigrations()`) adds the binding columns, makes the `(disk, key)` index non-unique, and creates `file_owner_quota_usage (tenant_key, owner_id)` with ADR-0007 row-level security; use it with the new `SqlOwnerQuotaCounter`.
  - The `provider` and `installer` subpath entries are removed until those modules exist.
- 592d511: First implementation of `@strutvane/files` (RFC-0002 layer 3): `S3Disk` (`/s3`, also R2/MinIO) and `AzureBlobDisk` (`/azure`) implementing the contracts `StorageDisk` with spooled streaming uploads, SHA-256 integrity, private-by-default visibility, short-lived signed URLs, presigned direct uploads, and retries with backoff and jitter that end in `STORAGE_UNAVAILABLE`; `fileField`, `imageField` and `filesField` field types; magic-byte type allow-lists that refuse active content and executables by default; sharp-based image decoding with a pixel cap, EXIF/GPS stripping and queued variants (`/images`); a ClamAV INSTREAM scanner (`/clamav`) with fail-closed or pending-scan policies; per-tenant quotas; the file manager with pending → committed lifecycle, reference-counted attachments, direct-upload confirmation and orphan cleanup; and SQL tables with ADR-0007 row-level security, a SQL record store and an atomic quota counter (`/sql`).

#### Patch Changes

- First plain 0.x release (no `-next` tag). `@strutvane/framework` is a peer at `^0.4.0 || ^0.5.0` (also `strutvane.compat`, so the 0.4 and 0.5 CLIs accept the package): it works with framework 0.4 or 0.5, and is built and tested against `0.5.0`, the version npm serves as `latest`.

### 0.1.0-next.0

#### Minor Changes

- First implementation of `@strutvane/files` (RFC-0002 layer 3): `S3Disk` (`/s3`, also R2/MinIO) and `AzureBlobDisk` (`/azure`) implementing the contracts `StorageDisk` with spooled streaming uploads, SHA-256 integrity, private-by-default visibility, short-lived signed URLs, presigned direct uploads, and retries with backoff and jitter that end in `STORAGE_UNAVAILABLE`; `fileField`, `imageField` and `filesField` field types; magic-byte type allow-lists that refuse active content and executables by default; sharp-based image decoding with a pixel cap, EXIF/GPS stripping and queued variants (`/images`); a ClamAV INSTREAM scanner (`/clamav`) with fail-closed or pending-scan policies; per-tenant quotas; the file manager with pending → committed lifecycle, reference-counted attachments, direct-upload confirmation and orphan cleanup; and SQL tables with ADR-0007 row-level security, a SQL record store and an atomic quota counter (`/sql`).
