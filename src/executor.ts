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
  done: boolean
  exitCode: number | null
  signal?: string
  truncated: boolean
  error?: string
  drain(): Promise<void>
  forceKill(): void
}

const active = new Map<string, { process: ChildProcess; handle: ExecHandle; deadline?: NodeJS.Timeout }>()

let drainPromise = Promise.resolve()

async function run(
  op: OpRecord,
  command: string,
  env?: Record<string, string>,
  deadlineMs?: number,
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
    const handle: ExecHandle = {
      pid: child.pid ?? 0, stdoutBytes: 0, stderrBytes: 0, cancelled: false, done: false, exitCode: null, truncated: false,
      drain() { return drainPromise },
      forceKill() { child.kill('SIGKILL') },
    }
    const entry: { process: ChildProcess; handle: ExecHandle; deadline?: NodeJS.Timeout } = { process: child, handle }
    defaultLedger.transition(op.opId, 'running', { pid: handle.pid })
    active.set(op.opId, entry)
    if (deadlineMs !== undefined && deadlineMs > 0) {
      entry.deadline = setTimeout(() => { cancel(op.opId); defaultLedger.transition(op.opId, 'timeout', { error: 'deadline exceeded' }) }, deadlineMs)
    }

    let stdoutTotal = 0, stderrTotal = 0
    child.stdout!.on('data', (chunk: Buffer) => {
      if (handle.done || stdoutTotal >= MAX_OUTPUT) return
      const remaining = MAX_OUTPUT - stdoutTotal
      const data = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
      stdoutTotal += data.byteLength
      if (stdoutTotal >= MAX_OUTPUT) handle.truncated = true
      handle.stdoutBytes += data.byteLength
      defaultLedger.appendEvent(op.opId, 'stdout', data)
    })
    child.stderr!.on('data', (chunk: Buffer) => {
      if (handle.done || stderrTotal >= MAX_OUTPUT) return
      const remaining = MAX_OUTPUT - stderrTotal
      const data = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
      stderrTotal += data.byteLength
      if (stderrTotal >= MAX_OUTPUT) handle.truncated = true
      handle.stderrBytes += data.byteLength
      defaultLedger.appendEvent(op.opId, 'stderr', data)
    })

    const settled = (code: number | null, signal: string | null) => {
      if (handle.done) return
      handle.done = true; handle.exitCode = signal === null ? code : null
      if (signal !== null) handle.signal = signal
      const e = active.get(op.opId); if (e?.deadline !== undefined) clearTimeout(e.deadline)
      active.delete(op.opId)
      defaultLedger.transition(op.opId, handle.cancelled ? 'cancelled' : code === 0 ? 'completed' : 'failed')
    }
    child.on('exit', settled)
    child.on('error', (err: Error) => { handle.error = err.message; settled(null, null) })
    resolve(handle)
  })
}

function cancel(opId: string): boolean {
  const entry = active.get(opId)
  if (entry === undefined) return false
  entry.handle.cancelled = true
  try { entry.process.kill('SIGINT') } catch { /* already gone */ }
  setTimeout(() => { if (!entry.handle.done) entry.process.kill('SIGTERM') }, 5_000)
  setTimeout(() => { if (!entry.handle.done) entry.process.kill('SIGKILL') }, 10_000)
  return true
}

export function activeOpIds(): readonly string[] { return [...active.keys()] }

export { run as exec, cancel as cancelExec }