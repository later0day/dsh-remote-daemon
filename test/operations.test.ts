import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type WebSocket from 'ws'
import { CHANNEL_FILE_DATA, packBinary } from '../src/channels.js'
import { cancelExec, exec } from '../src/executor.js'
import { handlePhase2 } from '../src/handler.js'
import { defaultLedger } from '../src/ledger.js'

class FakeSocket extends EventEmitter {
  readonly readyState = 1
  readonly sent: unknown[] = []
  send(value: unknown): void { this.sent.push(value) }
}

function textFrames(ws: FakeSocket): Record<string, unknown>[] {
  return ws.sent
    .filter(value => typeof value === 'string')
    .map(value => JSON.parse(value as string) as Record<string, unknown>)
}

describe('phase-2 operation limits and cancellation', () => {
  it('limits exec output at the producer', async () => {
    const opId = randomUUID()
    const op = await defaultLedger.getOrCreate(opId, 'exec')
    const handle = await exec(op, "printf '123456789'", undefined, undefined, 5)
    await vi.waitFor(() => expect(handle.done).toBe(true))

    const output = Buffer.concat(defaultLedger.getEvents(opId).map(event => event.data))
    expect(output.toString()).toBe('56789')
    expect(handle.truncated).toBe(true)
    expect(handle.stdoutTruncated).toBe(true)
    expect(handle.stderrTruncated).toBe(false)
  })

  it('cancels a file read before it sends file data', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-daemon-read-abort-'))
    const ws = new FakeSocket()
    const streamId = 31
    const operationId = randomUUID()

    handlePhase2({
      type: 'file-read-request', streamId, operationId,
      path: join(root, 'missing'), offset: 0, maxBytes: 1024,
      roots: [root], scope: root,
    }, ws as unknown as WebSocket, {})
    handlePhase2({ type: 'stream-abort', streamId, operationId }, ws as unknown as WebSocket, {})

    await new Promise(resolve => setTimeout(resolve, 20))
    expect(ws.sent).toEqual([])
  })

  it('cancels an accepted file write before it can commit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-daemon-write-abort-'))
    const target = join(root, 'target.txt')
    const ws = new FakeSocket()
    const streamId = 32
    const operationId = randomUUID()

    handlePhase2({
      type: 'file-write-request', streamId, operationId,
      path: target, size: 7, roots: [root], scope: root,
    }, ws as unknown as WebSocket, {})
    await vi.waitFor(() => {
      expect(textFrames(ws)).toContainEqual(expect.objectContaining({
        type: 'file-write-accepted', streamId, operationId,
      }))
    })

    handlePhase2({ type: 'stream-abort', streamId, operationId }, ws as unknown as WebSocket, {})
    for (const frame of packBinary(CHANNEL_FILE_DATA, streamId, Buffer.from('blocked'))) {
      ws.emit('message', frame, true)
    }
    await new Promise(resolve => setTimeout(resolve, 20))

    await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(defaultLedger.get(operationId)?.state).toBe('cancelled')
    expect(textFrames(ws).some(frame => frame.type === 'file-write-result')).toBe(false)
  })

  it('does not mark an exact-length file read as truncated and preserves large offsets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-daemon-read-limit-'))
    const target = join(root, 'target.txt')
    await writeFile(target, 'exact')
    const ws = new FakeSocket()

    handlePhase2({
      type: 'file-read-request', streamId: 41, operationId: randomUUID(),
      path: target, offset: 0, maxBytes: 5, roots: [root], scope: root,
    }, ws as unknown as WebSocket, {})
    await vi.waitFor(() => expect(textFrames(ws)).toContainEqual(expect.objectContaining({
      type: 'file-read-result', streamId: 41, size: 5, truncated: false,
    })))

    handlePhase2({
      type: 'file-read-request', streamId: 42, operationId: randomUUID(),
      path: target, offset: 2 ** 31 + 7, maxBytes: 5, roots: [root], scope: root,
    }, ws as unknown as WebSocket, {})
    await vi.waitFor(() => expect(textFrames(ws)).toContainEqual(expect.objectContaining({
      type: 'file-read-result', streamId: 42, size: 0, truncated: false,
    })))
  })

  it('rejects write payloads larger than either the declaration or daemon limit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-daemon-write-limit-'))
    const target = join(root, 'target.txt')
    const ws = new FakeSocket()
    const operationId = randomUUID()
    handlePhase2({
      type: 'file-write-request', streamId: 43, operationId,
      path: target, size: 3, roots: [root], scope: root,
    }, ws as unknown as WebSocket, {})
    await vi.waitFor(() => expect(textFrames(ws)).toContainEqual(expect.objectContaining({ type: 'file-write-accepted', streamId: 43 })))
    for (const frame of packBinary(CHANNEL_FILE_DATA, 43, Buffer.from('four'))) ws.emit('message', frame, true)
    await vi.waitFor(() => expect(textFrames(ws)).toContainEqual(expect.objectContaining({
      type: 'file-write-result', streamId: 43, committed: false, error: expect.stringMatching(/more data/u),
    })))
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })

    handlePhase2({
      type: 'file-write-request', streamId: 44, operationId: randomUUID(),
      path: target, size: 32 * 1024 * 1024 + 1, roots: [root], scope: root,
    }, ws as unknown as WebSocket, {})
    expect(textFrames(ws)).toContainEqual(expect.objectContaining({
      type: 'file-write-result', streamId: 44, committed: false, error: expect.stringMatching(/write limit/u),
    }))
  })

  it('marks deadline cancellation and terminates the detached process group', async () => {
    const opId = randomUUID()
    const op = await defaultLedger.getOrCreate(opId, 'exec')
    const handle = await exec(op, 'sleep 60 & wait', undefined, 20)
    await handle.drain()

    expect(handle.timedOut).toBe(true)
    expect(handle.done).toBe(true)
    expect(cancelExec(opId)).toBe(false)
  }, 12_000)
})
