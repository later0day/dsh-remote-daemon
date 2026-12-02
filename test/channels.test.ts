import { describe, expect, it } from 'vitest'
import { packBinary, sendBinary, unpackAll, unpackOne } from '../src/channels.js'

const OPEN_WS = { readyState: 1, sent: [] as Buffer[], send(b: Buffer) { this.sent.push(b) } }

describe('binary framing', () => {
  it('round-trips single and batched frames', () => {
    const frames = packBinary(0x01, 3, Buffer.from('hello\n'))
    expect(frames).toHaveLength(1)
    const frame = frames[0]!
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
      ...packBinary(1, 10, Buffer.from('stdout')),
      ...packBinary(2, 10, Buffer.from('stderr')),
      ...packBinary(3, 20, Buffer.from('filedata')),
    ])
    const all = unpackAll(batch)
    expect(all).toHaveLength(3)
    expect(all[0]!.channel).toBe(1); expect(all[0]!.streamId).toBe(10); expect(all[0]!.data.toString()).toBe('stdout')
    expect(all[1]!.channel).toBe(2); expect(all[1]!.data.toString()).toBe('stderr')
    expect(all[2]!.channel).toBe(3); expect(all[2]!.streamId).toBe(20); expect(all[2]!.data.toString()).toBe('filedata')
  })

  it('chunks payloads above the 65535-byte frame limit', () => {
    const big = Buffer.alloc(200_000, 0x61)
    const frames = packBinary(1, 7, big)
    expect(frames.length).toBe(4)
    expect(frames.map(f => f.readUInt16BE(5))).toEqual([65_535, 65_535, 65_535, 3_395])
    expect(Buffer.concat(frames.map(f => f.subarray(7))).equals(big)).toBe(true)
    const OPEN_WS_2 = { readyState: 1, sent: [] as Buffer[], send(b: Buffer) { this.sent.push(b) } }
    sendBinary(OPEN_WS_2, 1, 1, 7, big)
    expect(OPEN_WS_2.sent).toHaveLength(4)
    sendBinary({ ...OPEN_WS, readyState: 3 }, 1, 1, 7, big)
    expect(OPEN_WS.sent).toHaveLength(0)
  })

  it('refuses a truncated frame and handles zero-length data', () => {
    expect(unpackOne(packBinary(1, 1, Buffer.alloc(0))[0]!, 0)).toBeDefined()
    expect(unpackOne(Buffer.alloc(7), 0)).toBeDefined()
    expect(unpackOne(Buffer.alloc(6), 0)).toBeUndefined()
  })
})