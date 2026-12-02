import {
  createHash,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyLike,
} from 'node:crypto'

export const CONTROL_PROTOCOL = 'dsh-remote-control.v1'
export const PROTOCOL_VERSION = 1 as const
export const MAX_MESSAGE_BYTES = 1024 * 1024
export const CAPABILITIES = ['heartbeat-v1','exec-v1','files-v1'] as const

export interface HelloWithoutSignature {
  type: 'hello'
  protocol: 1
  deviceId?: string
  enrollmentToken?: string
  publicKeyPem: string
  bootId: string
  daemonVersion: string
  os: string
  arch: string
  hostname: string
  capabilities: string[]
  label?: string
}

export interface HelloFrame extends HelloWithoutSignature {
  signature: string
}

export interface ChallengeFrame {
  type: 'challenge'
  protocol: 1
  challenge: string
  serverTime: string
}

export interface WelcomeFrame {
  type: 'welcome'
  protocol: 1
  deviceId: string
  generation: number
  heartbeatIntervalMs: number
  leaseMs: number
  serverTime: string
}

export interface HeartbeatAckFrame {
  type: 'heartbeat-ack'
  generation: number
  seq: number
  serverTime?: string
}

export interface PingFrame {
  type: 'ping'
  id?: string
  nonce?: string
  serverTime?: string
  sentAt?: string
}

export interface ErrorFrame {
  type: 'error'
  code: string
  message: string
}

export type ServerFrame = ChallengeFrame | WelcomeFrame | HeartbeatAckFrame | PingFrame | ErrorFrame

export interface HeartbeatFrame {
  type: 'heartbeat'
  generation: number
  seq: number
  bootId: string
  sentAt: string
  health: { daemon: 'ok' }
}

export class ProtocolError extends Error {
  override name = 'ProtocolError'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(object: Record<string, unknown>, key: string): string {
  const value = object[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProtocolError(`${key} must be a non-empty string`)
  }
  return value
}

function optionalString(object: Record<string, unknown>, key: string): string | undefined {
  const value = object[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProtocolError(`${key} must be a non-empty string when present`)
  }
  return value
}

function requireNumber(object: Record<string, unknown>, key: string): number {
  const value = object[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ProtocolError(`${key} must be a finite number`)
  }
  return value
}

function optionalNumber(object: Record<string, unknown>, key: string): number | undefined {
  const value = object[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ProtocolError(`${key} must be a finite number when present`)
  }
  return value
}

function requireNonNegativeInteger(object: Record<string, unknown>, key: string): number {
  const value = requireNumber(object, key)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolError(`${key} must be a non-negative integer`)
  }
  return value
}

function requirePositiveInteger(object: Record<string, unknown>, key: string): number {
  const value = requireNumber(object, key)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ProtocolError(`${key} must be a positive integer`)
  }
  return value
}

function assertKeys(object: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed)
  const unexpected = Object.keys(object).find((key) => !allowedSet.has(key))
  if (unexpected !== undefined) {
    throw new ProtocolError(`unexpected field: ${unexpected}`)
  }
}

function parseJson(data: string | Buffer): Record<string, unknown> {
  const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
  if (bytes > MAX_MESSAGE_BYTES) throw new ProtocolError('message exceeds 1 MiB')

  let value: unknown
  try {
    value = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'))
  } catch {
    throw new ProtocolError('message is not valid JSON')
  }
  if (!isRecord(value)) throw new ProtocolError('message must be a JSON object')
  return value
}

