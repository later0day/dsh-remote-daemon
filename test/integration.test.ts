import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { enrollDaemon, runDaemon } from '../src/client.js'
import { CONTROL_PROTOCOL, verifyHelloSignature, type HelloFrame } from '../src/protocol.js'
import { loadState } from '../src/state.js'

const silentLogger = { log: () => undefined }
const servers: WebSocketServer[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          for (const client of server.clients) client.terminate()
          server.close(() => resolve())
        }),
    ),
  )
})

describe('daemon websocket integration', () => {
  it(
    'enrolls, authenticates, heartbeats, and reconnects after 4001',
    async () => {
      let connectionNumber = 0
      let enrollmentHeartbeats = 0
      let runHeartbeats = 0
      let serverError: Error | undefined
      const enrollController = new AbortController()
      const runController = new AbortController()

      const server = new WebSocketServer({
        port: 0,
        handleProtocols(protocols) {
          return protocols.has(CONTROL_PROTOCOL) ? CONTROL_PROTOCOL : false
        },
      })
      servers.push(server)
      await new Promise<void>((resolve) => server.once('listening', resolve))

      server.on('connection', (socket: WebSocket) => {
        connectionNumber += 1
        const thisConnection = connectionNumber
        const challenge = `challenge-${thisConnection}`
        let hello: HelloFrame | undefined
        socket.send(
          JSON.stringify({
            type: 'challenge',
            protocol: 1,
            challenge,
            serverTime: new Date().toISOString(),
          }),
        )

        socket.on('message', (raw, isBinary) => {
          try {
            if (isBinary) throw new Error('client sent a binary frame')
            const frame = JSON.parse(raw.toString()) as Record<string, unknown>
            if (frame.type === 'hello') {
              hello = frame as unknown as HelloFrame
              if (!verifyHelloSignature(challenge, hello)) throw new Error('invalid hello signature')
              if (thisConnection === 1) {
                if (hello.deviceId !== undefined || hello.enrollmentToken !== 'single-use') {
                  throw new Error('invalid enrollment hello')
                }
              } else if (hello.deviceId !== 'device-integration' || 'enrollmentToken' in hello) {
                throw new Error('invalid authenticated hello')
              }
              socket.send(
                JSON.stringify({
                  type: 'welcome',
                  protocol: 1,
                  deviceId: 'device-integration',
                  generation: thisConnection,
                  heartbeatIntervalMs: 25,
                  leaseMs: 200,
                  serverTime: new Date().toISOString(),
                }),
              )
              return
            }

            if (frame.type === 'heartbeat') {
              if (hello === undefined) throw new Error('heartbeat arrived before hello')
              socket.send(
                JSON.stringify({
                  type: 'heartbeat-ack',
                  generation: frame.generation,
                  seq: frame.seq,
                  serverTime: new Date().toISOString(),
                }),
              )
              if (thisConnection === 1) {
                enrollmentHeartbeats += 1
                enrollController.abort()
              } else {
                runHeartbeats += 1
                if (thisConnection === 2) socket.close(4001, 'superseded')
                if (thisConnection === 3) runController.abort()
              }
            }
          } catch (error) {
            serverError = error instanceof Error ? error : new Error(String(error))
            enrollController.abort()
            runController.abort()
          }
        })
      })

      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('server did not bind TCP')
      const statePath = join(await mkdtemp(join(tmpdir(), 'dsh-remote-integration-')), 'state.json')

      const enrollResult = await enrollDaemon({
        server: `ws://127.0.0.1:${address.port}`,
        token: 'single-use',
        statePath,
        signal: enrollController.signal,
        logger: silentLogger,
        retryBaseMs: 5,
        retryCapMs: 10,
        random: () => 0,
      })
      expect(enrollResult.terminal).toBe(false)
      const state = await loadState(statePath)
      expect(state.deviceId).toBe('device-integration')
      expect(JSON.stringify(state)).not.toContain('single-use')

      const runResult = await runDaemon(state, {
        signal: runController.signal,
        logger: silentLogger,
        retryBaseMs: 5,
        retryCapMs: 10,
        random: () => 0,
      })

      if (serverError !== undefined) throw serverError
      expect(runResult.terminal).toBe(false)
      expect(connectionNumber).toBe(3)
      expect(enrollmentHeartbeats).toBe(0)
      expect(runHeartbeats).toBeGreaterThanOrEqual(2)
    },
    10_000,
  )
})
