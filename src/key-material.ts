/**
 * Telling a key-file *path* apart from key *material* pasted where a path belongs.
 *
 * Why: Google's client treats any `keyFilename` as a path. A pasted key (raw JSON, or base64 as
 * some hosts store it) then fails with `ENOENT: … open '<the whole key>'`, and that error text
 * reaches logs, where redaction rules for PEM blocks and JWTs don't match base64 JSON. Refusing
 * such values before any request keeps the key out of errors and logs.
 *
 * @module
 */

/** The longest value accepted as a path. Real paths are far shorter; keys are ~2.3 KB. */
const MAX_PATH_LENGTH = 1024

/**
 * Whether `value` looks like key material rather than a file path: raw JSON, a PEM block, a
 * `private_key` field, anything longer than a path can reasonably be, or base64 that decodes to
 * one of those.
 *
 * @example
 * looksLikeKeyMaterial('/run/secrets/gcs.json') // false
 * looksLikeKeyMaterial('{"type":"service_account"}') // true
 * looksLikeKeyMaterial(Buffer.from('{"private_key":"…"}').toString('base64')) // true
 */
export function looksLikeKeyMaterial(value: string): boolean {
  if (value.length > MAX_PATH_LENGTH) return true
  if (isKeyText(value)) return true
  const compact = value.replace(/\s+/g, '')
  if (compact.length >= 16 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) {
    const decoded = Buffer.from(compact, 'base64').toString('utf8')
    if (isKeyText(decoded)) return true
  }
  return false
}

function isKeyText(text: string): boolean {
  return /^\s*\{/.test(text) || /private_key|-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)
}
