# NEXT.md: `@strutvane/storage` (formerly `@strutvane/files`)

## 2027-01-01: Google Cloud Storage disk (`feat/gcs-disk`, after 0.1.0; minor changeset)

- `@strutvane/storage/gcs`: `GcsDisk` + `createGcsClient` (optional peer `@google-cloud/storage`
  ^9.1.0; dev 9.1.0 and `google-auth-library` 11.4.1 for the emulator test). The 33 new lockfile
  packages have no install scripts (`hasInstallScript` only on the existing `fsevents`), so no
  `allowScripts` entry was needed.
- Parity with S3/Azure: spooled uploads (fresh stream per retry, CRC32C), stat/get (generation-
  pinned)/exists/delete/list, visibility as metadata, `url()` only with `publicUrl`, V4 signed
  read URLs and create-only, size-pinned upload URLs, retries → `STORAGE_UNAVAILABLE`. Extra:
  `CopyingDisk` (`copy`/`move`, move pinned to the source generation). Not done: resumable
  (multi-part) direct uploads (GCS XML multipart or resumable sessions): follow-up issue.
- List cursors are keys (`startOffset`), so `tenantDisk` paging works (the S3/Azure disks return
  opaque provider tokens, which `tenantDisk` drops: follow-up issue).
- `config.ts` plans `driver: 'gcs'` disks (`GOOGLE_CLOUD_STORAGE_BUCKET`, `GOOGLE_CLOUD_PROJECT`,
  `GOOGLE_APPLICATION_CREDENTIALS` as a path, `GOOGLE_CLOUD_STORAGE_URL`,
  `GOOGLE_CLOUD_STORAGE_API_ENDPOINT`); inline keys refused. `retry.ts` `statusOf` reads Google's
  numeric `ApiError.code` and gaxios `response.status`.
- Security review (security-reviewer agent): 0 critical/high; the 3 mediums fixed with tests
  (`STORAGE_EMULATOR_HOST` checked like `apiEndpoint`; https endpoints limited to
  `*.googleapis.com` unless `allowCustomEndpoint`; base64/long key material refused in
  `keyFilename` and `GOOGLE_APPLICATION_CREDENTIALS`, `src/key-material.ts` + property tests).
  Lows fixed: move generation preconditions, one clock reading per signature, list page cap is an
  error, unsafe foreign keys skipped. Open lows: see the private findings file.
- Local (targeted): `vitest run --coverage` 334 passed, 97.22/91.11/96.26/98.52; GCS integration on
  fake-gcs-server 1.52.2: 3 passed, container removed; biome, tsc, tsdown clean.

## 2027-01-01: renamed to `@strutvane/storage`; accepts framework 0.7 (`chore/rename-to-storage`)

- The project lead renamed the package (never published as `@strutvane/files`) and the GitHub repo
  (`vishwajit-vm/strutvane-storage`; the old URL redirects). npm name, repo URLs, README, docs,
  TSDoc module headers, the `strutvane` block (`id: storage`, so `node strut add storage`), the
  Standard Schema vendor (`strutvane-storage`), temp-dir and test-container prefixes
  (`strutvane-storage-`, label `strutvane-storage-test=1`) and the repo's own agent
  (`storage-security-reviewer`) all use the new name.
- Kept on purpose (they describe files, not the package): table names, `files.*` events,
  `files.variants` jobs, exported names (`createFileManager`, `FILES_MESSAGES_EN`, …).
- The CLI has no package-name aliases (`add files` would expand to `@strutvane/files`), so there is
  no `files` alias.
- Versioning: package.json holds `0.0.0` (the new-add-on placeholder that the release script
  refuses to stage) and one **minor** changeset, so `changeset version` produces `0.1.0`. The old
  `0.1.0` notes stay in CHANGELOG under "Before the rename"; changesets inserts the new `0.1.0`
  above them. The pending 0.6 patch changeset is folded into the minor one.
- Peer and `strutvane.compat`: `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0`. Dev framework 0.6.3 (npm
  `latest`; 0.7.0 is not on npm yet). No RFC-0042 seam applies: the package has no outbound fetch
  and no secret comparison, and its one `JSON.parse` reads server-written rules checked against a
  fingerprint.
- Local (targeted, busy laptop): `npx tsc --noEmit` clean, `npx vitest run` 16 files / 299 passed,
  `biome check` clean, `tsdown` builds. Evidence is the PR's GitHub CI.
- Before the first release the lead must create the npm package `@strutvane/storage` (placeholder
  or first publish) and its trusted publisher, then set `RELEASE_ENABLED`.


## 2026-12-13: framework 0.4 or 0.5 (`release/0.1.0`, PR #5)

