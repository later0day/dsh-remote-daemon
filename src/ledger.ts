/**
 * Durable operation ledger on the daemon side: one-row-per-operation idempotency,
 * process tracking, and stdout/stderr event journals for resume.
 * @module dsh-remote-daemon/ledger
 */
import { stat, writeFile } from 'node:fs/promises'

export type OpState = 'offered' | 'accepted' | 'started' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout' | 'aborted'

export interface OpRecord {
  opId: string
  kind: string
  state: OpState
  cwd?: string
  pid?: number
  exitCode?: number | null
  signal?: string
  truncated?: boolean
  error?: string
  createdAt: string
  updatedAt: string
}

export interface OpEvent {
  seq: number
  opId: string
  time: string
  channel: 'stdout' | 'stderr'
  data: Buffer
}

class InMemoryLedger {
  private ops = new Map<string, OpRecord>()
  private seq = 0
  private events: OpEvent[] = []
  private path_?: string

  constructor(private readonly maxEvents: number = 100_000) {}

  setPath(path: string): void { this.path_ = path }

  async getOrCreate(opId: string, kind: string, cwd?: string): Promise<OpRecord> {
    let op = this.ops.get(opId)
    if (op === undefined) {
      op = {
        opId, kind, state: 'offered' as OpState, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }
      if (cwd !== undefined) (op as unknown as Record<string, unknown>).cwd = cwd
      this.ops.set(opId, op)
    }
    return op
  }

  transition(opId: string, state: OpState, extra?: Record<string, unknown>): OpRecord {
    const op = this.ops.get(opId)
    if (op === undefined) throw new Error(`unknown operation ${opId}`)
    if (extra !== undefined) Object.assign(op, extra)
    Object.assign(op, { state, updatedAt: new Date().toISOString() } as Partial<OpRecord>)
    return { ...op }
  }

  get(opId: string): OpRecord | undefined { return this.ops.get(opId) }

  appendEvent(opId: string, channel: 'stdout' | 'stderr', data: Buffer): void {
    this.seq += 1
    this.events.push({ seq: this.seq, opId, time: new Date().toISOString(), channel, data })
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents)
  }

  getEvents(opId: string, afterSeq?: number): OpEvent[] {
    return this.events.filter(e => e.opId === opId && e.seq > (afterSeq ?? 0))
  }

  listOps(state?: OpState): OpRecord[] {
    const all = [...this.ops.values()]
    return state === undefined ? all : all.filter(op => op.state === state)
  }

  async flush(): Promise<void> {
    if (this.path_ === undefined) return
    const snapshot = { ops: [...this.ops.values()], seq: this.seq }
    await writeFile(this.path_, JSON.stringify(snapshot, null, 2))
  }

  async restore(): Promise<void> {
    if (this.path_ === undefined) return
    try {
      const { size } = await stat(this.path_)
      if (size > 16_777_216) return // 16 MiB max
    } catch { return }
    try {
      const raw = JSON.parse(await (await import('node:fs/promises')).readFile(this.path_, 'utf8'))
      if (raw?.ops && Array.isArray(raw.ops)) {
        for (const op of raw.ops) this.ops.set(op.opId, op)
      }
      this.seq = raw?.seq ?? 0
    } catch { /* first run */ }
  }

  async drainTerminated(keepMs: number = 600_000): Promise<void> {
    const cutoff = new Date(Date.now() - keepMs).toISOString()
    const terminal = new Set(['completed', 'failed', 'cancelled', 'timeout', 'aborted', 'rejected'])
    for (const [id, op] of this.ops) {
      if (terminal.has(op.state) && op.updatedAt < cutoff) this.ops.delete(id)
    }
    const keep = this.events.filter(e => this.ops.has(e.opId) || e.time > cutoff)
    this.events = keep.slice(-this.maxEvents)
  }
}

export const defaultLedger = new InMemoryLedger()