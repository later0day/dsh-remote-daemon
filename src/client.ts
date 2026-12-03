import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { arch, hostname, platform } from 'node:os'
import WebSocket, { type RawData } from 'ws'
import { handlePhase2 } from './handler.js'
import { CHANNEL_PTY_INPUT } from './channels.js'
import { ptyInput } from './pty.js'
import { type Logger, stderrLogger } from './log.js'
import {
  CAPABILITIES,
  CONTROL_PROTOCOL,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  ProtocolError,
  createHeartbeat,
  parseServerFrame,
  signHello,
  type HelloWithoutSignature,
  type PingFrame,
  type WelcomeFrame,
} from './protocol.js'
import { saveState, type DaemonState } from './state.js'

export const DAEMON_VERSION = '0.1.0'

interface EnrollmentIdentity {
  kind: 'enrollment'
  server: string
  token: string
  privateKeyPem: string
  publicKeyPem: string
  label?: string
}

interface DeviceIdentity {
  kind: 'device'
  state: DaemonState
}

type Identity = EnrollmentIdentity | DeviceIdentity

export interface DaemonOptions {
  signal: AbortSignal
  bootId?: string
  logger?: Logger
  random?: () => number
  retryBaseMs?: number
  retryCapMs?: number
}

export interface EnrollOptions extends DaemonOptions {
  server: string
  token: string
  statePath: string
  label?: string
}

export interface DaemonResult {
  terminal: boolean
  closeCode?: number
  closeReason?: string
}

interface SessionResult extends DaemonResult {
  welcomed: boolean
}

function exportPem(key: ReturnType<typeof generateKeyPairSync>['privateKey']): string
function exportPem(key: ReturnType<typeof generateKeyPairSync>['publicKey']): string
function exportPem(
  key:
    | ReturnType<typeof generateKeyPairSync>['privateKey']
    | ReturnType<typeof generateKeyPairSync>['publicKey'],
): string {
  const type = key.type === 'private' ? 'pkcs8' : 'spki'
  return key.export({ type, format: 'pem' }).toString()
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  return Buffer.concat(data)
}

function isTerminalClose(code: number, reason: string): boolean {
  if (code === 4003 || code === 4004 || code === 4005) return true
  const normalized = reason.toLowerCase().replaceAll('_', '-').replaceAll(' ', '-')
  return normalized.includes('revoked') || normalized.includes('auth-failed')
}

function pongFor(frame: PingFrame): Record<string, string | number> {
  return {
    type: 'pong',
    ...(frame.id === undefined ? {} : { id: frame.id }),
    ...(frame.nonce === undefined ? {} : { nonce: frame.nonce }),
    sentAt: Date.now(),
  }
}

function waitForRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(finish, milliseconds)
    function finish(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
  })
}

function createHello(identity: Identity, bootId: string): HelloWithoutSignature {
  if (identity.kind === 'enrollment') {
    return {
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      enrollmentToken: identity.token,
      publicKeyPem: identity.publicKeyPem,
      bootId,
      daemonVersion: DAEMON_VERSION,
      os: platform(),
      arch: arch(),
      hostname: hostname(),
      capabilities: [...CAPABILITIES],
      ...(identity.label === undefined ? {} : { label: identity.label }),
    }
  }

  return {
    type: 'hello',
    protocol: PROTOCOL_VERSION,
    deviceId: identity.state.deviceId,
    publicKeyPem: identity.state.publicKeyPem,
    bootId,
    daemonVersion: DAEMON_VERSION,
    os: platform(),
    arch: arch(),
    hostname: hostname(),
    capabilities: [...CAPABILITIES],
  }
}

