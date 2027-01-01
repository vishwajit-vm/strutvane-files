// Reading cloud disks out of config/filesystems.ts: every setting is type-checked, a cloud disk
// with missing `.env` values is "unconfigured" (named, with the keys to set), and anything unsafe
// (half a credential, plain-HTTP endpoints off localhost) stops boot.
import { describe, expect, test } from 'vitest'
import {
  CLOUD_DRIVERS,
  FilesConfigError,
  isCloudDriver,
  isUnconfigured,
  planCloudDisks,
} from '../src/config.ts'

describe('planCloudDisks', () => {
  test('skips non-cloud disks and accepts an absent map', () => {
    expect(planCloudDisks(undefined)).toEqual([])
    expect(planCloudDisks(null)).toEqual([])
    expect(planCloudDisks({ local: { driver: 'local', root: 'storage/app' } })).toEqual([])
    expect(CLOUD_DRIVERS).toContain('azure')
    expect(isCloudDriver('s3')).toBe(true)
    expect(isCloudDriver(3)).toBe(false)
  })

  test('S3 with every setting', () => {
    const [disk] = planCloudDisks({
      s3: {
        driver: 's3',
        bucket: 'uploads',
        region: 'eu-central-1',
        key: 'AKIDEXAMPLE',
        secret: 'not-a-real-secret', // trufflehog:ignore
        token: 'session',
        endpoint: 'https://minio.example.com',
        usePathStyleEndpoint: true,
        url: 'https://cdn.example.com',
        root: 'app',
        maxExpirySeconds: 600,
        serverSideEncryption: 'aws:kms',
        kmsKeyId: 'key-1',
        checksum: false,
        conditionalWrites: false,
      },
    })
    expect(disk).toEqual({
      name: 's3',
      driver: 's3',
      bucket: 'uploads',
      region: 'eu-central-1',
      endpoint: 'https://minio.example.com',
      forcePathStyle: true,
      credentials: {
        accessKeyId: 'AKIDEXAMPLE', // trufflehog:ignore
        secretAccessKey: 'not-a-real-secret', // trufflehog:ignore
        sessionToken: 'session',
      },
      publicUrl: 'https://cdn.example.com',
      root: 'app',
      maxExpirySeconds: 600,
      serverSideEncryption: 'aws:kms',
      kmsKeyId: 'key-1',
      checksum: false,
      conditionalWrites: false,
    })
    expect(disk && isUnconfigured(disk)).toBe(false)
  })

  test('S3 defaults: us-east-1 and the default credential chain; no bucket → unconfigured', () => {
    expect(planCloudDisks({ s3: { driver: 's3', bucket: 'b', key: null, secret: '' } })).toEqual([
      { name: 's3', driver: 's3', bucket: 'b', region: 'us-east-1' },
    ])
    const [missing] = planCloudDisks({ s3: { driver: 's3', bucket: '' } })
    expect(missing).toEqual({
      name: 's3',
      driver: 's3',
      unconfigured: true,
      missing: ['AWS_BUCKET'],
    })
    expect(missing && isUnconfigured(missing)).toBe(true)
  })

  test('half a credential, a bad encryption mode or a wrong type stops boot', () => {
    const bad = (entry: Record<string, unknown>) => () =>
      planCloudDisks({ s3: { driver: 's3', bucket: 'b', ...entry } })
    expect(bad({ key: 'AKID' })).toThrow(/both key and secret/)
    expect(bad({ secret: 'x' })).toThrow(FilesConfigError)
    expect(bad({ serverSideEncryption: 'rot13' })).toThrow(/serverSideEncryption/)
    expect(bad({ bucket: 42 })).toThrow(/bucket must be a string/)
    expect(bad({ checksum: 'yes' })).toThrow(/checksum must be true or false/)
    expect(bad({ maxExpirySeconds: 0 })).toThrow(/whole number of seconds/)
    expect(bad({ maxExpirySeconds: 604_801 })).toThrow(/whole number of seconds/)
    expect(bad({ maxExpirySeconds: '60' })).toThrow(/whole number of seconds/)
  })

  test('endpoints must be https, except http on loopback hosts (emulators)', () => {
    const plan = (endpoint: string) =>
      planCloudDisks({ s3: { driver: 's3', bucket: 'b', endpoint } })
    expect(plan('http://localhost:9000')[0]).toMatchObject({ endpoint: 'http://localhost:9000' })
    expect(plan('http://127.0.0.1:9000')[0]).toMatchObject({ endpoint: 'http://127.0.0.1:9000' })
    expect(plan('http://[::1]:9000')[0]).toMatchObject({ endpoint: 'http://[::1]:9000' })
    expect(() => plan('http://minio.internal:9000')).toThrow(/must use https/)
    expect(() => plan('ftp://example.com')).toThrow(/must use https/)
    expect(() => plan('not a url')).toThrow(/must be a URL/)
  })

  test('the disks map and its entries must have the right shape; names are checked', () => {
    expect(() => planCloudDisks('s3')).toThrow(/disks must map/)
    expect(() => planCloudDisks([])).toThrow(/disks must map/)
    expect(() => planCloudDisks({ s3: null })).toThrow(/must be an object/)
    expect(() => planCloudDisks({ 'Bad Name': { driver: 's3', bucket: 'b' } })).toThrow(/disk name/)
    const error = (() => {
      try {
        planCloudDisks({ s3: { driver: 's3', bucket: 1 } })
      } catch (e) {
        return e
      }
      return undefined
    })()
    expect(error).toBeInstanceOf(FilesConfigError)
    expect((error as Error).message).toMatch(/^config\/filesystems\.ts: disk "s3"/)
  })
})

