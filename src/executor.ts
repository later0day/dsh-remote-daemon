/**
 * Remote process execution with process-group containment, stdout/stderr spool,
 * and graceful cancellation escalation.
 * @module dsh-remote-daemon/executor
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { defaultLedger, type OpRecord } from './ledger.js'

const MAX_OUTPUT = 16 * 1024 * 1024 // 16 MiB per stream per operation

export interface ExecHandle {
  readonly pid: number
  stdoutBytes: number
  stderrBytes: number
  cancelled: boolean
  timedOut: boolean
  done: boolean
  exitCode: number | null
  signal?: string
  truncated: boolean
  stdoutTruncated: boolean
  stderrTruncated: boolean
  error?: string
  drain(): Promise<void>
  forceKill(): void
}

const active = new Map<string, { process: ChildProcess; handle: ExecHandle; deadline?: NodeJS.Timeout }>()

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined) return
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal)
    else child.kill(signal)
  } catch {
    try { child.kill(signal) } catch { /* process already exited */ }
  }
}

async function run(
  op: OpRecord,
  command: string,
  env?: Record<string, string>,
  deadlineMs?: number,
  maxOutputBytes: number = MAX_OUTPUT,
): Promise<ExecHandle> {
  if (active.has(op.opId)) throw new Error(`operation ${op.opId} is already running`)

  return new Promise(resolve => {
    const child = spawn(command, {
      shell: true,
      cwd: op.cwd ?? process.cwd(),
      env: { ...process.env, ...(env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    let finishDrain!: () => void
    const drainPromise = new Promise<void>(resolveDrain => { finishDrain = resolveDrain })
    const handle: ExecHandle = {
      pid: child.pid ?? 0, stdoutBytes: 0, stderrBytes: 0, cancelled: false, timedOut: false, done: false, exitCode: null,
      truncated: false, stdoutTruncated: false, stderrTruncated: false,
      drain() { return drainPromise },
      forceKill() { signalProcessGroup(child, 'SIGKILL') },
    }
    const entry: { process: ChildProcess; handle: ExecHandle; deadline?: NodeJS.Timeout } = { process: child, handle }
    defaultLedger.transition(op.opId, 'running', { pid: handle.pid })
    active.set(op.opId, entry)
    if (deadlineMs !== undefined && deadlineMs > 0) {
      entry.deadline = setTimeout(() => {
        handle.timedOut = true
        cancel(op.opId)
        defaultLedger.transition(op.opId, 'timeout', { error: 'deadline exceeded' })
      }, deadlineMs)
      entry.deadline.unref()
    }

    const outputLimit = Number.isSafeInteger(maxOutputBytes)
      ? Math.max(0, Math.min(maxOutputBytes, MAX_OUTPUT))
      : MAX_OUTPUT
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0, stderrBytes = 0
    const appendTail = (target: Buffer[], chunk: Buffer, channel: 'stdout' | 'stderr') => {
      if (handle.done || chunk.byteLength === 0) return
      target.push(chunk)
      if (channel === 'stdout') stdoutBytes += chunk.byteLength
      else stderrBytes += chunk.byteLength
      let bytes = channel === 'stdout' ? stdoutBytes : stderrBytes
      let truncated = false
      while (bytes > outputLimit && target.length > 0) {
        truncated = true
        handle.truncated = true
        if (channel === 'stdout') handle.stdoutTruncated = true
        else handle.stderrTruncated = true
        const first = target[0]!
        const excess = bytes - outputLimit
        if (first.byteLength <= excess) {
          target.shift()
          bytes -= first.byteLength
        } else {
          target[0] = first.subarray(excess)
          bytes -= excess
        }
      }
      if (truncated) {
        while (target.length > 0) {
          const first = target[0]!
          let offset = 0
          while (offset < first.byteLength && (first[offset]! & 0xc0) === 0x80) offset += 1
          if (offset === 0) break
          bytes -= offset
          if (offset < first.byteLength) {
            target[0] = first.subarray(offset)
            break
          }
          target.shift()
        }
      }
      if (channel === 'stdout') stdoutBytes = bytes
      else stderrBytes = bytes
    }
    child.stdout!.on('data', (chunk: Buffer) => appendTail(stdout, chunk, 'stdout'))
    child.stderr!.on('data', (chunk: Buffer) => appendTail(stderr, chunk, 'stderr'))

    const settled = (code: number | null, signal: string | null) => {
      if (handle.done) return
      for (const data of stdout) defaultLedger.appendEvent(op.opId, 'stdout', data)
      for (const data of stderr) defaultLedger.appendEvent(op.opId, 'stderr', data)
      handle.stdoutBytes = stdoutBytes
      handle.stderrBytes = stderrBytes
      handle.done = true; handle.exitCode = signal === null ? code : null
      if (signal !== null) handle.signal = signal
      const e = active.get(op.opId); if (e?.deadline !== undefined) clearTimeout(e.deadline)
      active.delete(op.opId)
      if (!handle.timedOut) {
        defaultLedger.transition(op.opId, handle.cancelled ? 'cancelled' : handle.error === undefined && code === 0 ? 'completed' : 'failed')
      }
      finishDrain()
    }
    child.on('close', settled)
    child.on('error', (err: Error) => { handle.error = err.message })
    resolve(handle)
  })
}

function cancel(opId: string): boolean {
  const entry = active.get(opId)
  if (entry === undefined) return false
  entry.handle.cancelled = true
  signalProcessGroup(entry.process, 'SIGINT')
  const terminate = setTimeout(() => { if (!entry.handle.done) signalProcessGroup(entry.process, 'SIGTERM') }, 5_000)
  const kill = setTimeout(() => { if (!entry.handle.done) signalProcessGroup(entry.process, 'SIGKILL') }, 10_000)
  terminate.unref()
  kill.unref()
  return true
}

export function activeOpIds(): readonly string[] { return [...active.keys()] }

export { run as exec, cancel as cancelExec }