function connectSession(
  identity: Identity,
  bootId: string,
  signal: AbortSignal,
  logger: Logger,
  onWelcome: (frame: WelcomeFrame) => Promise<boolean>,
): Promise<SessionResult> {
  const server = identity.kind === 'enrollment' ? identity.server : identity.state.server
  const privateKeyPem =
    identity.kind === 'enrollment' ? identity.privateKeyPem : identity.state.privateKeyPem

  return new Promise((resolve) => {
    const socket = new WebSocket(server, CONTROL_PROTOCOL, {
      handshakeTimeout: 15_000,
      maxPayload: MAX_MESSAGE_BYTES,
      perMessageDeflate: false,
    })
    let phase: 'challenge' | 'welcome' | 'active' = 'challenge'
    let heartbeatTimer: NodeJS.Timeout | undefined
    let generation: number | undefined
    let sequence = 1
    let welcomed = false
    let settled = false
    let processing = Promise.resolve()

    function send(value: unknown): void {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value))
    }

    function stopHeartbeat(): void {
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }

    function sendHeartbeat(): void {
      if (generation === undefined) return
      send(createHeartbeat(generation, sequence, bootId))
      sequence += 1
    }

    function protocolFailure(error: unknown): void {
      const message = error instanceof Error ? error.message : 'invalid protocol frame'
      logger.log('error', 'protocol error', { error: message })
      if (socket.readyState === WebSocket.OPEN) socket.close(1002, 'protocol error')
      else socket.terminate()
    }

    async function handleMessage(data: RawData, isBinary: boolean): Promise<void> {
      if (isBinary) {
        // Phase-2/3 binary frames: file-write data is consumed by the handler's
        // active listener; PTY input frames are routed here.
        const buf = rawDataToBuffer(data)
        if (buf.byteLength >= 7) {
          const channel = buf[0] ?? 1
          if (channel === CHANNEL_PTY_INPUT) {
            const streamId = buf.readUInt32BE(1)
            const length = buf.readUInt16BE(5)
            if (buf.byteLength >= 7 + length) ptyInput(streamId, buf.subarray(7, 7 + length))
            return
          }
        }
        return
      }
      const frame = parseServerFrame(rawDataToBuffer(data))
      if (frame === undefined) {
        handlePhase2(JSON.parse(rawDataToBuffer(data).toString()) as Record<string, unknown>, socket, identity.kind === 'device' ? identity.state : { deviceId: '', server: '' } as unknown as import('./state.js').DaemonState)
        return
      }
      if (frame.type === 'error') {
        logger.log('warn', 'server reported error', { code: frame.code, message: frame.message })
        return
      }

      if (frame.type === 'ping') {
        send(pongFor(frame))
        return
      }

      if (phase === 'challenge') {
        if (frame.type !== 'challenge') throw new ProtocolError('expected challenge')
        const withoutSignature = createHello(identity, bootId)
        send(signHello(frame.challenge, withoutSignature, privateKeyPem))
        phase = 'welcome'
        return
      }

      if (phase === 'welcome') {
        if (frame.type !== 'welcome') throw new ProtocolError('expected welcome')
        if (identity.kind === 'device' && frame.deviceId !== identity.state.deviceId) {
          throw new ProtocolError('welcome deviceId does not match state')
        }
        const closeAfterWelcome = await onWelcome(frame)
        welcomed = true
        generation = frame.generation
        phase = 'active'
        logger.log('info', 'connected', {
          deviceId: frame.deviceId,
          generation: frame.generation,
          heartbeatIntervalMs: frame.heartbeatIntervalMs,
        })
        if (closeAfterWelcome) {
          socket.close(1000, 'enrollment complete')
          return
        }
        sendHeartbeat()
        heartbeatTimer = setInterval(sendHeartbeat, frame.heartbeatIntervalMs)
        heartbeatTimer.unref()
        return
      }

      if (frame.type !== 'heartbeat-ack') {
        // Phase-2 frames are dispatched to the handler on the same socket
        const state = identity.kind === 'device' ? identity.state : { deviceId: '', server: '' } as unknown as import('./state.js').DaemonState
        handlePhase2(frame as unknown as Record<string, unknown>, socket, state)
        return
      }
      if (frame.generation !== generation || frame.seq >= sequence) {
        throw new ProtocolError('heartbeat acknowledgement does not match an emitted heartbeat')
      }
    }

    function gracefulClose(): void {
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(1000, 'shutdown')
      } else if (socket.readyState === WebSocket.CONNECTING) {
        socket.once('open', () => socket.close(1000, 'shutdown'))
      }
    }

    signal.addEventListener('abort', gracefulClose, { once: true })
    if (signal.aborted) gracefulClose()

    socket.on('open', () => {
      logger.log('info', 'websocket connected', { server })
      if (signal.aborted) gracefulClose()
    })
    socket.on('message', (data, isBinary) => {
      processing = processing.then(() => handleMessage(data, isBinary)).catch(protocolFailure)
    })
    socket.on('error', (error) => {
      logger.log('warn', 'websocket error', { error: error.message })
    })
    socket.on('close', (code, reasonBuffer) => {
      stopHeartbeat()
      signal.removeEventListener('abort', gracefulClose)
      if (settled) return
      settled = true
      const reason = reasonBuffer.toString('utf8')
      const terminal = isTerminalClose(code, reason)
      logger.log(terminal ? 'error' : 'warn', 'websocket closed', { code })
      void processing.finally(() => {
        resolve({
          terminal,
          closeCode: code,
          ...(reason.length === 0 ? {} : { closeReason: reason }),
          welcomed,
        })
      })
    })
  })
}