- Framework 0.5.0 is on npm `latest`, so the package now accepts both lines: peer and
  `strutvane.compat` `^0.4.0 || ^0.5.0`, dev `@strutvane/framework` `0.5.0` (tests run on the newest
  line). CHANGELOG 0.1.0 and CLAUDE.md say so. Version stays `0.1.0`, no changeset.
- No source or test change was needed: the package uses only `/contracts` and `/core`; 0.5.0's
  changes (admin screens, many-to-many manifest, query aggregates, the CSRF Origin check on API
  writes, `install:<name>`) don't touch those APIs.
- Lockfile resolves only from the npm registry; `npm audit --omit=dev --audit-level=high`: 0.
- `npm ci` then `npm run ci` 3x in a row, all exit 0: 16 files, 299 tests, coverage 97.27 / 91.42 /
  95.9 / 98.53. `npm run test:integration` (SeaweedFS, Azurite, Postgres in throwaway containers):
  3 files, 23 passed.
- Still not merged: the lead merges once the npm trusted publisher and `RELEASE_ENABLED` are set up.

## 2026-12-12 (later): two PR #5 CI failures fixed (test-only; no product change)

GitHub CI run 49003806218 failed two jobs. Both causes were in tests, not in `src/`.

- **`verify (macos-latest, node 24)`: `ERR_STREAM_WRITE_AFTER_END`.** The fake clamd server in
  `test/quota-scan.test.ts` called `socket.end(reply)` on every `data` event that came after its
  early reply ("size limit exceeded"). The scanner is still sending at that moment, so whether a
  second `data` event arrives depends on how TCP splits the stream: macOS split it finer, the
  second `end(reply)` wrote after end, and the server socket had no `error` listener, so it was an
  uncaught exception. Fix: the helper ignores bytes after its reply (`socket.writableEnded`), like
  a closed clamd; server-socket errors are collected (client hang-ups ECONNRESET/EPIPE ignored)
  and `afterEach` asserts there are none, so a future helper bug fails its own test instead of
  the run. New deterministic regression test "fake clamd ignores bytes that arrive after its
  reply": a half-open client keeps writing after it read the reply; with the guard removed it
  fails every time with exactly `ERR_STREAM_WRITE_AFTER_END`.
  - Why `src/clamav/scanner.ts` is safe: it stops writing once any reply byte arrives (`stop()`),
    has an `error` listener on its socket, turns every write-callback error into
    `ScanUnavailableError` through `fail()` (settled-once), and calls `socket.end()` without data,
    which never errors on an already-ended socket.
- **`integration`: SeaweedFS "service did not become ready in time".** The SeaweedFS image's
  entrypoint drops root and runs the server as its `seaweed` user. On Linux the bind-mounted
  config folder keeps its host mode, and `mkdtemp` makes it 0700 for the runner, so the server
  could not open `s3.json`, exited at once (`--rm` removed it and its logs), and the suite polled
  a dead port for 90 s. Docker Desktop on Windows/macOS hides host permissions, so it never failed
  locally. Reproduced locally by recreating the 0700/uid-1001 folder inside the container: exit
  255, `open /etc/sv/s3.json: permission denied`. Fix: `chmod` the folder 0755 and file 0644
  (throwaway test credentials); the image is pinned to `chrislusf/seaweedfs:4.57` (same digest as
  `latest` today) instead of `latest`.
  - `test/integration/docker.ts`: containers no longer use `--rm` (`stop()` still `rm -f`s them),
    and `waitFor(check, timeout, container)` stops as soon as the container is not running and
    reports its state, its error lines and the last output. A crash now fails in ~3 s with the
    cause instead of after the whole timeout. All three suites pass their container.
  - Nothing in the synced `ci.yml` needed changing.
