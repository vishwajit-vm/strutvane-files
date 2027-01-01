/**
 * `@strutvane/storage/sql`: the `files` / `file_attachments` / `file_quota_usage` /
 * `file_owner_quota_usage` tables as ordered migrations (with ADR-0007 row-level security on
 * PostgreSQL), a SQL record store and atomic per-tenant and per-user quota counters.
 *
 * @module
 */
export {
  quoteIdent,
  type SqlClient,
  type SqliteDatabaseLike,
  type SqlValue,
  type StoreDialect,
  sqliteClient,
  toDialect,
} from './client.ts'
export {
  DEFAULT_TABLES,
  type FilesMigrationOptions,
  type FilesTables,
  filesMigration,
  filesMigrations,
  filesUploadBindingMigration,
  type Migration,
  type NamedMigration,
} from './migration.ts'
export {
  SqlFileStore,
  type SqlFileStoreOptions,
  SqlOwnerQuotaCounter,
  type SqlOwnerQuotaCounterOptions,
  SqlQuotaCounter,
  type SqlQuotaCounterOptions,
} from './store.ts'
