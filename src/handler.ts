/**
 * Phase-2 handler: dispatches exec-request/file-* frames from the hub to the
 * executor, forwarding binary stdout/stderr/file-data back through the WSS.
 * Attached in the active phase of the WSS connection, alongside heartbeat.
 * @module dsh-remote-daemon/handler
 */
import WebSocket from 'ws'
import { stderrLogger } from './log.js'
import { defaultLedger } from './ledger.js'
import { exec as execCmd, cancelExec } from './executor.js'
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'

import {
  CHANNEL_STDOUT, CHANNEL_STDERR, CHANNEL_FILE_DATA,
  packBinary,
} from './channels.js'

export function handlePhase2(frame: Record<string, unknown>, ws: WebSocket, state: unknown): void {
  const logger = stderrLogger
  const type = String(frame.type ?? '')
  const send = (f: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(f)) }

  if (type === 'exec-request') {
    const opId = String(frame.operationId ?? '')
    const cmd = String(frame.command ?? '')
    const cwd = frame.cwd === undefined ? undefined : String(frame.cwd)
    const env = frame.env !== null && typeof frame.env === 'object' ? frame.env as Record<string, string> : undefined
    const deadlineMs = frame.deadlineMs === undefined ? undefined : Number(frame.deadlineMs)
    const maxOutputBytes = frame.maxOutputBytes === undefined ? undefined : Number(frame.maxOutputBytes)
    const streamId = Number(frame.streamId ?? 0)
    if (!opId || !cmd || !streamId || streamId < 1) return

    defaultLedger.getOrCreate(opId, 'exec', cwd).then(op => {
      defaultLedger.transition(op.opId, 'accepted')
      execCmd(op, cmd, env, deadlineMs).then(handle => {
        send({ type: 'exec-accepted', streamId, operationId: opId, pid: handle.pid })

        // forward buffered stdout/stderr that accumulated before this frame was sent
        const drain = () => {
          if (handle.done) {
            defaultLedger.getEvents(opId).forEach(e => {
              const bin = packBinary(e.channel === 'stdout' ? CHANNEL_STDOUT : CHANNEL_STDERR, streamId, e.data)
              if (ws.readyState === WebSocket.OPEN) ws.send(bin)
            })
            send({ type: 'exec-exit', streamId, exitCode: handle.exitCode, signal: handle.signal, truncated: handle.truncated })
            return
          }
          const events = defaultLedger.getEvents(opId)
          for (const e of events) {
            const bin = packBinary(e.channel === 'stdout' ? CHANNEL_STDOUT : CHANNEL_STDERR, streamId, e.data)
            if (ws.readyState === WebSocket.OPEN) ws.send(bin)
          }
          setTimeout(drain, 50)
        }
        drain()
      }).catch(err => {
        send({ type: 'exec-exit', streamId, exitCode: -1, signal: undefined, truncated: false })
        logger.log('warn', 'exec failed', { opId, error: err.message })
      })
    })
    return
  }

  if (type === 'stream-abort') {
    const streamId = Number(frame.streamId ?? 0)
    if (!streamId) return
    // Find the op by scanning active list — exec-request carries opId, abort only has streamId
    cancelExec(String(streamId))
    return
  }

  if (type === 'file-read-request') {
    const opId = String(frame.operationId ?? '')
    const path = String(frame.path ?? '')
    const offset = Number(frame.offset ?? 0) | 0
    const maxBytes = Number(frame.maxBytes ?? 4096) | 0
    const streamId = Number(frame.streamId ?? 0)
    if (!opId || !path || !streamId) return
    defaultLedger.getOrCreate(opId, 'read-file').then(op => {
      defaultLedger.transition(op.opId, 'started')
      open(path, 'r').then(async fd => {
        try {
          const buf = Buffer.alloc(Math.min(maxBytes, 16 * 1024 * 1024))
          const { bytesRead } = await fd.read(buf, 0, buf.length, offset)
          await fd.close()
          const data = buf.subarray(0, bytesRead)
          const truncated = bytesRead < maxBytes ? false : true // conservative
          send({ type: 'file-read-chunk', streamId, size: data.byteLength })
          if (ws.readyState === WebSocket.OPEN) ws.send(packBinary(CHANNEL_FILE_DATA, streamId, data))
          send({ type: 'file-read-result', streamId, size: data.byteLength, truncated })
          defaultLedger.transition(op.opId, 'completed')
        } catch (e) {
          await fd.close().catch(() => {})
          send({ type: 'file-read-result', streamId, size: 0, truncated: true })
          defaultLedger.transition(op.opId, 'failed', { error: (e as Error).message })
        }
      }).catch(err => {
        send({ type: 'file-read-result', streamId, size: 0, truncated: true })
        defaultLedger.transition(op.opId, 'failed', { error: err.message })
      })
    })
    return
  }

  if (type === 'file-write-request') {
    const opId = String(frame.operationId ?? '')
    const path = String(frame.path ?? '')
    const size = Number(frame.size ?? 0)
    const mode = frame.mode === undefined ? 0o644 : Number(frame.mode)
    const streamId = Number(frame.streamId ?? 0)
    if (!opId || !path || !streamId) return

    defaultLedger.getOrCreate(opId, 'write-file').then(op => {
      defaultLedger.transition(op.opId, 'started')
      send({ type: 'file-write-accepted', streamId, operationId: opId })

      // Accumulate file-data binary frames
      const chunks: Buffer[] = []
      let total = 0
      const timer = setTimeout(() => {
        if (total === 0) { defaultLedger.transition(op.opId, 'timeout', { error: 'no data received for write' }); send({ type: 'file-write-result', streamId, committed: false }) }
      }, 30_000)
      const onMessage = (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
        if (!isBinary) return
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        if (buf[0] === CHANNEL_FILE_DATA && buf.readUInt32BE(1) === streamId) {
          chunks.push(buf.subarray(5))
          total += buf.subarray(5).length
          if (total >= size) {
            clearTimeout(timer)
            const content = Buffer.concat(chunks)
            const hash = createHash('sha256').update(content).digest('hex')
            import('node:fs/promises').then(fs => {
              fs.writeFile(path, content, { mode }).then(() => {
                send({ type: 'file-write-result', streamId, committed: true, sha256: hash })
                defaultLedger.transition(op.opId, 'completed')
              }).catch(e => {
                send({ type: 'file-write-result', streamId, committed: false })
                defaultLedger.transition(op.opId, 'failed', { error: e.message })
              })
            })
            ws.off('message', onMessage)
          }
        }
      }
      ws.on('message', onMessage)
    })
    return
  }
}