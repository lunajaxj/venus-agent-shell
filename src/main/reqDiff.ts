/**
 * request_diff 的纯逻辑：两条请求（抓包记录或 api_save 存的定义）在请求头、query、body、响应头、响应体结构上的差异，
 * 只在一边有 / 值不同的字段高亮，值带类型标注（13 位数字 → 毫秒时间戳，32/40/64 位 hex → 可能是 md5/sha1/sha256，base64 样式…）。
 * 不依赖 Electron，tests/unit/reqDiff.test.ts 直接测。
 */

export interface ReqSnapshot {
  /** 给人看的名字（A / B 之外的说明：来源标签、时间、api 名） */
  label: string
  method: string
  url: string
  status?: number
  mime?: string
  reqHeaders?: Record<string, string>
  postData?: string
  respHeaders?: Record<string, string>
  body?: string
}

/** 定位一条请求的写法："oauth/adver method=GET status=200 #2"、"api:get_order" */
export interface Spec {
  keyword: string
  method?: string
  status?: number
  /** 第几条（按时间新→旧，1 = 最新） */
  nth?: number
  /** api_save 存的接口名 */
  api?: string
}

export function parseSpec(raw: string): Spec {
  const s = String(raw ?? '').trim()
  if (/^api:/i.test(s)) return { keyword: '', api: s.slice(4).trim().replace(/^api_/, '') }
  const spec: Spec = { keyword: '' }
  const words: string[] = []
  for (const w of s.split(/\s+/).filter(Boolean)) {
    let m: RegExpMatchArray | null
    if ((m = w.match(/^method[=:](\w+)$/i))) spec.method = m[1].toUpperCase()
    else if ((m = w.match(/^status[=:](\d{3})$/i))) spec.status = Number(m[1])
    else if ((m = w.match(/^#(\d+)$/))) spec.nth = Number(m[1])
    else if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i.test(w) && words.length) spec.method = w.toUpperCase()
    else words.push(w)
  }
  spec.keyword = words.join(' ')
  return spec
}

/** 值的类型标注 */
export function annotate(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'boolean') return `bool ${v}`
  if (typeof v === 'number') {
    if (Number.isInteger(v)) {
      const s = String(v)
      if (s.length === 13) return `${v}（毫秒时间戳 ${iso(v)}）`
      if (s.length === 10 && v > 1_000_000_000 && v < 2_500_000_000) return `${v}（秒时间戳 ${iso(v * 1000)}）`
    }
    return `number ${v}`
  }
  if (Array.isArray(v)) return `array[${v.length}]`
  if (typeof v === 'object') return `object{${Object.keys(v as object).length} 键}`
  const s = String(v)
  const shown = s.length > 60 ? `${s.slice(0, 57)}…` : s
  const tag = tagString(s)
  return `"${shown}"${tag ? `（${tag}）` : ''}`
}

function iso(ms: number): string {
  try {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
  } catch {
    return '?'
  }
}

/** 字符串像什么：时间戳 / 哈希 / uuid / jwt / base64 / url / 数字 */
export function tagString(s: string): string {
  if (/^\{\{(cookie|header):[^}]+\}\}$/.test(s)) return '凭据占位符'
  if (/^\d{13}$/.test(s)) return `毫秒时间戳 ${iso(Number(s))}`
  if (/^\d{10}$/.test(s) && Number(s) > 1_000_000_000) return `秒时间戳 ${iso(Number(s) * 1000)}`
  if (/^[0-9a-f]{32}$/i.test(s)) return '32 位 hex，可能是 md5 / uuid 去横线'
  if (/^[0-9a-f]{40}$/i.test(s)) return '40 位 hex，可能是 sha1'
  if (/^[0-9a-f]{64}$/i.test(s)) return '64 位 hex，可能是 sha256 / HMAC-SHA256'
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return 'uuid'
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(s)) return 'JWT'
  if (/^https?:\/\//i.test(s)) return 'URL'
  if (/^-?\d+(\.\d+)?$/.test(s)) return `数字字符串${s.length >= 15 ? '（可能是雪花 id）' : ''}`
  if (s.length >= 16 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s)) return `base64 样式 ${s.length} 位`
  if (s.length >= 16 && /^[A-Za-z0-9_-]+$/.test(s) && /\d/.test(s) && /[a-zA-Z]/.test(s)) return `${s.length} 位随机串，可能是 token / 签名`
  return s.length > 60 ? `${s.length} 字` : ''
}