describe('planCloudDisks: Azure', () => {
  test('auth is inferred: connection string, then shared key, then managed identity', () => {
    expect(
      planCloudDisks({
        azure: {
          driver: 'azure',
          container: 'files',
          connectionString: 'DefaultEndpointsProtocol=https;AccountName=a;BlobEndpoint=https://a/',
        },
      }),
    ).toEqual([
      {
        name: 'azure',
        driver: 'azure-blob',
        container: 'files',
        auth: {
          kind: 'connection-string',
          connectionString: 'DefaultEndpointsProtocol=https;AccountName=a;BlobEndpoint=https://a/',
        },
      },
    ])
    expect(
      planCloudDisks({
        azure: {
          driver: 'azure-blob',
          container: 'files',
          account: 'acct',
          key: 'k',
          endpoint: 'https://acct.blob.core.windows.net',
          url: 'https://cdn.example.com',
          root: 'app',
          maxExpirySeconds: 120,
        },
      })[0],
    ).toEqual({
      name: 'azure',
      driver: 'azure-blob',
      container: 'files',
      auth: {
        kind: 'shared-key',
        account: 'acct',
        key: 'k',
        endpoint: 'https://acct.blob.core.windows.net',
      },
      publicUrl: 'https://cdn.example.com',
      root: 'app',
      maxExpirySeconds: 120,
    })
    expect(
      planCloudDisks({ azure: { driver: 'azure', container: 'files', account: 'acct' } })[0],
    ).toEqual({
      name: 'azure',
      driver: 'azure-blob',
      container: 'files',
      auth: { kind: 'managed-identity', account: 'acct' },
    })
  })

  test('missing values make the disk unconfigured and name the .env keys', () => {
    expect(planCloudDisks({ azure: { driver: 'azure' } })[0]).toEqual({
      name: 'azure',
      driver: 'azure-blob',
      unconfigured: true,
      missing: ['AZURE_STORAGE_CONTAINER', 'AZURE_STORAGE_ACCOUNT'],
    })
    expect(
      planCloudDisks({ azure: { driver: 'azure', container: 'c', auth: 'shared-key' } })[0],
    ).toMatchObject({ missing: ['AZURE_STORAGE_ACCOUNT', 'AZURE_STORAGE_KEY'] })
    expect(
      planCloudDisks({ azure: { driver: 'azure', container: 'c', auth: 'connection-string' } })[0],
    ).toMatchObject({ missing: ['AZURE_STORAGE_CONNECTION_STRING'] })
  })

  test('local emulators (Azurite over http on localhost) allow http SAS URLs', () => {
    expect(
      planCloudDisks({
        azure: {
          driver: 'azure',
          container: 'c',
          auth: 'managed-identity',
          endpoint: 'http://127.0.0.1:10000/devstoreaccount1',
        },
      })[0],
    ).toMatchObject({ allowHttp: true })
    expect(
      planCloudDisks({
        azure: {
          driver: 'azure',
          container: 'c',
          connectionString: 'UseDevelopmentStorage=true;BlobEndpoint=http://127.0.0.1:10000/x',
        },
      })[0],
    ).toMatchObject({ allowHttp: true })
  })

  test('an unknown auth mode stops boot', () => {
    expect(() =>
      planCloudDisks({ azure: { driver: 'azure', container: 'c', auth: 'password' } }),
    ).toThrow(/auth must be/)
  })
})

