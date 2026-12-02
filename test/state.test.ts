import { chmod, lstat, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadState, saveState, type DaemonState } from '../src/state.js'

const STATE: DaemonState = {
  version: 1,
  deviceId: 'device-1',
  privateKeyPem: 'private key fixture',
  publicKeyPem: 'public key fixture',
  server: 'wss://hub.example/ws',
  enrolledAt: '2026-12-02T00:00:00.000Z',
  label: 'build host',
}

describe('state storage', () => {
  it('round-trips atomically with private permissions and no token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-state-'))
    const statePath = join(root, 'nested', 'state.json')
    await saveState(statePath, STATE)

    expect(await loadState(statePath)).toEqual(STATE)
    expect((await lstat(join(root, 'nested'))).mode & 0o777).toBe(0o700)
    expect((await lstat(statePath)).mode & 0o777).toBe(0o600)
    expect(await readFile(statePath, 'utf8')).not.toContain('enrollmentToken')
  })

  it.runIf(process.platform !== 'win32')('refuses group/world-accessible state', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-remote-state-'))
    const statePath = join(root, 'state.json')
    await saveState(statePath, STATE)
    await chmod(statePath, 0o644)

    await expect(loadState(statePath)).rejects.toThrow('group/world-accessible')
  })
})
