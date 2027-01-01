---
"@strutvane/storage": minor
---

Google Cloud Storage disk: `@strutvane/storage/gcs` exports `GcsDisk` and `createGcsClient` (optional peer `@google-cloud/storage` ^9.1.0).

- Same contract and behaviour as the S3 and Azure disks: spooled streaming uploads (a fresh stream per retry, CRC32C checked by the client), private by default, V4 signed download URLs (5 minutes by default, capped by `maxExpirySeconds`, never above 7 days), presigned direct uploads that are create-only (`x-goog-if-generation-match: 0`) and pinned to the planned size, type and metadata, retries with backoff and jitter ending in `STORAGE_UNAVAILABLE` (503 + `Retry-After`), and `NotFoundError` for missing objects. Reads are pinned to the generation `stat` saw.
- Server-side `copy()` and `move()` through the new optional capability `CopyingDisk` (`isCopying()`). A move copies the version it read and deletes only that version, so a concurrent write to the source survives.
- Listing cursors are keys, so paging works through the framework's `tenantDisk` and can't leave the tenant prefix.
- Credentials: Application Default Credentials (workload identity) first, a service-account key file path as the fallback; key material (raw or base64 JSON, PEM) is refused in `keyFilename`, `GOOGLE_APPLICATION_CREDENTIALS` and the config, so it never reaches an error message. Endpoints must be `*.googleapis.com` or a loopback emulator (also `STORAGE_EMULATOR_HOST`), other https hosts only with `allowCustomEndpoint`, because the client sends an OAuth token with every request.
- `config/filesystems.ts` entries with `driver: 'gcs'` are read and checked (`GOOGLE_CLOUD_STORAGE_BUCKET`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_STORAGE_URL`, `GOOGLE_CLOUD_STORAGE_API_ENDPOINT`).
- Retries now recognise Google's numeric `ApiError.code` and gaxios `response.status` as HTTP statuses.