export function parseServerFrame(data: string | Buffer): ServerFrame | undefined {
  const object = parseJson(data)
  const type = requireString(object, 'type')

  if (type === 'challenge') {
    assertKeys(object, ['type', 'protocol', 'challenge', 'serverTime'])
    if (object.protocol !== PROTOCOL_VERSION) throw new ProtocolError('protocol mismatch')
    const challenge = requireString(object, 'challenge')
    if (!/^[A-Za-z0-9_-]+$/.test(challenge)) {
      throw new ProtocolError('challenge must be base64url')
    }
    return {
      type,
      protocol: PROTOCOL_VERSION,
      challenge,
      serverTime: requireString(object, 'serverTime'),
    }
  }

  if (type === 'welcome') {
    assertKeys(object, [
      'type',
      'protocol',
      'deviceId',
      'generation',
      'heartbeatIntervalMs',
      'leaseMs',
      'serverTime',
    ])
    if (object.protocol !== PROTOCOL_VERSION) throw new ProtocolError('protocol mismatch')
    return {
      type,
      protocol: PROTOCOL_VERSION,
      deviceId: requireString(object, 'deviceId'),
      generation: requirePositiveInteger(object, 'generation'),
      heartbeatIntervalMs: requirePositiveInteger(object, 'heartbeatIntervalMs'),
      leaseMs: requirePositiveInteger(object, 'leaseMs'),
      serverTime: requireString(object, 'serverTime'),
    }
  }

  if (type === 'heartbeat-ack') {
    assertKeys(object, ['type', 'generation', 'seq', 'serverTime'])
    const serverTime = optionalString(object, 'serverTime')
    return {
      type,
      generation: requireNonNegativeInteger(object, 'generation'),
      seq: requireNonNegativeInteger(object, 'seq'),
      ...(serverTime === undefined ? {} : { serverTime }),
    }
  }

  if (type === 'ping') {
    assertKeys(object, ['type', 'id', 'nonce', 'serverTime', 'sentAt'])
    const id = optionalString(object, 'id')
    const nonce = optionalString(object, 'nonce')
    const serverTime = optionalString(object, 'serverTime')
    const sentAt = optionalString(object, 'sentAt')
    return {
      type,
      ...(id === undefined ? {} : { id }),
      ...(nonce === undefined ? {} : { nonce }),
      ...(serverTime === undefined ? {} : { serverTime }),
      ...(sentAt === undefined ? {} : { sentAt }),
    }
  }

  if (type === 'error') {
    assertKeys(object, ['type', 'code', 'message'])
    return { type, code: requireString(object, 'code'), message: requireString(object, 'message') }
  }

  return undefined
throw new ProtocolError(`unsupported frame type: ${type}`)
}

export function publicKeySha256(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(der).digest('base64url')
}

export function signaturePayload(
  challenge: string,
  helloWithoutSignature: HelloWithoutSignature,
): Buffer {
  const fixedFields = {
    protocol: helloWithoutSignature.protocol,
    deviceId: helloWithoutSignature.deviceId ?? null,
    enrollmentTokenPresent: helloWithoutSignature.enrollmentToken !== undefined,
    publicKeySha256: publicKeySha256(helloWithoutSignature.publicKeyPem),
    bootId: helloWithoutSignature.bootId,
    daemonVersion: helloWithoutSignature.daemonVersion,
    os: helloWithoutSignature.os,
    arch: helloWithoutSignature.arch,
    hostname: helloWithoutSignature.hostname,
    capabilities: [...new Set(helloWithoutSignature.capabilities)].sort(),
  }
  return Buffer.from(`${CONTROL_PROTOCOL}\n${challenge}\n${JSON.stringify(fixedFields)}`, 'utf8')
}

export function signHello(
  challenge: string,
  helloWithoutSignature: HelloWithoutSignature,
  privateKey: KeyLike | string,
): HelloFrame {
  const signature = cryptoSign(null, signaturePayload(challenge, helloWithoutSignature), privateKey)
  return { ...helloWithoutSignature, signature: signature.toString('base64') }
}

export function verifyHelloSignature(challenge: string, hello: HelloFrame): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(hello.signature)) return false
  const { signature, ...withoutSignature } = hello
  try {
    return cryptoVerify(
      null,
      signaturePayload(challenge, withoutSignature),
      createPublicKey(hello.publicKeyPem),
      Buffer.from(signature, 'base64'),
    )
  } catch {
    return false
  }
}

export function createHeartbeat(
  generation: number,
  seq: number,
  bootId: string,
  sentAt = new Date().toISOString(),
): HeartbeatFrame {
  return {
    type: 'heartbeat',
    generation,
    seq,
    bootId,
    sentAt,
    health: { daemon: 'ok' },
  }
}