export interface DiffResult {
  lines: string[]
  same: number
}

/** 两个扁平键值对的差异（请求头 / query / 表单 / 响应头）。mask(k, v) 可以把敏感值换成占位符再显示 */
export function diffRecords(a: Record<string, string> | undefined, b: Record<string, string> | undefined, mask?: (key: string, value: string, side: 'A' | 'B') => string): DiffResult {
  const A = lower(a ?? {})
  const B = lower(b ?? {})
  const keys = [...new Set([...Object.keys(A), ...Object.keys(B)])].sort()
  const lines: string[] = []
  let same = 0
  for (const k of keys) {
    const va = A[k]
    const vb = B[k]
    const show = (v: string, side: 'A' | 'B'): string => annotate(mask ? mask(k, v, side) : v)
    if (va === undefined) lines.push(`  + ${k}: 只在 B：${show(vb!, 'B')}`)
    else if (vb === undefined) lines.push(`  - ${k}: 只在 A：${show(va, 'A')}`)
    else if (va !== vb) lines.push(`  ≠ ${k}:\n      A ${show(va, 'A')}\n      B ${show(vb, 'B')}`)
    else same++
  }
  return { lines, same }
}

function lower(r: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(r)) out[k.toLowerCase()] = v
  return out
}

/** JSON 值逐项对比（对象按键、数组按下标，只报不同的叶子） */
export function diffJson(a: unknown, b: unknown, path = '$'): DiffResult {
  const lines: string[] = []
  let same = 0
  const walk = (x: unknown, y: unknown, p: string): void => {
    const xo = x && typeof x === 'object' && !Array.isArray(x)
    const yo = y && typeof y === 'object' && !Array.isArray(y)
    if (xo && yo) {
      const X = x as Record<string, unknown>
      const Y = y as Record<string, unknown>
      for (const k of [...new Set([...Object.keys(X), ...Object.keys(Y)])].sort()) {
        if (!(k in X)) lines.push(`  + ${p}.${k}: 只在 B：${annotate(Y[k])}`)
        else if (!(k in Y)) lines.push(`  - ${p}.${k}: 只在 A：${annotate(X[k])}`)
        else walk(X[k], Y[k], `${p}.${k}`)
      }
      return
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) lines.push(`  ≠ ${p}: 数组长度 A ${x.length} / B ${y.length}`)
      const n = Math.min(x.length, y.length, 20)
      for (let i = 0; i < n; i++) walk(x[i], y[i], `${p}[${i}]`)
      return
    }
    if (JSON.stringify(x) === JSON.stringify(y)) {
      same++
      return
    }
    lines.push(`  ≠ ${p}:\n      A ${annotate(x)}\n      B ${annotate(y)}`)
  }
  walk(a, b, path)
  return { lines, same }
}

/** 把 JSON 值换成"结构"：叶子变成类型名，数组只看第一个元素；比较响应体结构（字段集合和类型）用 */
export function shapeOf(v: unknown, depth = 0): unknown {
  if (depth > 6) return '…'
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0], depth + 1)] : []
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = shapeOf(x, depth + 1)
    return out
  }
  if (typeof v === 'string') {
    const t = tagString(v)
    return t ? `string（${t.split(' ')[0]}）` : 'string'
  }
  return typeof v
}

