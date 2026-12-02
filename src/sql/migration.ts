/**
 * DDL for the `files`, `file_attachments`, `file_quota_usage` and `file_owner_quota_usage`
 * tables, as an ordered list of migrations ({@link filesMigrations}). Run them in order; a
 * migration that has run is never edited, so later changes always come as a new migration.
 *
 * - `0001_create_files_tables` ({@link filesMigration}): files, attachments, tenant quota.
 * - `0002_files_upload_binding` ({@link filesUploadBindingMigration}): the commit binding
 *   columns (`resource`, `rules_fingerprint`, `rules`), a non-unique `(disk, key)` index (dedupe
 *   lets several records share stored bytes) and the per-user quota table
 *   `file_owner_quota_usage`, keyed by `(tenant_key, owner_id)`.
 *
 * With `tenancy: true` on PostgreSQL, every table gets the row-level security policies required
 * by ADR-0007: a RESTRICTIVE tenant policy (with `ENABLE` + `FORCE`, `USING` + `WITH CHECK`)
 * reading `NULLIF(current_setting('app.tenant_id', true), '')::uuid`, plus a PERMISSIVE access
 * policy (restrictive policies only narrow access, so one permissive policy must exist). Tenant
 * A then cannot read, change or insert tenant B's file rows even with a bug in a query.
 *
 * @module
 */
import { quoteIdent, type StoreDialect } from './client.ts'

/** Table names. */
export interface FilesTables {
  readonly files: string
  readonly attachments: string
  readonly quota: string
  /** Per-user quota usage (migration 0002). */
  readonly ownerQuota: string
}

/** Default table names. */
export const DEFAULT_TABLES: FilesTables = Object.freeze({
  files: 'files',
  attachments: 'file_attachments',
  quota: 'file_quota_usage',
  ownerQuota: 'file_owner_quota_usage',
})

/** Options for {@link filesMigration}. */
export interface FilesMigrationOptions {
  readonly dialect: StoreDialect
  /** Tenant-scoped rows (`tenant_id uuid NOT NULL`) and, on PostgreSQL, RLS. Default `false`. */
  readonly tenancy?: boolean
  readonly tables?: Partial<FilesTables>
  /** Limit the permissive RLS policy to this runtime role (recommended). Default: every role. */
  readonly runtimeRole?: string
}

/** Up and down statements, to run in order inside one transaction. */
export interface Migration {
  readonly up: readonly string[]
  readonly down: readonly string[]
}

/** A migration with its stable name (record it in your migrations table). */
export interface NamedMigration extends Migration {
  readonly name: string
}

const TENANT_EXPR = "NULLIF(current_setting('app.tenant_id', true), '')::uuid"

/**
 * The ADR-0007 policies for one table: RESTRICTIVE tenant isolation (`USING` + `WITH CHECK`,
 * `ENABLE` + `FORCE`) plus the PERMISSIVE access policy restrictive policies need.
 */
function rlsStatements(table: string, column: string, runtimeRole: string | undefined): string[] {
  const role = runtimeRole ? ` TO ${quoteIdent(runtimeRole)}` : ''
  const q = quoteIdent(table)
  return [
    `ALTER TABLE ${q} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${q} FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY ${quoteIdent(`${table}_tenant_isolation`.slice(0, 63))} ON ${q} AS RESTRICTIVE FOR ALL USING (${column} = ${TENANT_EXPR}) WITH CHECK (${column} = ${TENANT_EXPR})`,
    `CREATE POLICY ${quoteIdent(`${table}_access`.slice(0, 63))} ON ${q} AS PERMISSIVE FOR ALL${role} USING (true) WITH CHECK (true)`,
  ]
}

/** The quota key column type: the tenant id (`uuid`) under tenancy on PostgreSQL. */
function quotaKeyType(options: FilesMigrationOptions): string {
  return (options.tenancy ?? false) && options.dialect === 'postgres' ? 'uuid' : 'varchar(64)'
}

/**
 * Migration `0001_create_files_tables`. Prefer {@link filesMigrations}, which lists every
 * migration in order.
 */
