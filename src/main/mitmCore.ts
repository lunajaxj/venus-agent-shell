/**
 * mitmproxy 流量导入的纯逻辑：解析 mitmproxy 的流文件（tnetstring 序列化的 flow 状态）、HAR、mitmweb 的 /flows JSON，
 * 统一成和浏览器抓包同结构的记录。只用于用户自己的设备和账号的流量。不依赖 Electron，tests/unit/mitm.test.ts 直接测。
 */
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib'

// ---------- tnetstring ----------
// 格式：<长度>:<载荷><类型>，类型 , 字节串  # 整数  ^ 浮点  ! 布尔  ~ null  } 字典  ] 列表

export type TValue = Buffer | number | boolean | null | TValue[] | { [k: string]: TValue }

export function parseTnetstring(buf: Buffer, offset = 0): { value: TValue; next: number } {
  const colon = buf.indexOf(0x3a, offset) // ':'
  if (colon < 0) throw new Error(`tnetstring：第 ${offset} 字节起找不到长度分隔符`)
  const len = parseInt(buf.subarray(offset, colon).toString('ascii'), 10)
  if (!Number.isFinite(len) || len < 0) throw new Error(`tnetstring：长度不合法（第 ${offset} 字节）`)
  const start = colon + 1
  const end = start + len
  if (end >= buf.length) throw new Error(`tnetstring：数据不完整（第 ${offset} 字节起需要 ${len + 1} 字节）`)
  const payload = buf.subarray(start, end)
  const type = String.fromCharCode(buf[end])
  const next = end + 1
  switch (type) {
    case ',':
      return { value: payload, next }
    case '#':
      return { value: parseInt(payload.toString('ascii'), 10), next }
    case '^':
      return { value: parseFloat(payload.toString('ascii')), next }
    case '!':
      return { value: payload.toString('ascii') === 'true', next }
    case '~':
      return { value: null, next }
    case ']': {
      const list: TValue[] = []
      let p = 0
      while (p < payload.length) {
        const r = parseTnetstring(payload, p)
        list.push(r.value)
        p = r.next
      }
      return { value: list, next }
    }
    case '}': {
      const dict: { [k: string]: TValue } = {}
      let p = 0
      while (p < payload.length) {
        const k = parseTnetstring(payload, p)
        const v = parseTnetstring(payload, k.next)
        dict[Buffer.isBuffer(k.value) ? k.value.toString('utf-8') : String(k.value)] = v.value
        p = v.next
      }
      return { value: dict, next }
    }
    default:
      throw new Error(`tnetstring：未知类型 "${type}"（第 ${end} 字节）`)
  }
}

/** 编码（测试和写回用） */
export function encodeTnetstring(v: TValue): Buffer {
  const wrap = (payload: Buffer, type: string): Buffer => Buffer.concat([Buffer.from(`${payload.length}:`, 'ascii'), payload, Buffer.from(type, 'ascii')])
  if (v === null) return wrap(Buffer.alloc(0), '~')
  if (Buffer.isBuffer(v)) return wrap(v, ',')
  if (typeof v === 'boolean') return wrap(Buffer.from(v ? 'true' : 'false'), '!')
  if (typeof v === 'number') return Number.isInteger(v) ? wrap(Buffer.from(String(v)), '#') : wrap(Buffer.from(String(v)), '^')
  if (Array.isArray(v)) return wrap(Buffer.concat(v.map(encodeTnetstring)), ']')
  return wrap(Buffer.concat(Object.entries(v).flatMap(([k, x]) => [encodeTnetstring(Buffer.from(k, 'utf-8')), encodeTnetstring(x)])), '}')
}

// ---------- 统一记录 ----------

export interface ImportedFrame {
  dir: 'in' | 'out'
  time: number
  opcode: number
  data: string
  len: number
}

export interface ImportedRequest {
  id: string
  method: string
  url: string
  type: string
  time: number
  status?: number
  mime?: string
  reqHeaders?: Record<string, string>
  respHeaders?: Record<string, string>
  postData?: string
  /** 响应体（文本；二进制给说明） */
  body?: string
  setCookies?: string[]
  wsFrames?: ImportedFrame[]
  source: 'mitm'
}

const str = (v: TValue | undefined): string => (Buffer.isBuffer(v) ? v.toString('utf-8') : v == null ? '' : String(v))

function headersOf(v: TValue | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!Array.isArray(v)) return out
  for (const pair of v) {
    if (!Array.isArray(pair) || pair.length < 2) continue
    const k = str(pair[0])
    const val = str(pair[1])
    out[k] = k in out ? `${out[k]}\n${val}` : val
  }
  return out
}

function header(h: Record<string, string>, name: string): string | undefined {
  const k = Object.keys(h).find((x) => x.toLowerCase() === name.toLowerCase())
  return k ? h[k] : undefined
}

