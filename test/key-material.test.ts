// Key files are named by path only: anything that looks like key material is refused before the
// Google client can echo it in an ENOENT message (and from there into logs).
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { looksLikeKeyMaterial } from '../src/key-material.ts'

describe('looksLikeKeyMaterial', () => {
  test('ordinary paths are paths', () => {
    for (const path of [
      '/run/secrets/gcs.json',
      './keys/service-account.json',
      'C:\\keys\\gcs.json',
      'gcs.json',
      '/var/run/secrets/tokens/gcp-ksa/token',
    ])
      expect(looksLikeKeyMaterial(path)).toBe(false)
  })

  test('raw JSON, PEM, private_key fields and very long values are key material', () => {
    for (const value of [
      '{"type":"service_account"}',
      '   {',
      'x private_key y',
      '-----BEGIN RSA PRIVATE KEY-----',
      'a'.repeat(1025),
    ])
      expect(looksLikeKeyMaterial(value)).toBe(true)
  })

  test('any service-account-shaped JSON is caught raw, as base64 and as base64url (property)', () => {
    fc.assert(
      fc.property(
        fc.record({ project_id: fc.string(), private_key: fc.string(), client_email: fc.string() }),
        fc.constantFrom('raw', 'base64', 'base64url', 'wrapped'),
        (key, form) => {
          const json = JSON.stringify({ type: 'service_account', ...key })
          const value =
            form === 'raw'
              ? json
              : form === 'wrapped'
                ? (
                    Buffer.from(json)
                      .toString('base64')
                      .match(/.{1,64}/g) ?? []
                  ).join('\n')
                : Buffer.from(json).toString(form)
          expect(looksLikeKeyMaterial(value)).toBe(true)
        },
      ),
    )
  })

  test('path-like strings are never flagged (property)', () => {
    const segment = fc.stringMatching(/^[a-z0-9_.-]{1,24}$/)
    fc.assert(
      fc.property(fc.array(segment, { minLength: 1, maxLength: 8 }), (parts) => {
        expect(looksLikeKeyMaterial(`/${parts.join('/')}.json`)).toBe(false)
      }),
    )
  })
})
