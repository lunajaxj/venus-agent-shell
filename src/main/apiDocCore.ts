/**
 * api_doc 的纯逻辑：把抓到的请求 / api_save 的定义归并成"接口"，输出 Markdown 和 OpenAPI 3.0 YAML。
 * 不依赖 Electron，tests/unit/apiDoc.test.ts 直接测。文档会写进文件并可能入知识库，凭据一律是占位符，像 token / 签名的参数值不写进示例。
 */
import { parseBody, parseQuery, shapeOf, stripQuery, tagString } from './reqDiff'
import { isSensitiveHeader } from './vaultCore'

export interface EndpointSource {
  method: string
  url: string
  status?: number
  mime?: string
  time?: number
  /** 抓到它的页面（标签名）/ api 名 */
  page?: string
  fromApi?: string
  /** 请求头（敏感头已是占位符） */
  reqHeaders?: Record<string, string>
  body?: string
  respBody?: string
}

export interface Param {
  name: string
  where: 'query' | 'body' | 'form'
  type: string
  required: boolean
  example: string
}

export interface Endpoint {
  method: string
  origin: string
  path: string
  title: string
  contentType?: string
  headers: { name: string; sensitive: boolean; example: string }[]
  auth: string[]
  params: Param[]
  bodyKind: 'json' | 'form' | 'text' | 'none'
  bodyExample?: string
  responseShape?: unknown
  responseExample?: string
  statuses: number[]
  captured: { time?: number; page?: string }[]
  fromApi?: string
}

const SECRET_PARAM = /token|sign|secret|passw|pwd|session|csrf|auth|key$|_key|apikey|ticket|nonce/i

/** 参数示例值：像凭据 / 签名的不写真值 */
export function exampleOf(name: string, v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'object') {
    const s = JSON.stringify(v)
    return s.length > 60 ? `${s.slice(0, 57)}…` : s
  }
  const s = String(v)
  if (/^\{\{(cookie|header):[^}]+\}\}$/.test(s)) return s
  const tag = tagString(s)
  if (SECRET_PARAM.test(name) || /token|签名|sha|md5|JWT/i.test(tag)) return `<${tag || '凭据 / 签名类'}，略>`
  return s.length > 60 ? `${s.slice(0, 57)}…` : s
}

export function typeOf(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return `array[${v.length ? typeOf(v[0]) : ''}]`
  if (typeof v === 'object') return 'object'
  if (typeof v === 'string') {
    const t = tagString(v)
    return t ? `string（${t.split('，')[0].split(' ')[0]}）` : 'string'
  }
  return typeof v
}

function originOf(url: string): { origin: string; path: string } {
  try {
    const u = new URL(url)
    return { origin: u.origin, path: u.pathname }
  } catch {
    return { origin: '', path: stripQuery(url) }
  }
}

function titleOf(path: string): string {
  const segs = path.split('/').filter(Boolean)
  const last = segs.slice(-2).join(' / ')
  return last.replace(/[_-]+/g, ' ') || path
}

