/**
 * WebSocket 抓取的纯逻辑：帧的整理与显示。不依赖 Electron，tests/unit/ws.test.ts 直接测。
 */

export interface WsFrame {
  /** out = 页面发出，in = 服务端发来 */
  dir: 'in' | 'out'
  time: number
  /** 1 = 文本，2 = 二进制，8 = 关闭，9/10 = ping/pong */
  opcode: number
  /** 文本帧的内容（截 20000 字）；二进制帧是 base64 */
  data: string
  /** 原始长度（字节 / 字符） */
  len: number
}

export interface WsInfo {
  frames: WsFrame[]
  closed?: boolean
  sent: number
  received: number
}

export function emptyWs(): WsInfo {
  return { frames: [], sent: 0, received: 0 }
}

/** CDP 的 webSocketFrameSent / Received → 帧；超过 500 帧丢最早的 */
export function pushFrame(ws: WsInfo, dir: 'in' | 'out', opcode: number, payload: string, time = Date.now()): void {
  const binary = opcode === 2
  const len = binary ? Math.floor((payload.length * 3) / 4) - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0) : payload.length
  ws.frames.push({ dir, time, opcode, data: binary ? payload.slice(0, 27000) : payload.slice(0, 20000), len })
  if (dir === 'out') ws.sent++
  else ws.received++
  if (ws.frames.length > 500) ws.frames.splice(0, ws.frames.length - 500)
}

export function hexPreview(base64: string, bytes = 64): string {
  try {
    const buf = Buffer.from(base64, 'base64').subarray(0, bytes)
    return [...buf].map((b) => b.toString(16).padStart(2, '0')).join(' ')
  } catch {
    return ''
  }
}

const OPCODE: Record<number, string> = { 0: '续帧', 1: '文本', 2: '二进制', 8: '关闭', 9: 'ping', 10: 'pong' }

export function formatFrame(f: WsFrame, maxText = 500): string {
  const t = new Date(f.time).toLocaleTimeString('zh-CN', { hour12: false })
  const arrow = f.dir === 'out' ? '↑ 发' : '↓ 收'
  if (f.opcode === 2) return `${t} ${arrow} 二进制 ${f.len} 字节  hex[0..64]: ${hexPreview(f.data)}`
  if (f.opcode !== 1) return `${t} ${arrow} ${OPCODE[f.opcode] ?? `opcode ${f.opcode}`}${f.data ? ` ${f.data.slice(0, 80)}` : ''}`
  const text = f.data.length > maxText ? `${f.data.slice(0, maxText)}…（共 ${f.len} 字）` : f.data
  return `${t} ${arrow} 文本 ${f.len} 字: ${text}`
}

export function summarizeWs(ws: WsInfo): string {
  return `WebSocket，${ws.frames.length} 帧（↑${ws.sent} ↓${ws.received}）${ws.closed ? '，已关闭' : '，连接中'}`
}

/** 按方向筛、取最近 limit 帧（旧→新） */
export function selectFrames(ws: WsInfo, direction: 'both' | 'in' | 'out' = 'both', limit = 50): WsFrame[] {
  const list = direction === 'both' ? ws.frames : ws.frames.filter((f) => f.dir === direction)
  return list.slice(-Math.max(1, limit))
}