- Results (this session's own runs, Windows + Docker Desktop): `npm run ci` 3x in a row, all
  exit 0: 16 files, 299 tests (298 + the regression test), coverage 97.27 / 91.42 / 95.9 / 98.53;
  `npm run test:integration` on the final code: 3 files, 23 tests passed, no containers left.
  The fail-fast path was checked by hand with a SeaweedFS started on a missing config file
  (failed in 3.2 s showing the `fail to read /nope/s3.json` line).
- Next: PR #5 CI green on all jobs (Linux integration is the real proof of the SeaweedFS fix),
  then the lead merges once the npm trusted publisher and `RELEASE_ENABLED` are set up.

## 2026-12-12: framework 0.4 (`release/0.1.0`, PR #5)

- `@strutvane/framework` dev `0.4.2` (npm `latest`), peer and `strutvane.compat` `^0.4.0` (the 0.4 CLI
  refuses add-ons that still declare `^0.3.0`). CHANGELOG 0.1.0 and CLAUDE.md say so. No source or test
  change was needed: the package uses only `/contracts` and `/core`, and none of the 0.3/0.4 changes
  (cache, queues, mail, relations from the model, pivot writes) touch those APIs.
- Synced from strutvane-tooling `origin/main` 5c2946e: `.npmrc` (`min-release-age-exclude` for
  `strutvane`/`create-strutvane`, `prefer-online`), `ci.yml` (new `integration` job: GitHub CI now runs
  `npm run test:integration` against real servers on Linux), `release.yml`, `publish-if-new.mjs`.
- Version stays `0.1.0` (already versioned; no pending changeset). Lockfile resolves only from the npm
  registry; `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities.
- `npm ci` then `npm run ci` 3x in a row, all exit 0: 16 files, 298 tests, coverage 97.27 / 91.42 /
  95.9 / 98.53. `check-code-rules`, `check-deps`, `check-package` (50 files) pass.
- Integration suite not run locally: Docker Desktop was not running (no engine pipe). The new CI job
  runs it on the PR.
- Still not merged: the lead merges once the npm trusted publisher and `RELEASE_ENABLED` are set up.

## 2026-12-06: framework 0.3 (plan item 0.4-6, decision #141)

- `@strutvane/framework` dev `0.3.1` (npm `latest`), peer and `strutvane.compat` `^0.3.0`. No source
  change was needed: `/contracts` and `/core` exist in 0.3.1 and the typecheck and tests pass against it.
  The lockfile's own version (still `0.1.0-next.0`) is now `0.1.0`. Version stays `0.1.0`.
- `npm ci` then `npm run ci` 3x in a row, all exit 0: 16 files, 298 tests, coverage 97.27 / 91.42 /
  95.9 / 98.53. Integration suite (Docker) not re-run.
- Still not merged: the lead merges once the npm trusted publisher and `RELEASE_ENABLED` are set up.

## 2026-12-02: release preparation for `0.1.0` (plain 0.x)

- Merged `origin/main` (copyright holder, TRADEMARKS.md). Changesets pre mode exited; `changeset version`
  gave **0.1.0** (CHANGELOG has the whole first-release story).
- `@strutvane/framework`: dev `0.2.0-next.6` (npm `latest` on 2026-12-02), peer and `strutvane.compat`
  `^0.2.0-next.6`. Every subpath the package imports (`/contracts`, `/core`) exists in next.6. The
  range does not accept framework `0.3.x`: widen it (and re-test) once 0.3.0 is published.
- Every example credential in tests carries `// trufflehog:ignore` (the PR secrets scan).
- `npm ci` then `npm run ci` 3x in a row, all exit 0: 16 files, 298 tests, coverage 97.27 / 91.42 /
  95.9 / 98.53. Integration suite (Docker) not re-run.
- PR to `main` from a single-commit branch (`release/0.1.0`), because older branch commits hold
  unmarked example credentials. Not merged: the lead merges once the npm trusted publisher and
  `RELEASE_ENABLED` are set up (see the PR body).

Branch memory for whoever picks this up next. Last updated 2026-11-27.

**State:** the 2026-11-27 work below is committed (bd9d573).

## Done (2026-11-27)

1. **Gate brought back to green** from the never-checked WIP commit `1ca9aff`:
   - `@strutvane/framework` dev dependency `0.2.0-next.0` → `0.2.0-next.2`; lockfile refreshed
     from the registry (every `resolved` URL is `registry.npmjs.org`); plain `npm ci` works.
   - `src/config.ts` (cloud disks from `config/filesystems.ts`) had no tests (0 % coverage pulled
     branches under 85 %): `test/config.test.ts` added; one lint warning fixed.
   - `tsdown.config.ts` and `package.json` named `src/provider.ts` and `src/installer.ts`, which
     were never written, so the build could not pass. The `./provider` and `./installer` exports,
     the tsdown entries and `strutvane.installer` are removed until those modules exist.
   - `test/s3.test.ts` "large files use multipart upload": a deep `toEqual` over 11 MiB took
     ~24 s and timed out under load; it now compares with `Buffer.equals` (0.4 s).
2. **Direct uploads land in staging** (`src/keys.ts` `stagingKey`, `src/manager.ts`
   `finalizeUploaded`): presigned PUTs and resumable parts go to `staging/<key>`; confirm reads
   and checks the staging object, writes the final object from the checked local copy with
   server-set `Content-Type`, `Content-Disposition` (`inline` only for `SAFE_INLINE_TYPES` in
   `src/mime.ts`, else `attachment`) and metadata, then deletes the staging object.
   `temporaryUrl` uses the same inline list. New `FileManager.url()` answers only for records
   whose `visibility` is `public`. Cleanup and rollback also delete staging objects.
3. **Commit binding** (`src/manager.ts` `commitInto`): records store `resource`,
   `rulesFingerprint` and `rules` (`src/rules.ts` `rulesFingerprint`, `serializeRules`,
   `parseStoredRules`). `AttachInput` gained `rules` and `ownerId`. Commit requires a `pending`
   file with the same resource and rules, owned by the committing user when the upload named an
   owner; `committed` is accepted again only for the same `(resource, recordId, field)`.
   Attachments are written before the status change so races and retries resolve cleanly.
   Confirm/complete use the stored rules (caller rules must match, else 422
   `file_rules_mismatch`, new issue code + message).
4. **Dedupe shares bytes only** (`store()`): a new record every time (own name, owner, quota
   charge); only committed, private files on the same disk are candidates; shared bytes are
   deleted with the last record (`FileRecordStore.listByKey`); quarantine spreads to every record
   sharing the bytes. `findDuplicate` takes a `DuplicateQuery`.
5. **Per-user quota table** (`src/sql/migration.ts`): new migration `0002_files_upload_binding`
   (exposed through `filesMigrations()`; `filesMigration()` stays as `0001`): binding columns,
   non-unique `(disk, key)` index, `file_owner_quota_usage (tenant_key, owner_id, used_bytes)`
   with ADR-0007 RLS. New `SqlOwnerQuotaCounter` in `src/sql/store.ts`.
6. README updated (staging, commit binding, dedupe, migrations, npm commands); changeset
   `.changeset/upload-binding-and-staging.md` (minor, pre `next`).

## Results (this session's own runs)

- Baseline before any change: 248 tests passed, but the gate failed (branch coverage 83.96 % <
  85 %, a Biome format error, and a build that named missing entry files).
- `npm ci` (exit 0), then `npm run ci` **3 times in a row, all exit 0** (this session's own
  runs): 16 test files, **298 tests passed** each time; coverage 97.27 % statements, 91.42 %
  branches, 95.9 % functions, 98.53 % lines; tsdown build complete. Not yet re-run by the
  coordinator.
- New tests: `test/direct-upload-headers.test.ts` (S3 + Azure, single PUT + resumable parts,
  every client-settable header), `test/commit-binding.test.ts` (fast-check property over
  uploader/committer/resource/rules/prior state, races, retries), `test/binding-helpers.test.ts`,
  `test/config.test.ts`, dedupe and staging cases in `test/manager.test.ts`, owner-quota and
  migration cases in `test/sql.test.ts`, store contract cases (`listByKey`, stored rules).
- Integration (`npm run test:integration`, Docker, this session's own run): 3 files, **23 tests
  passed** (SeaweedFS S3, Azurite, PostgreSQL 18 with RLS), including the new
  client-header cases on real providers and per-user quotas under RLS. Containers were removed
  afterwards (label `strutvane-files-test=1`; none left).

## Failures / known limits

- Dedupe has a narrow window: if the last record of shared bytes is purged at the exact moment a
  new upload reuses them, the purge may delete the bytes after the new record checked them. It
  needs a retention of ~0 to matter (dedupe only matches `committed` files, which wait 30 days
  in `deleted` before a purge); a SQL-level lock would close it fully.
- The final object is written from the server's local copy (no TOCTOU), which costs one upload
  of the file from the app server per confirm. A provider-side copy with an ETag precondition
  could save that bandwidth for very large files later.
- Rows from before migration `0002` have empty `resource`/`rules_fingerprint`: they can no longer
  be committed or confirmed (fail closed). Nothing is released yet, so no real data is affected.
- `CLAUDE.md` in this repo is still stale (pnpm, `link:`); not changed here.

## Next

1. Commit (personal identity), push `v2/files`, and have the coordinator re-run the gate 3×.
2. Write `src/provider.ts` (disks from `planCloudDisks`) and `src/installer.ts`
   (`node strut install:files`: config, `.env.example` keys, migrations), then restore the
   `./provider` / `./installer` exports and `strutvane.installer`.
3. Run a security review of the new staging/commit code paths.
4. Refresh `CLAUDE.md` (npm, framework 0.2 peer, staging and commit binding).

## How to verify

```bash
npm ci
npm run ci                     # 3 times in a row, all must exit 0
npm run test:integration       # Docker: SeaweedFS (S3), Azurite, PostgreSQL 18 with RLS
```
