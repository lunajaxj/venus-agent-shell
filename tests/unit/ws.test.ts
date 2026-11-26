import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyWs, formatFrame, hexPreview, pushFrame, selectFrames, summarizeWs } from '../../src/main/wsCore.ts'

test('pushFrame / summarizeWs：计数、方向、上限 500', () => {
  const ws = emptyWs()
  pushFrame(ws, 'out', 1, '{"op":"sub"}', 1)
  pushFrame(ws, 'in', 1, '{"op":"ack"}', 2)
  pushFrame(ws, 'in', 2, Buffer.from([1, 2, 3, 255]).toString('base64'), 3)
  assert.equal(ws.sent, 1)
  assert.equal(ws.received, 2)
  assert.equal(ws.frames[2].len, 4)
  assert.equal(summarizeWs(ws), 'WebSocket，3 帧（↑1 ↓2），连接中')
  for (let i = 0; i < 600; i++) pushFrame(ws, 'in', 1, 'x', 10 + i)
  assert.equal(ws.frames.length, 500)
  ws.closed = true
  assert.ok(summarizeWs(ws).endsWith('已关闭'))
})

test('formatFrame：文本截断、二进制给长度 + 前 64 字节 hex、控制帧', () => {
  assert.equal(hexPreview(Buffer.from([1, 2, 3, 255]).toString('base64')), '01 02 03 ff')
  const bin = formatFrame({ dir: 'in', time: 0, opcode: 2, data: Buffer.alloc(100, 7).toString('base64'), len: 100 })
  assert.ok(bin.includes('二进制 100 字节'))
  assert.equal(bin.split('hex[0..64]: ')[1].split(' ').length, 64)
  const long = formatFrame({ dir: 'out', time: 0, opcode: 1, data: 'a'.repeat(600), len: 600 }, 500)
  assert.ok(long.includes('…（共 600 字）'))
  assert.ok(long.startsWith(new Date(0).toLocaleTimeString('zh-CN', { hour12: false }) + ' ↑ 发 文本 600 字: '))
  assert.ok(formatFrame({ dir: 'in', time: 0, opcode: 9, data: '', len: 0 }).includes('ping'))
})

test('selectFrames：方向筛选与条数', () => {
  const ws = emptyWs()
  for (let i = 0; i < 10; i++) pushFrame(ws, i % 2 ? 'in' : 'out', 1, String(i), i)
  assert.equal(selectFrames(ws, 'in').length, 5)
  assert.deepEqual(selectFrames(ws, 'out', 2).map((f) => f.data), ['6', '8'])
  assert.equal(selectFrames(ws, 'both', 3).length, 3)
})
