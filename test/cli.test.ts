import { describe, expect, it } from 'vitest'
import { daemonExitCode } from '../src/cli.js'

describe('daemon process exit policy', () => {
  it('stops supervision cleanly after a terminal rejection of an enrolled device', () => {
    expect(daemonExitCode('run', true)).toBe(0)
  })

  it('still reports enrollment rejection as a failure', () => {
    expect(daemonExitCode('enroll', true)).toBe(1)
    expect(daemonExitCode('enroll', false)).toBe(0)
    expect(daemonExitCode('run', false)).toBe(0)
  })
})