/** 归并：同一 method + origin + path 算一个接口；参数取并集，每个样本都有的算必填 */
export function buildEndpoints(sources: EndpointSource[]): Endpoint[] {
  const groups = new Map<string, EndpointSource[]>()
  for (const s of sources) {
    const { origin, path } = originOf(s.url)
    const key = `${s.method.toUpperCase()} ${origin}${path}`
    const g = groups.get(key) ?? []
    g.push(s)
    groups.set(key, g)
  }
  const out: Endpoint[] = []
  for (const [, list] of groups) {
    list.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    const first = list[0]
    const { origin, path } = originOf(first.url)
    const n = list.length
    const seen = new Map<string, { where: Param['where']; types: Set<string>; count: number; example: string }>()
    const headerMap = new Map<string, string>()
    let bodyKind: Endpoint['bodyKind'] = 'none'
    let bodyExample: string | undefined
    let contentType: string | undefined
    const statuses = new Set<number>()
    for (const s of list) {
      if (s.status != null) statuses.add(s.status)
      for (const [k, v] of Object.entries(s.reqHeaders ?? {})) {
        if (k.startsWith(':') || /^(host|content-length|connection|accept-encoding)$/i.test(k)) continue
        if (!headerMap.has(k.toLowerCase())) headerMap.set(k.toLowerCase(), isSensitiveHeader(k) ? (/^\{\{/.test(v) ? v : '<占位符>') : v)
        if (k.toLowerCase() === 'content-type') contentType = v
      }
      const add = (name: string, where: Param['where'], v: unknown): void => {
        const key = `${where}:${name}`
        const e = seen.get(key) ?? { where, types: new Set<string>(), count: 0, example: exampleOf(name, v) }
        e.types.add(typeOf(v))
        e.count++
        seen.set(key, e)
      }
      for (const [k, v] of Object.entries(parseQuery(s.url))) add(k, 'query', v)
      const b = parseBody(s.body, contentType)
      if (b.kind === 'json' && b.value && typeof b.value === 'object' && !Array.isArray(b.value)) {
        bodyKind = 'json'
        for (const [k, v] of Object.entries(b.value as Record<string, unknown>)) add(k, 'body', v)
        if (!bodyExample) bodyExample = JSON.stringify(maskObject(b.value as Record<string, unknown>), null, 2)
      } else if (b.kind === 'json') {
        bodyKind = 'json'
        if (!bodyExample) bodyExample = JSON.stringify(b.value, null, 2).slice(0, 1500)
      } else if (b.kind === 'form') {
        bodyKind = 'form'
        for (const [k, v] of Object.entries(b.value as Record<string, string>)) add(k, 'form', v)
      } else if (b.kind === 'text') {
        bodyKind = 'text'
        if (!bodyExample) bodyExample = s.body!.slice(0, 500)
      }
    }
    const params: Param[] = [...seen.entries()].map(([key, e]) => ({ name: key.slice(key.indexOf(':') + 1), where: e.where, type: [...e.types].join(' | '), required: e.count === n, example: e.example }))
    const headers = [...headerMap.entries()].map(([lk, v]) => ({ name: lk, sensitive: isSensitiveHeader(lk), example: v }))
    const auth: string[] = []
    if (headerMap.has('cookie')) auth.push('Cookie（浏览器登录态）')
    for (const h of headers) if (h.sensitive && h.name !== 'cookie') auth.push(`请求头 ${h.name}`)
    for (const p of params) if (SECRET_PARAM.test(p.name)) auth.push(`${p.where} 参数 ${p.name}`)
    const latestWithBody = [...list].reverse().find((s) => s.respBody)
    let responseShape: unknown
    let responseExample: string | undefined
    if (latestWithBody?.respBody) {
      const rb = parseBody(latestWithBody.respBody, latestWithBody.mime)
      if (rb.kind === 'json') {
        responseShape = shapeOf(rb.value)
        responseExample = JSON.stringify(rb.value).slice(0, 400)
      } else responseExample = latestWithBody.respBody.slice(0, 400)
    }
    out.push({ method: first.method.toUpperCase(), origin, path, title: titleOf(path), contentType, headers, auth: [...new Set(auth)], params, bodyKind, bodyExample, responseShape, responseExample, statuses: [...statuses].sort(), captured: list.map((s) => ({ time: s.time, page: s.page })), fromApi: list.find((s) => s.fromApi)?.fromApi })
  }
  out.sort((a, b) => (a.captured[0]?.time ?? 0) - (b.captured[0]?.time ?? 0))
  return out
}

function maskObject(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = maskObject(v as Record<string, unknown>)
    else if (Array.isArray(v)) out[k] = v.length > 3 ? [...v.slice(0, 3).map((x) => (x && typeof x === 'object' ? x : exampleOf(k, x))), `…共 ${v.length} 项`] : v
    else if (typeof v === 'string') out[k] = exampleOf(k, v)
    else out[k] = v
  }
  return out
}

const fmtTime = (t?: number): string => (t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '')

/** Markdown：照 ads_requests.md 的写法——总览 + 每个接口一节 */
export function toMarkdown(title: string, eps: Endpoint[], generatedAt = Date.now()): string {
  const out: string[] = [`# ${title}`, '', `> Venus api_doc 于 ${fmtTime(generatedAt)} 生成，共 ${eps.length} 个接口。只记结构，不记任何 cookie / token 值（凭据以占位符 \`{{cookie:…}}\` / \`{{header:…}}\` 表示，像签名 / token 的参数值写成「略」）。`, '']
  const origins = [...new Set(eps.map((e) => e.origin).filter(Boolean))]
  const authAll = [...new Set(eps.flatMap((e) => e.auth))]
  out.push('## 0. 总览', '', `- 域名：${origins.map((o) => `\`${o}\``).join('、') || '（未知）'}`, `- 鉴权：${authAll.length ? authAll.join('、') : '没看到明显的凭据头 / 参数'}`, `- 接口：${eps.map((e) => `\`${e.method} ${e.path}\``).join('、')}`, '')
  eps.forEach((e, i) => {
    out.push(`## ${i + 1}. ${e.title} \`${e.method} ${e.path}\``, '')
    if (e.fromApi) out.push(`- 来自 api_save 保存的 \`api_${e.fromApi}\``)
    if (e.contentType) out.push(`- \`Content-Type: ${e.contentType}\``)
    if (e.statuses.length) out.push(`- 抓到的状态码：${e.statuses.join(' / ')}`)
    out.push(`- 鉴权：${e.auth.length ? e.auth.join('、') : '无'}`)
    const hs = e.headers.filter((h) => !/^(accept|accept-language|user-agent|referer|origin|sec-|content-type$|pragma|cache-control)/i.test(h.name))
    if (hs.length) out.push(`- 请求头：${hs.map((h) => (h.sensitive ? `\`${h.name}\` 🔒 ${h.example}` : `\`${h.name}: ${h.example.length > 50 ? h.example.slice(0, 47) + '…' : h.example}\``)).join('；')}`)
    if (e.params.length) {
      out.push('', '| 参数 | 位置 | 类型 | 必填 | 示例 |', '| --- | --- | --- | --- | --- |')
      for (const p of e.params) out.push(`| \`${p.name}\` | ${p.where} | ${p.type} | ${p.required ? '是' : '否'} | ${p.example.replace(/\|/g, '\\|')} |`)
    }
    if (e.bodyExample) out.push('', `- 请求体示例（${e.bodyKind}）：`, '', '```json', e.bodyExample, '```')
    if (e.responseShape) out.push('', '- 响应结构（字段 → 类型）：', '', '```json', JSON.stringify(e.responseShape, null, 2).slice(0, 3000), '```')
    if (e.responseExample) out.push('', `- 响应示例（截前 400 字）：\`${e.responseExample.replace(/`/g, "'")}\``)
    const caps = e.captured.filter((c) => c.time || c.page)
    if (caps.length) out.push('', `- 抓到 ${e.captured.length} 次：${caps.slice(0, 3).map((c) => `${fmtTime(c.time)}${c.page ? ` @ ${c.page}` : ''}`).join('；')}${caps.length > 3 ? '…' : ''}`)
    out.push('')
  })
  return out.join('\n')
}