export function parseQuery(url: string): Record<string, string> {
  const out: Record<string, string> = {}
  const i = url.indexOf('?')
  if (i < 0) return out
  const qs = url.slice(i + 1).replace(/#.*$/, '')
  for (const part of qs.split('&')) {
    if (!part) continue
    const [k, ...rest] = part.split('=')
    try {
      out[decodeURIComponent(k)] = decodeURIComponent(rest.join('=').replace(/\+/g, ' '))
    } catch {
      out[k] = rest.join('=')
    }
  }
  return out
}

export function stripQuery(url: string): string {
  return url.replace(/[?#].*$/, '')
}

export interface ParsedBody {
  kind: 'json' | 'form' | 'text' | 'none'
  value: unknown
}

export function parseBody(body: string | undefined, contentType?: string): ParsedBody {
  if (body == null || body === '') return { kind: 'none', value: undefined }
  const t = body.trim()
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      return { kind: 'json', value: JSON.parse(t) }
    } catch {
      /* 不是 JSON */
    }
  }
  if ((contentType && /x-www-form-urlencoded/i.test(contentType)) || (/^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(t) && !t.includes('\n'))) {
    return { kind: 'form', value: parseQuery('?' + t) }
  }
  return { kind: 'text', value: body }
}

function section(title: string, r: DiffResult, emptyNote = '一致'): string {
  return `${title}${r.lines.length ? `（${r.lines.length} 处不同，${r.same} 处一致）：\n${r.lines.join('\n')}` : `：${emptyNote}（${r.same} 项）`}`
}

/** 整份对比报告 */
export function formatDiff(A: ReqSnapshot, B: ReqSnapshot, maskHeader?: (snap: ReqSnapshot, key: string, value: string) => string): string {
  const out: string[] = []
  out.push(`[请求对比]\nA：${A.method} ${stripQuery(A.url)}${A.status != null ? `（${A.status}）` : ''}  ${A.label}\nB：${B.method} ${stripQuery(B.url)}${B.status != null ? `（${B.status}）` : ''}  ${B.label}`)
  if (A.method !== B.method) out.push(`≠ 方法：A ${A.method} / B ${B.method}`)
  if (stripQuery(A.url) !== stripQuery(B.url)) out.push(`≠ 地址：\n      A ${stripQuery(A.url)}\n      B ${stripQuery(B.url)}`)
  if (A.status !== B.status) out.push(`≠ 状态码：A ${A.status ?? '-'} / B ${B.status ?? '-'}`)
  out.push(section('【query】', diffRecords(parseQuery(A.url), parseQuery(B.url))))
  const mask = maskHeader ? (k: string, v: string, side: 'A' | 'B'): string => maskHeader(side === 'A' ? A : B, k, v) : undefined
  out.push(section('【请求头】', diffRecords(A.reqHeaders, B.reqHeaders, mask)))
  const ba = parseBody(A.postData, A.reqHeaders && ctOf(A.reqHeaders))
  const bb = parseBody(B.postData, B.reqHeaders && ctOf(B.reqHeaders))
  if (ba.kind === 'none' && bb.kind === 'none') out.push('【请求体】：都没有')
  else if (ba.kind === 'json' && bb.kind === 'json') out.push(section('【请求体 JSON】', diffJson(ba.value, bb.value)))
  else if (ba.kind === 'form' && bb.kind === 'form') out.push(section('【请求体 表单】', diffRecords(ba.value as Record<string, string>, bb.value as Record<string, string>)))
  else out.push(`【请求体】：类型不同或是纯文本（A ${ba.kind}${A.postData ? ` ${A.postData.length} 字` : ''} / B ${bb.kind}${B.postData ? ` ${B.postData.length} 字` : ''}）${ba.kind === 'text' || bb.kind === 'text' ? `\n  A: ${String(A.postData ?? '').slice(0, 300)}\n  B: ${String(B.postData ?? '').slice(0, 300)}` : ''}`)
  out.push(section('【响应头】', diffRecords(A.respHeaders, B.respHeaders)))
  const ra = parseBody(A.body, A.mime)
  const rb = parseBody(B.body, B.mime)
  if (ra.kind === 'json' && rb.kind === 'json') {
    out.push(section('【响应体结构】（字段集合与类型）', diffJson(shapeOf(ra.value), shapeOf(rb.value))))
    const vals = diffJson(ra.value, rb.value)
    if (vals.lines.length) out.push(`【响应体取值】（前 30 处不同）：\n${vals.lines.slice(0, 30).join('\n')}${vals.lines.length > 30 ? `\n  …还有 ${vals.lines.length - 30} 处` : ''}`)
  } else if (ra.kind === 'none' && rb.kind === 'none') out.push('【响应体】：都没有（抓包记录没带响应体，或是 api_save 的定义）')
  else out.push(`【响应体】：A ${ra.kind}${A.body ? ` ${A.body.length} 字` : ''} / B ${rb.kind}${B.body ? ` ${B.body.length} 字` : ''}${ra.kind !== rb.kind ? '，类型不同' : A.body === B.body ? '，内容一致' : '，内容不同'}`)
  return out.join('\n\n')
}

function ctOf(h: Record<string, string>): string | undefined {
  const k = Object.keys(h).find((x) => x.toLowerCase() === 'content-type')
  return k ? h[k] : undefined
}
