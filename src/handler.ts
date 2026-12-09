/**
 * Phase-2 handler: dispatches exec-request/file-* frames from the hub to the
 * executor, forwarding binary stdout/stderr/file-data back through the WSS.
 * Installed on the socket during the active phase, alongside heartbeat.
 *
 * Correctness rules this module owns:
 *  - per-operation send cursors so journal replay never duplicates output;
 *  - all binary payloads go through chunked framing (≤65535 bytes per frame);
 *  - stream-abort maps streamId → operation id, not the other way round;
 *  - file writes use the 7-byte header offsets and atomic temp+rename.
 * @module dsh-remote-daemon/handler
 */
import { createHash, randomUUID } from 'node:crypto'
import { rename, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import WebSocket from 'ws'
import { stderrLogger } from './log.js'
import { defaultLedger } from './ledger.js'
import { exec as execCmd, cancelExec } from './executor.js'
import { CHANNEL_FILE_DATA, CHANNEL_STDERR, CHANNEL_STDOUT, packBinary, sendBinary } from './channels.js'
import { canonicalExistingPath, openAllowedFile, openAllowedWritablePath, rootsFromFrame, scopeFromFrame, type WritablePathHandle } from './path-policy.js'
import { openPty, ptyClose, ptyResize, ptyStreams } from './pty.js'

const WS_OPEN = 1
const MAX_FILE_READ_BYTES = 32 * 1024 * 1024
const MAX_FILE_WRITE_BYTES = 32 * 1024 * 1024
const SEND_CURSOR = new WeakMap<WebSocket, Map<string, number>>()
const STREAM_OWNER = new WeakMap<WebSocket, Map<number, string>>()
const STREAM_ABORT = new WeakMap<WebSocket, Map<number, () => void>>()

function cursorFor(ws: WebSocket, opId: string): number {
  let map = SEND_CURSOR.get(ws)
  if (map === undefined) { map = new Map(); SEND_CURSOR.set(ws, map) }
  return map.get(opId) ?? 0
}

function advanceCursor(ws: WebSocket, opId: string, seq: number): void {
  let map = SEND_CURSOR.get(ws)
  if (map === undefined) { map = new Map(); SEND_CURSOR.set(ws, map) }
  map.set(opId, seq)
}

function ownerFor(ws: WebSocket, streamId: number): string | undefined {
  return STREAM_OWNER.get(ws)?.get(streamId)
}

function claimStream(ws: WebSocket, streamId: number, opId: string): void {
  let map = STREAM_OWNER.get(ws)
  if (map === undefined) { map = new Map(); STREAM_OWNER.set(ws, map) }
  map.set(streamId, opId)
}

function registerAbort(ws: WebSocket, streamId: number, abort: () => void): void {
  let map = STREAM_ABORT.get(ws)
  if (map === undefined) { map = new Map(); STREAM_ABORT.set(ws, map) }
  map.set(streamId, abort)
}

function releaseStream(ws: WebSocket, streamId: number): void {
  STREAM_OWNER.get(ws)?.delete(streamId)
  STREAM_ABORT.get(ws)?.delete(streamId)
}

export function handlePhase2(frame: Record<string, unknown>, ws: WebSocket, _state: unknown): void {
  const logger = stderrLogger
  const type = String(frame.type ?? '')
  const send = (f: unknown) => { if (ws.readyState === WS_OPEN) ws.send(JSON.stringify(f)) }

  if (type === 'exec-request') {
    const opId = String(frame.operationId ?? '')
    const command = String(frame.command ?? '')
    const cwd = frame.cwd === undefined ? undefined : String(frame.cwd)
    const env = frame.env !== null && typeof frame.env === 'object' && !Array.isArray(frame.env)
      ? frame.env as Record<string, string>
      : undefined
    const deadlineMs = frame.deadlineMs === undefined ? undefined : Number(frame.deadlineMs)
    const maxOutputBytes = frame.maxOutputBytes === undefined ? undefined : Number(frame.maxOutputBytes)
    const streamId = Number(frame.streamId ?? 0)
    if (opId === '' || command === '' || !Number.isSafeInteger(streamId) || streamId < 1) return

    claimStream(ws, streamId, opId)
    void (async () => {
      const canonicalCwd = cwd === undefined
        ? undefined
        : await canonicalExistingPath(cwd, rootsFromFrame(frame), scopeFromFrame(frame))
      const op = await defaultLedger.getOrCreate(opId, 'exec', canonicalCwd)
      const existing = defaultLedger.get(op.opId)
      if (existing !== undefined && (existing.state === 'running' || existing.state === 'started')) return

      defaultLedger.transition(op.opId, 'accepted')
      const handle = await execCmd(op, command, env, deadlineMs, maxOutputBytes)
      send({ type: 'exec-accepted', streamId, operationId: opId, pid: handle.pid })

      await handle.drain()
      // Journal replay with a send cursor: every event is forwarded exactly once.
      const events = defaultLedger.getEvents(opId, cursorFor(ws, opId))
      for (const event of events) {
        sendBinary(ws, WS_OPEN, event.channel === 'stdout' ? CHANNEL_STDOUT : CHANNEL_STDERR, streamId, event.data)
        advanceCursor(ws, opId, event.seq)
      }
      send({
        type: 'exec-exit', streamId, exitCode: handle.exitCode,
        ...(handle.signal === undefined ? {} : { signal: handle.signal }),
        ...(handle.error === undefined ? {} : { error: handle.error }),
        ...(handle.timedOut ? { timedOut: true } : {}),
        truncated: handle.truncated,
        stdoutTruncated: handle.stdoutTruncated,
        stderrTruncated: handle.stderrTruncated,
      })
      releaseStream(ws, streamId)
    })().catch(error => {
      const message = error instanceof Error ? error.message : String(error)
      send({ type: 'exec-exit', streamId, exitCode: -1, truncated: false, error: message })
      releaseStream(ws, streamId)
      logger.log('warn', 'exec failed', { opId, error: message })
    })
    return
  }

  if (type === 'pty-open') {
    const streamId = Number(frame.streamId ?? 0)
    if (!Number.isSafeInteger(streamId) || streamId < 1) return
    const command = frame.command === undefined ? undefined : String(frame.command)
    const cols = frame.cols === undefined ? 80 : Number(frame.cols)
    const rows = frame.rows === undefined ? 24 : Number(frame.rows)
    const cwd = frame.cwd === undefined ? undefined : String(frame.cwd)
    void (async () => {
      const canonicalCwd = cwd === undefined
        ? undefined
        : await canonicalExistingPath(cwd, rootsFromFrame(frame), scopeFromFrame(frame))
      const error = openPty(ws, streamId, {
        ...(command === undefined ? {} : { command }),
        cols,
        rows,
        ...(canonicalCwd === undefined ? {} : { cwd: canonicalCwd }),
      })
      if (error === undefined) send({ type: 'pty-opened', streamId })
      else send({ type: 'pty-error', streamId, error })
    })().catch(error => {
      send({ type: 'pty-error', streamId, error: error instanceof Error ? error.message : String(error) })
    })
    return
  }

  if (type === 'pty-resize') {
    const streamId = Number(frame.streamId ?? 0)
    const cols = Number(frame.cols ?? 80)
    const rows = Number(frame.rows ?? 24)
    if (!Number.isSafeInteger(streamId) || streamId < 1) return
    const resized = ptyResize(streamId, cols, rows)
    send(resized ? { type: 'pty-resized', streamId } : { type: 'pty-error', streamId, error: 'no such pty' })
    return
  }

  if (type === 'pty-close') {
    const streamId = Number(frame.streamId ?? 0)
    if (!Number.isSafeInteger(streamId) || streamId < 1) return
    const closed = ptyClose(streamId)
    send(closed ? { type: 'pty-closed', streamId } : { type: 'pty-error', streamId, error: 'no such pty' })
    return
  }

  if (type === 'pty-list') {
    send({ type: 'pty-sessions', streams: ptyStreams() })
    return
  }

  if (type === 'stream-abort') {
    const streamId = Number(frame.streamId ?? 0)
    if (!Number.isSafeInteger(streamId) || streamId < 1) return
    const abort = STREAM_ABORT.get(ws)?.get(streamId)
    if (abort !== undefined) abort()
    else {
      const owner = ownerFor(ws, streamId)
      if (owner !== undefined) cancelExec(owner)
    }
    return
  }

  if (type === 'file-read-request') {
    const opId = String(frame.operationId ?? '')
    const path = String(frame.path ?? '')
    const offset = Number(frame.offset ?? 0)
    const maxBytes = Number(frame.maxBytes ?? 4096)
    const streamId = Number(frame.streamId ?? 0)
    if (opId === '' || path === '' || !Number.isSafeInteger(streamId) || streamId < 1
      || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return

    claimStream(ws, streamId, opId)
    let aborted = false
    let fd: FileHandle | undefined
    registerAbort(ws, streamId, () => {
      if (aborted) return
      aborted = true
      void fd?.close().catch(() => undefined)
      const op = defaultLedger.get(opId)
      if (op !== undefined) defaultLedger.transition(op.opId, 'cancelled')
      releaseStream(ws, streamId)
    })
    void (async () => {
      fd = await openAllowedFile(path, rootsFromFrame(frame), scopeFromFrame(frame))
      if (aborted) return
      const op = await defaultLedger.getOrCreate(opId, 'read-file')
      if (aborted) {
        defaultLedger.transition(op.opId, 'cancelled')
        return
      }
      defaultLedger.transition(op.opId, 'started')
      const limit = Math.min(maxBytes, MAX_FILE_READ_BYTES)
      const buffer = Buffer.alloc(limit + 1)
      const { bytesRead } = await fd.read(buffer, 0, buffer.byteLength, offset)
      if (aborted) return
      const data = buffer.subarray(0, Math.min(bytesRead, limit))
      sendBinary(ws, WS_OPEN, CHANNEL_FILE_DATA, streamId, data)
      send({ type: 'file-read-result', streamId, size: data.byteLength, truncated: bytesRead > limit })
      defaultLedger.transition(op.opId, 'completed')
    })().catch(async error => {
      if (aborted) return
      const message = error instanceof Error ? error.message : String(error)
      const op = await defaultLedger.getOrCreate(opId, 'read-file')
      send({ type: 'file-read-result', streamId, size: 0, truncated: true, error: message })
      defaultLedger.transition(op.opId, 'failed', { error: message })
    }).finally(async () => {
      await fd?.close().catch(() => undefined)
      releaseStream(ws, streamId)
    })
    return
  }

  if (type === 'file-write-request') {
    const opId = String(frame.operationId ?? '')
    const path = String(frame.path ?? '')
    const size = Number(frame.size ?? 0)
    const mode = frame.mode === undefined ? 0o644 : Number(frame.mode)
    const streamId = Number(frame.streamId ?? 0)
    if (opId === '' || path === '' || !Number.isSafeInteger(streamId) || streamId < 1 || !Number.isSafeInteger(size) || size < 0) return
    if (size > MAX_FILE_WRITE_BYTES) {
      send({ type: 'file-write-result', streamId, committed: false, error: `file exceeds the ${String(MAX_FILE_WRITE_BYTES)}-byte write limit` })
      return
    }

    claimStream(ws, streamId, opId)
    let aborted = false
    let committing = false
    let timer: NodeJS.Timeout | undefined
    let onMessage: ((message: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void) | undefined
    let temp: string | undefined
    let writable: WritablePathHandle | undefined
    const controller = new AbortController()
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      if (onMessage !== undefined) ws.off('message', onMessage)
      if (writable !== undefined) {
        void writable.directory.close().catch(() => undefined)
        writable = undefined
      }
      releaseStream(ws, streamId)
    }
    registerAbort(ws, streamId, () => {
      if (aborted || committing) return
      aborted = true
      controller.abort()
      cleanup()
      if (temp !== undefined) void rm(temp, { force: true }).catch(() => undefined)
      const op = defaultLedger.get(opId)
      if (op !== undefined) defaultLedger.transition(op.opId, 'cancelled')
    })
    void (async () => {
      writable = await openAllowedWritablePath(path, rootsFromFrame(frame), scopeFromFrame(frame))
      if (aborted) return
      const op = await defaultLedger.getOrCreate(opId, 'write-file')
      if (aborted) {
        defaultLedger.transition(op.opId, 'cancelled')
        return
      }
      defaultLedger.transition(op.opId, 'started')
      send({ type: 'file-write-accepted', streamId, operationId: opId })

      const chunks: Buffer[] = []
      let total = 0
      timer = setTimeout(() => {
        if (aborted || total >= size) return
        const message = 'file write data timed out'
        defaultLedger.transition(op.opId, 'timeout', { error: message })
        send({ type: 'file-write-result', streamId, committed: false, error: message })
        cleanup()
      }, 30_000)
      onMessage = (message: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
        if (!isBinary || aborted) return
        const source = message instanceof ArrayBuffer ? Buffer.from(message)
          : Buffer.isBuffer(message) ? message : Buffer.concat(message as Buffer[])
        // Parse every framed chunk inside this WebSocket message.
        let offset = 0
        while (offset + 7 <= source.byteLength) {
          const length = source.readUInt16BE(offset + 5)
          if (source.byteLength < offset + 7 + length) break
          const channel = source[offset] ?? 1
          const frameStream = source.readUInt32BE(offset + 1)
          const payload = source.subarray(offset + 7, offset + 7 + length)
          offset += 7 + length
          if (channel !== CHANNEL_FILE_DATA || frameStream !== streamId) continue
          if (total + payload.byteLength > size) {
            const message = 'file write received more data than declared'
            defaultLedger.transition(op.opId, 'failed', { error: message })
            send({ type: 'file-write-result', streamId, committed: false, error: message })
            cleanup()
            return
          }
          chunks.push(payload)
          total += payload.byteLength
          if (total === size) {
            if (timer !== undefined) clearTimeout(timer)
            ws.off('message', onMessage!)
            const content = Buffer.concat(chunks)
            const hash = createHash('sha256').update(content).digest('hex')
            temp = join(dirname(writable!.path), `.${randomUUID()}.tmp`)
            void (async () => {
              try {
                await writeFile(temp!, content, { mode, signal: controller.signal })
                if (aborted) return
                // Rename is the atomic commit point. Once it begins, cancellation
                // loses the race and the operation completes normally.
                committing = true
                await rename(temp!, writable!.path)
                temp = undefined
                if (aborted) return
                send({ type: 'file-write-result', streamId, committed: true, sha256: hash })
                defaultLedger.transition(op.opId, 'completed')
              } catch (error) {
                if (aborted) return
                const message = error instanceof Error ? error.message : String(error)
                send({ type: 'file-write-result', streamId, committed: false, error: message })
                defaultLedger.transition(op.opId, 'failed', { error: message })
              } finally {
                if (temp !== undefined) await rm(temp, { force: true }).catch(() => undefined)
                cleanup()
              }
            })()
            return
          }
        }
      }
      ws.on('message', onMessage)
    })().catch(async error => {
      if (aborted) return
      const message = error instanceof Error ? error.message : String(error)
      const op = await defaultLedger.getOrCreate(opId, 'write-file')
      send({ type: 'file-write-result', streamId, committed: false, error: message })
      defaultLedger.transition(op.opId, 'failed', { error: message })
      cleanup()
    })
    return
  }

}