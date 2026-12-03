/**
 * PTY sessions on the remote host: spawn a shell in a pseudo-terminal, relay
 * input as binary pty-input frames and output as pty-output frames, support
 * resize and close. One PTY per streamId; the hub multiplexes over the WSS.
 * @module dsh-remote-daemon/pty
 */
import type WebSocket from 'ws'
import { CHANNEL_PTY_OUTPUT, sendBinary } from './channels.js'

const WS_OPEN = 1

interface PtySession {
  readonly streamId: number
  readonly pty: IPty
  buffer: Buffer[]
  listeners: Array<(data: Buffer) => void>
  closed: boolean
}

const sessions = new Map<number, PtySession>()

/** True when the platform provides a pty implementation (node-pty absent → feature off). */
import type { IPty } from 'node-pty'

type RawPtySpawn = (file: string, args: readonly string[], options: { name: string; cols: number; rows: number; cwd?: string; env?: Record<string, string> }) => IPty

let rawSpawn: RawPtySpawn | undefined
try {
  // node-pty is an optional runtime dependency: when absent, pty-open answers
  // unsupported and the hub tool reports the capability gap instead of failing.
  const ptyModule = require('node-pty') as { spawn: RawPtySpawn }
  rawSpawn = ptyModule.spawn
} catch { /* optional dependency unavailable */ }

/** Shell words for the command; a bare executable spawns with no arguments. */
function shellWords(command: string): { file: string; args: string[] } {
  const parts = command.trim().split(/\s+/u)
  return { file: parts[0] ?? 'bash', args: parts.slice(1) }
}

export function ptySupported(): boolean {
  return rawSpawn !== undefined
}

/**
 * Open a PTY shell for one streamId.
 * @returns an error string when the PTY could not be opened (missing
 * node-pty, spawn failure), undefined on success.
 */
export function openPty(
  ws: WebSocket,
  streamId: number,
  options: { command?: string; cols?: number; rows?: number; cwd?: string; env?: Record<string, string> },
): string | undefined {
  if (rawSpawn === undefined) return 'pty is not supported on this daemon (node-pty missing)'
  if (sessions.has(streamId)) return `stream ${streamId} already has a pty`
  const command = options.command ?? 'bash'
  const cols = options.cols ?? 80
  const rows = options.rows ?? 24
  if (rawSpawn === undefined) return 'pty is not supported on this daemon (node-pty missing)'
  const { file, args } = shellWords(command)
  let pty: IPty
  try {
    pty = rawSpawn(file, args, { name: 'xterm-256color', cols, rows, ...(options.cwd === undefined ? {} : { cwd: options.cwd }), ...(options.env === undefined ? {} : { env: options.env }) })
  } catch (error) {
    return `spawn failed: ${error instanceof Error ? error.message : String(error)}`
  }
  const session: PtySession = {
    streamId, pty, buffer: [], listeners: [], closed: false,
  }
  sessions.set(streamId, session)
  pty.onData((data: string) => {
    const chunk = Buffer.from(data, 'utf8')
    if (session.closed) return
    // Fan out to live listeners (hub drains) and keep a bounded scrollback.
    for (const listener of session.listeners) listener(chunk)
    session.buffer.push(chunk)
    if (session.buffer.length > 200) session.buffer.splice(0, session.buffer.length - 200)
    sendBinary(ws, WS_OPEN, CHANNEL_PTY_OUTPUT, streamId, chunk)
  })
  pty.onExit(({ exitCode }: { exitCode: number }) => {
    session.closed = true
    sessions.delete(streamId)
    if (ws.readyState === WS_OPEN) ws.send(JSON.stringify({ type: 'pty-exit', streamId, exitCode }))
  })
  return undefined
}

/** Write input to one PTY. Returns false when no such session exists. */
export function ptyInput(streamId: number, data: Buffer): boolean {
  const session = sessions.get(streamId)
  if (session === undefined) return false
  session.pty.write(data.toString('utf8'))
  return true
}

/** Resize one PTY. Returns false when no such session exists. */
export function ptyResize(streamId: number, cols: number, rows: number): boolean {
  const session = sessions.get(streamId)
  if (session === undefined) return false
  session.pty.resize(cols, rows)
  return true
}

/** Close one PTY. Returns false when no such session existed. */
export function ptyClose(streamId: number): boolean {
  const session = sessions.get(streamId)
  if (session === undefined) return false
  session.closed = true
  sessions.delete(streamId)
  session.pty.kill()
  return true
}

/** List open PTY stream ids (for diagnostics). */
export function ptyStreams(): readonly number[] {
  return [...sessions.keys()]
}

/** Kill every PTY (daemon shutdown or socket close). */
export function ptyCloseAll(): void {
  for (const streamId of [...sessions.keys()]) ptyClose(streamId)
}