/** 极简 YAML 序列化（只处理对象 / 数组 / 标量，字符串按需加引号） */
export function toYaml(v: unknown, indent = 0): string {
  const pad = '  '.repeat(indent)
  const scalar = (x: unknown): string => {
    if (x === null || x === undefined) return 'null'
    if (typeof x === 'number' || typeof x === 'boolean') return String(x)
    const s = String(x)
    if (s === '' || /^[\s]|[\s]$|[:#\[\]{}&*!|>'"%@`,?]|^(true|false|null|yes|no|~)$|^-?\d+(\.\d+)?$|^\d{4}-\d{2}-\d{2}/.test(s) || s.includes('\n')) return JSON.stringify(s)
    return s
  }
  if (Array.isArray(v)) {
    if (!v.length) return '[]'
    return v.map((x) => (x && typeof x === 'object' ? `${pad}-\n${toYaml(x, indent + 1).replace(/^(\s*)/, '$1')}`.replace(`${pad}-\n${'  '.repeat(indent + 1)}`, `${pad}- `) : `${pad}- ${scalar(x)}`)).join('\n')
  }
  if (v && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>)
    if (!entries.length) return '{}'
    return entries
      .map(([k, x]) => {
        const key = /^[A-Za-z_/][\w./-]*$/.test(k) ? k : JSON.stringify(k)
        if (x && typeof x === 'object') {
          const inner = toYaml(x, indent + 1)
          if (inner === '[]' || inner === '{}') return `${pad}${key}: ${inner}`
          return `${pad}${key}:\n${inner}`
        }
        return `${pad}${key}: ${scalar(x)}`
      })
      .join('\n')
  }
  return `${pad}${scalar(v)}`
}

function schemaOf(shape: unknown): Record<string, unknown> {
  if (Array.isArray(shape)) return { type: 'array', items: shape.length ? schemaOf(shape[0]) : {} }
  if (shape && typeof shape === 'object') {
    const props: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(shape as Record<string, unknown>)) props[k] = schemaOf(v)
    return { type: 'object', properties: props }
  }
  const s = String(shape)
  if (s.startsWith('string')) return s.includes('（') ? { type: 'string', description: s.slice(s.indexOf('（') + 1, -1) } : { type: 'string' }
  if (s === 'number') return { type: 'number' }
  if (s === 'boolean') return { type: 'boolean' }
  if (s === 'null') return { nullable: true }
  return { type: 'string' }
}