async function maintainConnection(
  initialIdentity: Identity,
  statePath: string | undefined,
  options: DaemonOptions,
): Promise<DaemonResult> {
  const bootId = options.bootId ?? randomUUID()
  const logger = options.logger ?? stderrLogger
  const random = options.random ?? Math.random
  const retryBaseMs = options.retryBaseMs ?? 1_000
  const retryCapMs = options.retryCapMs ?? 30_000
  let identity = initialIdentity
  let retryAttempt = 0
  let enrollmentCompleted = false

  while (!options.signal.aborted) {
    const result = await connectSession(identity, bootId, options.signal, logger, async (welcome) => {
      if (identity.kind !== 'enrollment') return false
      if (statePath === undefined) throw new Error('enrollment state path is missing')
      const state: DaemonState = {
        version: 1,
        deviceId: welcome.deviceId,
        privateKeyPem: identity.privateKeyPem,
        publicKeyPem: identity.publicKeyPem,
        server: identity.server,
        enrolledAt: new Date().toISOString(),
        ...(identity.label === undefined ? {} : { label: identity.label }),
      }
      await saveState(statePath, state)
      identity = { kind: 'device', state }
      enrollmentCompleted = true
      logger.log('info', 'enrollment state saved', { deviceId: state.deviceId, statePath })
      return true
    })

    if (options.signal.aborted) {
      return {
        terminal: false,
        ...(result.closeCode === undefined ? {} : { closeCode: result.closeCode }),
      }
    }
    if (result.terminal) return result
    if (enrollmentCompleted && result.welcomed) return result
    if (result.welcomed) retryAttempt = 0

    const exponentialCap = Math.min(retryCapMs, retryBaseMs * 2 ** Math.min(retryAttempt, 20))
    const delay = Math.floor(random() * exponentialCap)
    logger.log('info', 'reconnecting', { delayMs: delay })
    retryAttempt += 1
    await waitForRetry(delay, options.signal)
  }

  return { terminal: false }
}

export async function enrollDaemon(options: EnrollOptions): Promise<DaemonResult> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const identity: EnrollmentIdentity = {
    kind: 'enrollment',
    server: options.server,
    token: options.token,
    privateKeyPem: exportPem(privateKey),
    publicKeyPem: exportPem(publicKey),
    ...(options.label === undefined ? {} : { label: options.label }),
  }
  return maintainConnection(identity, options.statePath, options)
}

export async function runDaemon(
  state: DaemonState,
  options: DaemonOptions,
): Promise<DaemonResult> {
  return maintainConnection({ kind: 'device', state }, undefined, options)
}