/** 按 Content-Encoding 解压；失败就原样 */
export function decodeContent(content: Buffer, encoding?: string): Buffer {
  const enc = (encoding || '').toLowerCase().trim()
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return gunzipSync(content)
    if (enc === 'deflate') {
      try {
        return inflateSync(content)
      } catch {
        return inflateRawSync(content)
      }
    }
    if (enc === 'br') return brotliDecompressSync(content)
  } catch {
    /* 解不开就当原样 */
  }
  return content
}

export function looksText(buf: Buffer, mime = ''): boolean {
  if (/json|text|xml|javascript|x-www-form|html|csv/i.test(mime)) return true
  const n = Math.min(buf.length, 1000)
  let bad = 0
  for (let i = 0; i < n; i++) {
    const c = buf[i]
    if (c === 0) return false
    if (c < 7 || (c > 13 && c < 32)) bad++
  }
  return bad < n / 40
}

export function bodyText(content: Buffer | null | undefined, headers: Record<string, string>, limit = 200_000): string | undefined {
  if (!content || !content.length) return undefined
  const raw = decodeContent(content, header(headers, 'content-encoding'))
  const mime = header(headers, 'content-type') || ''
  if (looksText(raw, mime)) return raw.toString('utf-8').slice(0, limit)
  return `<二进制 ${raw.length} 字节${mime ? `，${mime}` : ''}，前 32 字节 hex：${[...raw.subarray(0, 32)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}>`
}

function setCookieNames(h: Record<string, string>): string[] | undefined {
  const sc = header(h, 'set-cookie')
  if (!sc) return undefined
  const names = sc
    .split(/\r?\n/)
    .map((c) => c.split(';')[0].split('=')[0].trim())
    .filter(Boolean)
  return names.length ? [...new Set(names)] : undefined
}

/** mitmproxy 流文件（mitmdump -w / mitmproxy 的 w 命令保存的）→ 记录 */
export function parseMitmFlows(buf: Buffer): ImportedRequest[] {
  const out: ImportedRequest[] = []
  let p = 0
  let n = 0
  while (p < buf.length) {
    // 跳过尾部空白
    if (buf[p] === 0x0a || buf[p] === 0x0d || buf[p] === 0x20) {
      p++
      continue
    }
    const r = parseTnetstring(buf, p)
    p = r.next
    const flow = r.value as { [k: string]: TValue }
    if (!flow || typeof flow !== 'object' || Buffer.isBuffer(flow) || Array.isArray(flow)) continue
    const type = str(flow.type)
    if (type && type !== 'http') continue
    const req = flow.request as { [k: string]: TValue } | undefined
    if (!req || typeof req !== 'object' || Array.isArray(req) || Buffer.isBuffer(req)) continue
    n++
    const reqHeaders = headersOf(req.headers)
    const scheme = str(req.scheme) || 'https'
    const host = str(req.host) || str(req.pretty_host) || header(reqHeaders, 'host') || ''
    const port = Number(req.port) || 0
    const defaultPort = scheme === 'https' ? 443 : 80
    const path = str(req.path) || '/'
    const url = `${scheme}://${host}${port && port !== defaultPort ? `:${port}` : ''}${path}`
    const ts = Number(req.timestamp_start) || Number((flow as any).timestamp_start) || 0
    const resp = flow.response as { [k: string]: TValue } | undefined
    const rec: ImportedRequest = { id: `mitm-${str(flow.id) || n}`, method: str(req.method) || 'GET', url, type: 'mitm', time: ts ? Math.round(ts * 1000) : Date.now(), reqHeaders, postData: bodyText(Buffer.isBuffer(req.content) ? req.content : null, reqHeaders, 20_000), source: 'mitm' }
    if (resp && typeof resp === 'object' && !Array.isArray(resp) && !Buffer.isBuffer(resp)) {
      const respHeaders = headersOf(resp.headers)
      rec.status = Number(resp.status_code) || undefined
      rec.respHeaders = respHeaders
      rec.mime = header(respHeaders, 'content-type')?.split(';')[0].trim()
      rec.body = bodyText(Buffer.isBuffer(resp.content) ? resp.content : null, respHeaders)
      rec.setCookies = setCookieNames(respHeaders)
    }
    const ws = flow.websocket as { [k: string]: TValue } | undefined
    if (ws && typeof ws === 'object' && !Array.isArray(ws) && !Buffer.isBuffer(ws) && Array.isArray(ws.messages)) {
      rec.wsFrames = []
      for (const m of ws.messages as TValue[]) {
        if (!Array.isArray(m) || m.length < 4) continue
        const [mtype, fromClient, content, t] = m
        const bin = Number(mtype) === 2
        const data = Buffer.isBuffer(content) ? (bin ? content.toString('base64') : content.toString('utf-8')) : str(content)
        rec.wsFrames.push({ dir: fromClient ? 'out' : 'in', time: Math.round(Number(t) * 1000) || rec.time, opcode: bin ? 2 : 1, data: data.slice(0, 20_000), len: Buffer.isBuffer(content) ? content.length : data.length })
      }
      if (rec.wsFrames.length) rec.method = 'WS'
    }
    out.push(rec)
  }
  return out
}

