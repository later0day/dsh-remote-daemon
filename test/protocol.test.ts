import { describe, expect, it } from 'vitest'
import {
  parseServerFrame,
  signHello,
  signaturePayload,
  verifyHelloSignature,
  type HelloWithoutSignature,
} from '../src/protocol.js'

const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAopeHh52ztamXUHt5ZoT4/UsL6Zg4krpcMCYyfaqq6Ds=
-----END PUBLIC KEY-----
`

const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIN8AiUqBSJz+Je7AbhcNmUkhjSqLfhTBbKcnDjVAY8v0
-----END PRIVATE KEY-----
`

function hello(): HelloWithoutSignature {
  return {
    type: 'hello',
    protocol: 1,
    enrollmentToken: 'must-not-appear',
    publicKeyPem: PUBLIC_KEY,
    bootId: '00000000-0000-4000-8000-000000000001',
    daemonVersion: '0.1.0',
    os: 'linux',
    arch: 'x64',
    hostname: 'remote-one',
    capabilities: ['z-last', 'heartbeat-v1'],
  }
}

describe('signaturePayload', () => {
  it('is stable, fixed-order, and excludes the enrollment token', () => {
    const payload = signaturePayload('Y2hhbGxlbmdl', hello()).toString('utf8')
    expect(payload).toBe(
      'dsh-remote-control.v1\nY2hhbGxlbmdl\n' +
        '{"protocol":1,"deviceId":null,"enrollmentTokenPresent":true,' +
        '"publicKeySha256":"xtCCkFD967TCkds_cTVki1-MTutmg7rV5Z2wHrGbjn8",' +
        '"bootId":"00000000-0000-4000-8000-000000000001","daemonVersion":"0.1.0",' +
        '"os":"linux","arch":"x64","hostname":"remote-one",' +
        '"capabilities":["heartbeat-v1","z-last"]}',
    )
    expect(payload).not.toContain('must-not-appear')
  })

  it('parses server error frames without treating an intentional close as protocol corruption', () => {
    expect(parseServerFrame(JSON.stringify({ type: 'error', code: 'revoked', message: 'device revoked' })))
      .toEqual({ type: 'error', code: 'revoked', message: 'device revoked' })
  })

  it('signs and verifies an Ed25519 hello', () => {
    const signed = signHello('Y2hhbGxlbmdl', hello(), PRIVATE_KEY)
    expect(verifyHelloSignature('Y2hhbGxlbmdl', signed)).toBe(true)
    expect(verifyHelloSignature('b3RoZXI', signed)).toBe(false)
  })
})
