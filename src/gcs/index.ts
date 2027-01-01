/**
 * `@strutvane/storage/gcs`: a `StorageDisk` for Google Cloud Storage. Requires the optional peer
 * `@google-cloud/storage`.
 *
 * ```ts
 * const gcs = new GcsDisk({
 *   bucket: env.GOOGLE_CLOUD_STORAGE_BUCKET,
 *   client: createGcsClient({ projectId: env.GOOGLE_CLOUD_PROJECT }), // ADC / workload identity
 * })
 * ```
 *
 * @module
 */
export { createGcsClient, type GcsClientConfig } from './client.ts'
export { GCS_MAX_SIGNED_URL_SECONDS, GcsDisk, type GcsDiskOptions } from './disk.ts'