/** OpenAPI 3.0 文档对象 */
export function toOpenApiObject(title: string, eps: Endpoint[]): Record<string, unknown> {
  const servers = [...new Set(eps.map((e) => e.origin).filter(Boolean))].map((url) => ({ url }))
  const paths: Record<string, Record<string, unknown>> = {}
  const securitySchemes: Record<string, unknown> = {}
  for (const e of eps) {
    const op: Record<string, unknown> = { summary: e.title, description: `${e.fromApi ? `api_${e.fromApi}；` : ''}鉴权：${e.auth.join('、') || '无'}${e.captured[0]?.page ? `；抓自 ${e.captured[0].page}` : ''}` }
    const parameters: unknown[] = []
    for (const p of e.params) if (p.where === 'query') parameters.push({ name: p.name, in: 'query', required: p.required, schema: { type: p.type.startsWith('number') ? 'number' : p.type.startsWith('boolean') ? 'boolean' : 'string' }, example: p.example })
    for (const h of e.headers) if (h.sensitive && h.name !== 'cookie') parameters.push({ name: h.name, in: 'header', required: true, schema: { type: 'string' }, description: '凭据，用 Venus 占位符' })
    if (parameters.length) op.parameters = parameters
    if (e.bodyKind !== 'none') {
      const props: Record<string, unknown> = {}
      const required: string[] = []
      for (const p of e.params) {
        if (p.where !== 'body' && p.where !== 'form') continue
        props[p.name] = { type: p.type.startsWith('number') ? 'number' : p.type.startsWith('boolean') ? 'boolean' : p.type.startsWith('array') ? 'array' : p.type === 'object' ? 'object' : 'string', example: p.example }
        if (p.required) required.push(p.name)
      }
      const ct = e.bodyKind === 'json' ? 'application/json' : e.bodyKind === 'form' ? 'application/x-www-form-urlencoded' : 'text/plain'
      op.requestBody = { required: true, content: { [ct]: { schema: { type: 'object', properties: props, ...(required.length ? { required } : {}) } } } }
    }
    const responses: Record<string, unknown> = {}
    for (const st of e.statuses.length ? e.statuses : [200]) responses[String(st)] = { description: st === 200 ? '成功' : `状态 ${st}`, ...(e.responseShape && st < 400 ? { content: { 'application/json': { schema: schemaOf(e.responseShape) } } } : {}) }
    op.responses = responses
    const sec: Record<string, string[]>[] = []
    if (e.auth.some((a) => a.startsWith('Cookie'))) {
      securitySchemes.cookieAuth = { type: 'apiKey', in: 'cookie', name: 'session' }
      sec.push({ cookieAuth: [] })
    }
    for (const h of e.headers) {
      if (!h.sensitive || h.name === 'cookie') continue
      const id = h.name.replace(/[^a-zA-Z0-9]/g, '_')
      securitySchemes[id] = { type: 'apiKey', in: 'header', name: h.name }
      sec.push({ [id]: [] })
    }
    if (sec.length) op.security = sec
    paths[e.path] = { ...(paths[e.path] ?? {}), [e.method.toLowerCase()]: op }
  }
  return { openapi: '3.0.3', info: { title, version: new Date().toISOString().slice(0, 10), description: 'Venus api_doc 生成；凭据以占位符表示，不含真值' }, servers, paths, ...(Object.keys(securitySchemes).length ? { components: { securitySchemes } } : {}) }
}

export function toOpenApi(title: string, eps: Endpoint[]): string {
  return toYaml(toOpenApiObject(title, eps)) + '\n'
}