describe('planCloudDisks: gcs', () => {
  test('a full entry becomes a planned disk (ADC: no credentials at all)', () => {
    expect(
      planCloudDisks({
        gcs: {
          driver: 'gcs',
          bucket: 'uploads',
          projectId: 'acme-prod',
          url: 'https://cdn.example.com',
          root: 'app',
          maxExpirySeconds: 900,
        },
      }),
    ).toEqual([
      {
        name: 'gcs',
        driver: 'gcs',
        bucket: 'uploads',
        projectId: 'acme-prod',
        publicUrl: 'https://cdn.example.com',
        root: 'app',
        maxExpirySeconds: 900,
      },
    ])
  })

  test('a key file path and a loopback emulator are accepted', () => {
    const [disk] = planCloudDisks({
      gcs: {
        driver: 'gcs',
        bucket: 'b',
        keyFile: '/run/secrets/gcs.json',
        apiEndpoint: 'http://127.0.0.1:4443',
      },
    })
    expect(disk).toMatchObject({
      keyFilename: '/run/secrets/gcs.json',
      apiEndpoint: 'http://127.0.0.1:4443',
    })
  })

  test('an empty bucket is unconfigured and names the .env key', () => {
    const [disk] = planCloudDisks({ gcs: { driver: 'gcs', bucket: '' } })
    expect(disk && isUnconfigured(disk)).toBe(true)
    expect(disk).toEqual({
      name: 'gcs',
      driver: 'gcs',
      unconfigured: true,
      missing: ['GOOGLE_CLOUD_STORAGE_BUCKET'],
    })
  })

  test('a key in config is refused, in every spelling, with the way to fix it', () => {
    for (const setting of ['credentials', 'key', 'privateKey', 'keyJson'])
      expect(() => planCloudDisks({ gcs: { driver: 'gcs', bucket: 'b', [setting]: 'x' } })).toThrow(
        /workload identity/,
      )
    for (const keyFile of ['{"type":"service_account"}', 'a private_key b'])
      expect(() => planCloudDisks({ gcs: { driver: 'gcs', bucket: 'b', keyFile } })).toThrow(
        /path to a service-account key file/,
      )
  })

  test('unsafe or mistyped settings stop boot', () => {
    expect(() =>
      planCloudDisks({
        gcs: { driver: 'gcs', bucket: 'b', apiEndpoint: 'http://gcs.example.com' },
      }),
    ).toThrow(/https/)
    expect(() => planCloudDisks({ gcs: { driver: 'gcs', bucket: 7 } })).toThrow(/string/)
    expect(() =>
      planCloudDisks({ gcs: { driver: 'gcs', bucket: 'b', maxExpirySeconds: 604_801 } }),
    ).toThrow(FilesConfigError)
  })
})
