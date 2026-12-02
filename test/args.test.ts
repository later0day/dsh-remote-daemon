import { describe, expect, it } from 'vitest'
import { ArgumentError, parseArgs } from '../src/args.js'

describe('argument parser', () => {
  const env = { DSH_REMOTE_HOME: '/tmp/remote-home' }

  it('parses enrollment options and normalizes the server URL', () => {
    expect(
      parseArgs(
        [
          'enroll',
          '--server',
          'wss://hub.example/control',
          '--token=one-time',
          '--label',
          'worker 7',
        ],
        env,
      ),
    ).toEqual({
      command: 'enroll',
      server: 'wss://hub.example/control',
      token: 'one-time',
      state: '/tmp/remote-home/state.json',
      label: 'worker 7',
    })
  })

  it('parses run and status state paths', () => {
    expect(parseArgs(['run'], env)).toEqual({
      command: 'run',
      state: '/tmp/remote-home/state.json',
    })
    expect(parseArgs(['status', '--state', '/secure/device.json'], env)).toEqual({
      command: 'status',
      state: '/secure/device.json',
    })
  })

  it('rejects missing, duplicate, and unknown options', () => {
    expect(() => parseArgs(['enroll', '--server', 'ws://localhost'], env)).toThrow(ArgumentError)
    expect(() => parseArgs(['run', '--state=a', '--state=b'], env)).toThrow('duplicate option')
    expect(() => parseArgs(['run', '--token', 'secret'], env)).toThrow('unknown option')
  })
})