export function filesMigration(options: FilesMigrationOptions): Migration {
  const t = { ...DEFAULT_TABLES, ...options.tables }
  const files = quoteIdent(t.files)
  const attachments = quoteIdent(t.attachments)
  const quota = quoteIdent(t.quota)
  const pg = options.dialect === 'postgres'
  const tenancy = options.tenancy ?? false
  const uuid = pg ? 'uuid' : 'text'
  const ts = pg ? 'timestamptz' : 'text'
  const big = pg ? 'bigint' : 'integer'
  const tenantCol = `tenant_id ${uuid}${tenancy ? ' NOT NULL' : ' NULL'}`
  const idx = (name: string): string => quoteIdent(`${t.files}_${name}`.slice(0, 63))

  const up = [
    `CREATE TABLE ${files} (
  id ${uuid} PRIMARY KEY,
  ${tenantCol},
  disk varchar(64) NOT NULL,
  key varchar(1024) NOT NULL,
  size ${big} NOT NULL CHECK (size >= 0),
  content_type varchar(255) NOT NULL,
  sha256 varchar(64) NOT NULL DEFAULT '',
  original_name varchar(800) NOT NULL,
  visibility varchar(16) NOT NULL CHECK (visibility IN ('private', 'public')),
  status varchar(16) NOT NULL CHECK (status IN ('uploading', 'pending', 'committed', 'quarantined', 'deleted')),
  scan_status varchar(16) NOT NULL CHECK (scan_status IN ('clean', 'pending-scan', 'infected', 'not-scanned')),
  width integer NULL,
  height integer NULL,
  created_at ${ts} NOT NULL,
  updated_at ${ts} NOT NULL,
  deleted_at ${ts} NULL,
  owner_id varchar(255) NULL,
  upload_id varchar(1024) NULL,
  upload_part_size ${big} NULL CHECK (upload_part_size IS NULL OR upload_part_size > 0)
)`,
    `CREATE UNIQUE INDEX ${idx('disk_key_uq')} ON ${files} (disk, key)`,
    `CREATE INDEX ${idx('status_updated_idx')} ON ${files} (tenant_id, status, updated_at)`,
    `CREATE INDEX ${idx('sha256_idx')} ON ${files} (tenant_id, sha256, size)`,
    `CREATE TABLE ${attachments} (
  file_id ${uuid} NOT NULL REFERENCES ${files} (id) ON DELETE CASCADE,
  ${tenantCol},
  resource varchar(128) NOT NULL,
  record_id varchar(255) NOT NULL,
  field varchar(128) NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  created_at ${ts} NOT NULL,
  PRIMARY KEY (file_id, resource, record_id, field)
)`,
    `CREATE INDEX ${quoteIdent(`${t.attachments}_record_idx`.slice(0, 63))} ON ${attachments} (tenant_id, resource, record_id, field, position)`,
    `CREATE TABLE ${quota} (
  tenant_key ${quotaKeyType(options)} PRIMARY KEY,
  used_bytes ${big} NOT NULL DEFAULT 0 CHECK (used_bytes >= 0)
)`,
  ]
  if (pg && tenancy) {
    for (const [table, column] of [
      [t.files, 'tenant_id'],
      [t.attachments, 'tenant_id'],
      [t.quota, 'tenant_key'],
    ] as const)
      up.push(...rlsStatements(table, column, options.runtimeRole))
  }
  const down = [
    `DROP TABLE IF EXISTS ${quota}`,
    `DROP TABLE IF EXISTS ${attachments}`,
    `DROP TABLE IF EXISTS ${files}`,
  ]
  return { up, down }
}

/**
 * Migration `0002_files_upload_binding`:
 *
 * - `files.resource`, `files.rules_fingerprint`, `files.rules`: what a file was uploaded for, so
 *   a commit can require the same resource and rules and a confirm uses the stored rules. Rows
 *   from before this migration get empty values and can no longer be committed or confirmed
 *   (fail closed); upload those files again.
 * - The `(disk, key)` index becomes non-unique: with dedupe, several records share stored bytes.
 * - `file_owner_quota_usage (tenant_key, owner_id, used_bytes)`: per-user quota usage, with the
 *   same ADR-0007 policies as the tenant quota table (keyed by the tenant, so a user id never
 *   goes into a tenant column).
 */
export function filesUploadBindingMigration(options: FilesMigrationOptions): Migration {
  const t = { ...DEFAULT_TABLES, ...options.tables }
  const files = quoteIdent(t.files)
  const ownerQuota = quoteIdent(t.ownerQuota)
  const pg = options.dialect === 'postgres'
  const big = pg ? 'bigint' : 'integer'
  const uniqueIdx = quoteIdent(`${t.files}_disk_key_uq`.slice(0, 63))
  const plainIdx = quoteIdent(`${t.files}_disk_key_idx`.slice(0, 63))
  const up = [
    `ALTER TABLE ${files} ADD COLUMN resource varchar(128) NOT NULL DEFAULT ''`,
    `ALTER TABLE ${files} ADD COLUMN rules_fingerprint varchar(64) NOT NULL DEFAULT ''`,
    `ALTER TABLE ${files} ADD COLUMN rules text NULL`,
    `DROP INDEX ${uniqueIdx}`,
    `CREATE INDEX ${plainIdx} ON ${files} (disk, key)`,
    `CREATE TABLE ${ownerQuota} (
  tenant_key ${quotaKeyType(options)} NOT NULL,
  owner_id varchar(255) NOT NULL,
  used_bytes ${big} NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  PRIMARY KEY (tenant_key, owner_id)
)`,
  ]
  if (pg && (options.tenancy ?? false))
    up.push(...rlsStatements(t.ownerQuota, 'tenant_key', options.runtimeRole))
  const down = [
    `DROP TABLE IF EXISTS ${ownerQuota}`,
    `DROP INDEX ${plainIdx}`,
    `CREATE UNIQUE INDEX ${uniqueIdx} ON ${files} (disk, key)`,
    `ALTER TABLE ${files} DROP COLUMN rules`,
    `ALTER TABLE ${files} DROP COLUMN rules_fingerprint`,
    `ALTER TABLE ${files} DROP COLUMN resource`,
  ]
  return { up, down }
}

/**
 * Every migration of this package, oldest first. Run each `up` list in its own transaction, in
 * this order, and record the `name`; to roll back, run the `down` lists newest first.
 *
 * @example
 * for (const m of filesMigrations({ dialect: 'postgres', tenancy: true, runtimeRole: 'app' }))
 *   if (!(await alreadyRan(m.name))) await runInTransaction(m.up)
 */
export function filesMigrations(options: FilesMigrationOptions): readonly NamedMigration[] {
  return [
    { name: '0001_create_files_tables', ...filesMigration(options) },
    { name: '0002_files_upload_binding', ...filesUploadBindingMigration(options) },
  ]
}
