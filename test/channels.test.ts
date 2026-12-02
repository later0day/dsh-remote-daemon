import { describe, expect, it } from 'vitest'
import { packBinary, unpackAll, unpackOne } from '../src/channels.js'

function first<T>(list: readonly T[]): T { if (list.length < 1) throw new Error('empty test'); return list[0]! }

describe('binary framing', () => {
  it('round-trips individual frames and concat batches', () => {
    const frame = packBinary(0x01, 3, Buffer.from('hello\n'))
    expect(frame[0]).toBe(0x01)
    expect(frame.readUInt32BE(1)).toBe(3)
    expect(frame.readUInt16BE(5)).toBe(6)
    expect(frame.toString('utf8', 7)).toBe('hello\n')

    const parsed = unpackOne(frame, 0)
    expect(parsed).toBeDefined()
    expect(parsed!.frame.channel).toBe(0x01)
    expect(parsed!.frame.streamId).toBe(3)
    expect(parsed!.frame.data.toString()).toBe('hello\n')

    const batch = Buffer.concat([
      packBinary(1, 10, Buffer.from('stdout')),
      packBinary(2, 10, Buffer.from('stderr')),
      packBinary(3, 20, Buffer.from('filedata')),
    ])
    const all = unpackAll(batch)
    expect(all).toHaveLength(3)
    expect(first(all).channel).toBe(1); expect(first(all).streamId).toBe(10); expect(first(all).data.toString()).toBe('stdout')
    expect(all[1]!.channel).toBe(2); expect(all[1]!.data.toString()).toBe('stderr')
    expect(all[2]!.channel).toBe(3); expect(all[2]!.streamId).toBe(20); expect(all[2]!.data.toString()).toBe('filedata')
  })

  it('refuses a truncated frame and handles zero-length data', () => {
    expect(unpackOne(packBinary(1, 1, Buffer.alloc(0)), 0)).toBeDefined()
    expect(unpackOne(Buffer.alloc(7), 0)).toBeDefined()
    expect(unpackOne(Buffer.alloc(6), 0)).toBeUndefined()
  })
})