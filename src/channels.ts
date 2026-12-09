/**
 * Phase-2 binary multi-channel framing over the existing WSS control connection.
 * JSON control frames (text messages) carry request/acceptance/result metadata.
 * Binary frames carry stdout, stderr, and file data with a 7-byte header.
 *
 * Binary frame layout:
 *   byte 0: channel kind (1=stdout, 2=stderr, 3=file-data)
 *   bytes 1-4: stream_id (uint32 big-endian)
 *   bytes 5-6: payload_length (uint16 big-endian, 1-65535)
 *   bytes 7+: payload
 * @module dsh-remote-daemon/channels
 */
import { randomUUID } from 'node:crypto'

export const CHANNEL_STDOUT = 0x01
export const CHANNEL_STDERR = 0x02
export const CHANNEL_FILE_DATA = 0x03
/** Phase-3: PTY output relayed hub←daemon; PTY input travels as hub→daemon binary on the same channel id. */
export const CHANNEL_PTY_OUTPUT = 0x04
export const CHANNEL_PTY_INPUT = 0x05

export interface BinaryFrame {
  readonly channel: number
  readonly streamId: number
  readonly data: Buffer
}

export function packBinary(channel: number, streamId: number, data: Buffer): Buffer[] {
  const frames: Buffer[] = []
  // Zero-length payloads still produce one empty frame so the receiver can
  // observe stream activity; chunking keeps each frame ≤65535 bytes.
  let offset = 0
  do {
    const piece = data.subarray(offset, offset + 0xffff)
    const header = Buffer.allocUnsafe(7)
    header[0] = channel
    header.writeUInt32BE(streamId, 1)
    header.writeUInt16BE(piece.byteLength, 5)
    frames.push(Buffer.concat([header, piece]))
    offset += 0xffff
  } while (offset < data.byteLength)
  return frames
}

/** Send every frame of a chunked payload on one open WebSocket. */
export function sendBinary(ws: { readyState: number; send(buffer: Buffer): void }, open: number, channel: number, streamId: number, data: Buffer): void {
  if (ws.readyState !== open) return
  for (const frame of packBinary(channel, streamId, data)) ws.send(frame)
}

/** Read exactly one binary frame; advances `offset`. Returns undefined on underflow. */
export function unpackOne(src: Buffer, offset: number): { frame: BinaryFrame; nextOffset: number } | undefined {
  if (src.byteLength < offset + 7) return undefined
  const layer = src.subarray(offset)
  const length = layer.readUInt16BE(5)
  if (src.byteLength < offset + 7 + length) return undefined
  const channel = layer[0] ?? 1
  const streamId = layer.readUInt32BE(1)
  const data = layer.subarray(7, 7 + length)
  return { frame: { channel, streamId, data }, nextOffset: offset + 7 + length }
}

export function unpackAll(payload: Buffer | ArrayBuffer | readonly Buffer[]): BinaryFrame[] {
  const src = payload instanceof ArrayBuffer ? Buffer.from(payload)
    : Buffer.isBuffer(payload) ? payload : Buffer.concat(payload as Buffer[])
  const frames: BinaryFrame[] = []
  let offset = 0
  for (;;) {
    const next = unpackOne(src, offset)
    if (next === undefined) break
    frames.push(next.frame)
    offset = next.nextOffset
  }
  return frames
}

// ---- phase-2 control frames ----

export interface ExecRequestFrame {
  readonly type: 'exec-request'
  readonly streamId: number
  readonly operationId: string
  readonly command: string
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly deadlineMs?: number
  readonly maxOutputBytes?: number
  readonly roots?: readonly string[]
  readonly scope?: string
}

export interface ExecAcceptedFrame {
  readonly type: 'exec-accepted'
  readonly streamId: number
  readonly operationId: string
  readonly pid: number
}

export interface ExecExitFrame {
  readonly type: 'exec-exit'
  readonly streamId: number
  readonly exitCode: number | null
  readonly signal?: string
  readonly truncated: boolean
  readonly stdoutTruncated?: boolean
  readonly stderrTruncated?: boolean
  readonly timedOut?: boolean
  readonly error?: string
}

export interface FileReadRequestFrame {
  readonly type: 'file-read-request'
  readonly streamId: number
  readonly operationId: string
  readonly path: string
  readonly offset: number
  readonly maxBytes: number
  readonly roots?: readonly string[]
  readonly scope?: string
}

export interface FileReadChunkFrame {
  readonly type: 'file-read-chunk'
  readonly streamId: number
  readonly size: number
}

export interface FileReadResultFrame {
  readonly type: 'file-read-result'
  readonly streamId: number
  readonly size: number
  readonly truncated: boolean
  readonly error?: string
}

export interface FileWriteRequestFrame {
  readonly type: 'file-write-request'
  readonly streamId: number
  readonly operationId: string
  readonly path: string
  readonly size: number
  readonly mode?: number
  readonly roots?: readonly string[]
  readonly scope?: string
}

export interface FileWriteAcceptedFrame {
  readonly type: 'file-write-accepted'
  readonly streamId: number
  readonly operationId: string
}

export interface FileWriteResultFrame {
  readonly type: 'file-write-result'
  readonly streamId: number
  readonly committed: boolean
  readonly sha256?: string
  readonly error?: string
}

export interface StreamAbortFrame {
  readonly type: 'stream-abort'
  readonly streamId: number
}

export type Phase2ClientFrame =
  | ExecAcceptedFrame | ExecExitFrame
  | FileReadChunkFrame | FileReadResultFrame
  | FileWriteAcceptedFrame | FileWriteResultFrame
  | StreamAbortFrame

export type Phase2ServerFrame =
  | ExecRequestFrame
  | FileReadRequestFrame | FileWriteRequestFrame
  | StreamAbortFrame