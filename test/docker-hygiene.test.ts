import { describe, expect, test } from 'vitest'
import { containerLabels, SUITE, staleContainers } from './support/docker-hygiene.ts'

describe('docker hygiene (test containers never outlive the run)', () => {
  test('containers are labelled with this suite and the process that started them', () => {
    expect(containerLabels()).toEqual([
      '--label',
      `strutvane.test.suite=${SUITE}`,
      '--label',
      `strutvane.test.pid=${process.pid}`,
    ])
  })

  test('only containers whose starting process is gone are stale', () => {
    const listing = 'old-run\t111\r\nlive-run\t222\nno-pid\t\n\n'
    expect(staleContainers(listing, (pid) => pid === 222)).toEqual(['old-run', 'no-pid'])
    expect(staleContainers('', () => false)).toEqual([])
  })
})