/** HAR（mitmproxy ≥ 10 的 hardump / mitmweb 导出，或浏览器 DevTools 导出）→ 记录 */
export function parseHar(json: unknown): ImportedRequest[] {
  const entries = ((json as any)?.log?.entries ?? []) as any[]
  return entries.map((e, i) => {
    const hdr = (list: any[] | undefined): Record<string, string> => {
      const o: Record<string, string> = {}
      for (const h of list ?? []) if (h?.name) o[h.name] = h.name in o ? `${o[h.name]}\n${h.value ?? ''}` : String(h.value ?? '')
      return o
    }
    const reqHeaders = hdr(e.request?.headers)
    const respHeaders = hdr(e.response?.headers)
    const content = e.response?.content
    let body: string | undefined
    if (content?.text) body = content.encoding === 'base64' ? bodyText(Buffer.from(content.text, 'base64'), { 'content-type': content.mimeType || '' }) : String(content.text).slice(0, 200_000)
    return {
      id: `mitm-har-${i + 1}`,
      method: String(e.request?.method ?? 'GET'),
      url: String(e.request?.url ?? ''),
      type: 'mitm',
      time: e.startedDateTime ? Date.parse(e.startedDateTime) || Date.now() : Date.now(),
      status: Number(e.response?.status) || undefined,
      mime: (content?.mimeType || header(respHeaders, 'content-type') || '').split(';')[0].trim() || undefined,
      reqHeaders,
      respHeaders,
      postData: e.request?.postData?.text ? String(e.request.postData.text).slice(0, 20_000) : undefined,
      body,
      setCookies: setCookieNames(respHeaders),
      source: 'mitm' as const
    }
  })
}

/** mitmweb 的 GET /flows 返回的 JSON（数组）→ 记录（没有正文，正文另取 /flows/<id>/response/content.data） */
export function parseMitmwebFlows(json: unknown): ImportedRequest[] {
  const list = Array.isArray(json) ? json : []
  const out: ImportedRequest[] = []
  for (const f of list as any[]) {
    if (!f?.request) continue
    const req = f.request
    const hdr = (pairs: any[] | undefined): Record<string, string> => {
      const o: Record<string, string> = {}
      for (const p of pairs ?? []) if (Array.isArray(p) && p.length >= 2) o[String(p[0])] = String(p[1])
      return o
    }
    const reqHeaders = hdr(req.headers)
    const scheme = req.scheme || 'https'
    const port = Number(req.port) || 0
    const defaultPort = scheme === 'https' ? 443 : 80
    const respHeaders = hdr(f.response?.headers)
    out.push({
      id: `mitm-${f.id}`,
      method: f.websocket ? 'WS' : String(req.method ?? 'GET'),
      url: `${scheme}://${req.pretty_host || req.host}${port && port !== defaultPort ? `:${port}` : ''}${req.path || '/'}`,
      type: 'mitm',
      time: req.timestamp_start ? Math.round(req.timestamp_start * 1000) : Date.now(),
      status: Number(f.response?.status_code) || undefined,
      mime: header(respHeaders, 'content-type')?.split(';')[0].trim(),
      reqHeaders,
      respHeaders,
      setCookies: setCookieNames(respHeaders),
      source: 'mitm'
    })
  }
  return out
}

export type MitmFormat = 'mitm' | 'har' | 'mitmweb' | 'unknown'

export function detectFormat(buf: Buffer): MitmFormat {
  const head = buf.subarray(0, 64).toString('latin1').trimStart()
  if (/^\d+:/.test(head)) return 'mitm'
  if (head.startsWith('{')) {
    try {
      const j = JSON.parse(buf.toString('utf-8'))
      if (j?.log?.entries) return 'har'
    } catch {
      /* 不是完整 JSON */
    }
    return 'unknown'
  }
  if (head.startsWith('[')) return 'mitmweb'
  return 'unknown'
}

export function parseAny(buf: Buffer): { format: MitmFormat; records: ImportedRequest[] } {
  const format = detectFormat(buf)
  if (format === 'mitm') return { format, records: parseMitmFlows(buf) }
  if (format === 'har') return { format, records: parseHar(JSON.parse(buf.toString('utf-8'))) }
  if (format === 'mitmweb') return { format, records: parseMitmwebFlows(JSON.parse(buf.toString('utf-8'))) }
  return { format, records: [] }
}
