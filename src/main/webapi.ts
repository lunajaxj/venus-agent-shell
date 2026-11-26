/**
 * 网页接口能力：让模型能"逆向理解 + 直接调用"接口。纯能力，不在这里写死任何策略。
 *
 * 两件事：
 *  1) http_request：在主进程里直接发 HTTP 请求，复用内嵌浏览器的会话（persist:venus-browser），
 *     默认带上浏览器里已登录的 cookie 和代理设置——配合 browser_requests / browser_request_detail，
 *     就能照着页面调的接口把它单独发出来复现（逆向自己站点接口的闭环）。
 *  2) 自学习注册：模型把摸清的一个接口存成 api_<name> 工具（方法、URL 模板、请求头、请求体、参数），
 *     存到 userData/luna/webapi/<name>.json，下一轮起多一个一句话就能调的工具。
 *
 * 要访问哪些站点、怎么逆向、哪些要确认——这些策略不写在代码里（用户改不了也看不到）：
 *  - 访问范围 / 操作步骤：放在用户可随时编辑的 Skill「网页接口」里（设置 → Skill）。
 *  - 要不要确认：走壳统一的权限模式（输入框下方 auto / 手动 / 只问危险操作，用户随时切）；
 *    http_request / api_save / api_* 已登记为"会改变外界的工具"，在"只问危险操作"模式下会弹确认。
 */
import { session } from 'electron'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, copyFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import { PARTITION } from './browser'
import { dataDir } from './settings'

const NAME = /^[a-z][a-z0-9_]{1,40}$/
const DEFAULT_MAX_BYTES = 200_000
const HARD_MAX_BYTES = 2_000_000
const TIMEOUT_MS = 30_000

export interface ApiMeta {
  /** 英文小写加下划线，工具名是 api_<name> */
  name: string
  /** 中文名 */
  title: string
  description: string
  method: string
  /** URL 模板，可含 {参数名} 占位符，例如 https://shop.example.com/api/order/{id} */
  url: string
  /** 查询参数模板：名 → 值（值可含 {参数名}） */
  query?: Record<string, string>
  /** 请求头模板：名 → 值（值可含 {参数名}）。不用写 Cookie，登录态走浏览器会话 */
  headers?: Record<string, string>
  /** 请求体：json=对象/数组的 JSON 文本模板，text=原样文本，form=a=1&b=2，none=无体 */
  bodyType?: 'json' | 'text' | 'form' | 'none'
  body?: string
  /** 参数名 → 说明（给模型看的工具参数） */
  params?: Record<string, string>
  /** 参数默认值：调用时没给就用它，不带参数也能调 */
  defaults?: Record<string, unknown>
  /** false = 这个接口不带浏览器登录 cookie（默认带） */
  withCookies?: boolean
  /** 可选：只从响应里提取这部分。JSON 路径（如 data.items[].name）或正则（/pattern/flags，取捕获组或整体） */
  extract?: string
  updated?: string
}

export interface RequestResult {
  ok: boolean
  status: number
  statusText: string
  url: string
  headers: Record<string, string>
  body: string
  truncated: boolean
  bytes: number
  error?: string
  /** 响应体已存成本机文件（save_to 或二进制响应） */
  saved?: { file: string; bytes: number; contentType: string }
}

/** 文本类 Content-Type（可以当文字返回给模型）；其余按二进制处理 */
const TEXT_CT = /^(text\/|application\/(json|xml|javascript|x-javascript|ecmascript|x-www-form-urlencoded|ld\+json|xhtml\+xml|atom\+xml|rss\+xml|graphql|x-ndjson))|\+json|\+xml/i
function looksText(buf: Buffer): boolean {
  const n = Math.min(buf.length, 2000)
  let bad = 0
  for (let i = 0; i < n; i++) {
    const c = buf[i]
    if (c === 0) return false
    if (c < 7 || (c > 13 && c < 32)) bad++
  }
  return bad < n / 50
}
/** 从 Content-Disposition / URL 推一个文件名 */
function guessName(cd: string, url: string): string {
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(cd)
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''))
    } catch {
      /* 继续 */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(cd)
  if (plain) return plain[1].trim()
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '')
    if (last && last.includes('.')) return last
  } catch {
    /* 继续 */
  }
  return 'download.bin'
}

import { downloadDir, uniquePath } from './browser'
import { writeFileSync as writeBinFile } from 'fs'

// ---------- 模板填充 ----------

/** 把模板里的 {名} 用 vars 的值替换；enc=true 时做 URL 编码 */
function fill(tpl: string, vars: Record<string, unknown>, enc = false): string {
  return String(tpl).replace(/\{([a-zA-Z0-9_]+)\}/g, (m, k) => {
    if (!(k in vars) || vars[k] == null) return m
    const v = typeof vars[k] === 'string' ? (vars[k] as string) : JSON.stringify(vars[k])
    return enc ? encodeURIComponent(v) : v
  })
}

// ---------- 直接发请求 ----------

export interface RawRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  query?: Record<string, string>
  body?: string
  bodyType?: 'json' | 'text' | 'form' | 'none'
  maxBytes?: number
  /** 默认 true：带浏览器会话里的登录 cookie */
  withCookies?: boolean
  /** 给了就把响应体直接存成文件（相对浏览器下载目录的文件名），不走文本返回；二进制响应（非文本 Content-Type）即使不给也会落盘 */
  saveTo?: string
}

/** 发一个请求。用浏览器会话的 fetch：默认带登录 cookie 和代理。只校验网址本身合法（不含任何站点策略）。 */
export async function request(req: RawRequest): Promise<RequestResult> {
  let u: URL
  try {
    u = new URL(/^[a-z]+:\/\//i.test(req.url) ? req.url : 'https://' + req.url)
  } catch {
    return { ok: false, status: 0, statusText: '', url: req.url, headers: {}, body: '', truncated: false, bytes: 0, error: `网址不合法：${req.url}` }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, status: 0, statusText: '', url: req.url, headers: {}, body: '', truncated: false, bytes: 0, error: `只支持 http/https：${req.url}` }
  }
  for (const [k, v] of Object.entries(req.query ?? {})) u.searchParams.set(k, v)
  const method = (req.method || 'GET').toUpperCase()
  const headers: Record<string, string> = { ...(req.headers ?? {}) }
  let body: string | undefined
  if (req.bodyType && req.bodyType !== 'none' && req.body != null && method !== 'GET' && method !== 'HEAD') {
    body = req.body
    const hasCt = Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')
    if (!hasCt && req.bodyType === 'json') headers['Content-Type'] = 'application/json'
    if (!hasCt && req.bodyType === 'form') headers['Content-Type'] = 'application/x-www-form-urlencoded'
  }
  const ses = session.fromPartition(PARTITION)
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS)
  try {
    const r = await ses.fetch(u.toString(), { method, headers, body, credentials: req.withCookies === false ? 'omit' : 'include', signal: ac.signal })
    const buf = Buffer.from(await r.arrayBuffer())
    const hdrs: Record<string, string> = {}
    r.headers.forEach((v, k) => {
      hdrs[k] = v
    })
    const ct = hdrs['content-type'] || ''
    // 指定了 save_to，或响应是二进制（非文本类型 / 内容不像文字）：直接存到浏览器下载目录，不把字节塞给模型
    const binary = ct ? !TEXT_CT.test(ct) : !looksText(buf)
    if (r.ok && (req.saveTo || binary)) {
      const name = (req.saveTo || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || guessName(hdrs['content-disposition'] || '', r.url || u.toString())
      const file = uniquePath(downloadDir(), name)
      writeBinFile(file, buf)
      return { ok: true, status: r.status, statusText: r.statusText, url: r.url || u.toString(), headers: hdrs, body: '', truncated: false, bytes: buf.length, saved: { file, bytes: buf.length, contentType: ct } }
    }
    const max = Math.max(1000, Math.min(req.maxBytes || DEFAULT_MAX_BYTES, HARD_MAX_BYTES))
    const truncated = buf.length > max
    const text = buf.subarray(0, max).toString('utf-8')
    return { ok: r.ok, status: r.status, statusText: r.statusText, url: r.url || u.toString(), headers: hdrs, body: text, truncated, bytes: buf.length }
  } catch (e: any) {
    const msg = ac.signal.aborted ? `请求超时（${TIMEOUT_MS / 1000} 秒）` : String(e?.message ?? e)
    return { ok: false, status: 0, statusText: '', url: u.toString(), headers: {}, body: '', truncated: false, bytes: 0, error: msg }
  } finally {
    clearTimeout(timer)
  }
}

/** 把结果整理成给模型看的文本 */
export function formatResult(r: RequestResult): string {
  if (r.error) return `[网页接口] 请求失败：${r.error}（${r.url}）`
  const ct = r.headers['content-type'] || ''
  if (r.saved) return `[网页接口] ${r.status} ${r.statusText} ${r.url}\n${ct ? `Content-Type: ${ct}\n` : ''}响应体已保存到本机：${r.saved.file}（${r.saved.bytes} 字节）。文本类文件可用 read_local_file 读（下载目录不在允许目录里时请用户在设置里加上）。`
  return [`[网页接口] ${r.status} ${r.statusText} ${r.url}`, ct ? `Content-Type: ${ct}` : '', `响应体（${r.bytes} 字节${r.truncated ? '，已截断' : ''}）：\n${r.body}`].filter(Boolean).join('\n')
}

// ---------- 自学习注册（api_<name>） ----------

function apiDir(): string {
  const d = join(dataDir(), 'webapi')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

function stamp(): string {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
}

export function list(): ApiMeta[] {
  const d = apiDir()
  const out: ApiMeta[] = []
  for (const f of readdirSync(d).filter((x) => x.endsWith('.json') && !x.endsWith('.bak.json')).sort()) {
    try {
      const m = JSON.parse(readFileSync(join(d, f), 'utf-8')) as ApiMeta
      if (m && NAME.test(m.name)) out.push(m)
    } catch {
      /* 跳过坏文件 */
    }
  }
  return out
}

export function read(name: string): ApiMeta {
  const f = join(apiDir(), `${name}.json`)
  if (!existsSync(f)) throw new Error(`没有叫 ${name} 的接口（webapi/ 下：${list().map((m) => m.name).join('、') || '无'}）`)
  return JSON.parse(readFileSync(f, 'utf-8'))
}

export function save(meta: ApiMeta): { file: string; backup: string } {
  if (!NAME.test(meta.name)) throw new Error('name 只能用英文小写字母、数字和下划线，字母开头，例如 get_order')
  if (!meta.url?.trim()) throw new Error('要给 url')
  const f = join(apiDir(), `${meta.name}.json`)
  let backup = ''
  if (existsSync(f)) {
    backup = join(apiDir(), `${meta.name}.${stamp()}.bak.json`)
    copyFileSync(f, backup)
  }
  writeFileSync(f, JSON.stringify({ ...meta, updated: new Date().toLocaleString('zh-CN', { hour12: false }) }, null, 2), 'utf-8')
  return { file: f, backup }
}

export function remove(name: string): boolean {
  const f = join(apiDir(), `${name}.json`)
  if (!existsSync(f)) return false
  copyFileSync(f, join(apiDir(), `${name}.${stamp()}.bak.json`))
  unlinkSync(f)
  return true
}

// ---------- curl 导入 / 响应提取（逆向辅助） ----------

/** 按 shell 规则分词，处理 ' " \ 以及 $'...' */
function tokenize(s: string): string[] {
  const out: string[] = []
  let i = 0
  let cur = ''
  let has = false
  const str = s.replace(/\\\r?\n/g, ' ')
  while (i < str.length) {
    const c = str[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      if (has) {
        out.push(cur)
        cur = ''
        has = false
      }
      i++
      continue
    }
    has = true
    if (c === "'") {
      i++
      while (i < str.length && str[i] !== "'") cur += str[i++]
      i++
    } else if (c === '"') {
      i++
      while (i < str.length && str[i] !== '"') {
        if (str[i] === '\\' && i + 1 < str.length) {
          i++
          cur += str[i++]
        } else cur += str[i++]
      }
      i++
    } else if (c === '$' && str[i + 1] === "'") {
      i += 2
      while (i < str.length && str[i] !== "'") {
        if (str[i] === '\\' && i + 1 < str.length) {
          const n = str[i + 1]
          cur += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n
          i += 2
        } else cur += str[i++]
      }
      i++
    } else if (c === '\\' && i + 1 < str.length) {
      cur += str[i + 1]
      i += 2
    } else {
      cur += c
      i++
    }
  }
  if (has) out.push(cur)
  return out
}

function hasHeader(h: Record<string, string>, name: string): boolean {
  return Object.keys(h).some((k) => k.toLowerCase() === name.toLowerCase())
}
function getHeader(h: Record<string, string>, name: string): string | undefined {
  const k = Object.keys(h).find((x) => x.toLowerCase() === name.toLowerCase())
  return k ? h[k] : undefined
}

/** 把一条 curl 命令（浏览器 DevTools「Copy as cURL」）解析成 RawRequest */
export function parseCurl(cmd: string): RawRequest {
  const tokens = tokenize(cmd.trim())
  if (tokens[0] === 'curl') tokens.shift()
  let url = ''
  let method = ''
  const headers: Record<string, string> = {}
  const dataParts: string[] = []
  let dataType: 'json' | 'form' | 'text' | 'none' = 'none'
  let getWithData = false
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    const next = (): string => tokens[++i] ?? ''
    if (t === '-X' || t === '--request') method = next().toUpperCase()
    else if (t === '-H' || t === '--header') {
      const h = next()
      const idx = h.indexOf(':')
      if (idx > 0) {
        const k = h.slice(0, idx).trim()
        const v = h.slice(idx + 1).trim()
        if (k.toLowerCase() !== 'content-length' && !k.startsWith(':')) headers[k] = v
      }
    } else if (t === '-b' || t === '--cookie') headers['Cookie'] = next()
    else if (t === '-A' || t === '--user-agent') headers['User-Agent'] = next()
    else if (t === '-e' || t === '--referer') headers['Referer'] = next()
    else if (t === '-d' || t === '--data' || t === '--data-raw' || t === '--data-binary' || t === '--data-ascii') {
      dataParts.push(next())
      if (dataType === 'none') dataType = 'text'
    } else if (t === '--data-urlencode') {
      dataParts.push(next())
      dataType = 'form'
    } else if (t === '--json') {
      dataParts.push(next())
      dataType = 'json'
      if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json'
    } else if (t === '-G' || t === '--get') getWithData = true
    else if (t === '--url') url = next()
    else if (t.startsWith('-')) {
      /* 忽略 --compressed / -s / -L / -k / -i / -v 等不带值或无关的开关 */
    } else if (!url) url = t
  }
  const body = dataParts.length ? dataParts.join('&') : undefined
  if (body != null && dataType === 'text') {
    const ct = (getHeader(headers, 'content-type') || '').toLowerCase()
    if (ct.includes('json')) dataType = 'json'
    else if (ct.includes('x-www-form-urlencoded')) dataType = 'form'
    else {
      const b = body.trim()
      if (b.startsWith('{') || b.startsWith('[')) dataType = 'json'
    }
  }
  if (!method) method = body != null && !getWithData ? 'POST' : 'GET'
  let query: Record<string, string> | undefined
  if (getWithData && body) {
    query = {}
    for (const pair of body.split('&')) {
      const eq = pair.indexOf('=')
      if (eq >= 0) query[decodeURIComponent(pair.slice(0, eq))] = decodeURIComponent(pair.slice(eq + 1))
    }
  }
  return { url, method, headers, query, body: getWithData ? undefined : body, bodyType: getWithData ? 'none' : dataType }
}

function resolvePath(cur: unknown, parts: string[]): unknown {
  if (!parts.length) return cur
  if (cur == null) return undefined
  const [p, ...rest] = parts
  if (p === '[]') return Array.isArray(cur) ? cur.map((x) => resolvePath(x, rest)) : undefined
  if (/^\d+$/.test(p)) return resolvePath((cur as unknown[])[Number(p)], rest)
  return resolvePath((cur as Record<string, unknown>)[p], rest)
}

/** 从响应体里按 JSON 路径或正则提取 */
export function applyExtract(body: string, expr: string): string {
  const e = (expr || '').trim()
  if (!e) return body
  if (e.startsWith('/')) {
    const m = e.match(/^\/(.*)\/([a-z]*)$/)
    if (!m) return '[提取] 正则格式应为 /pattern/flags'
    try {
      const re = new RegExp(m[1], m[2] || 'g')
      const found = [...body.matchAll(re)].map((x) => x[1] ?? x[0])
      return found.length ? found.join('\n') : '[提取] 正则没有命中'
    } catch (err: any) {
      return `[提取] 正则错误：${err?.message ?? err}`
    }
  }
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return '[提取] 响应不是 JSON，按路径提取不了（可改用 /正则/）'
  }
  const parts = e
    .replace(/\[(\d+)\]/g, '.$1')
    .replace(/\[\]/g, '.[]')
    .split('.')
    .filter(Boolean)
  const v = resolvePath(data, parts)
  return v === undefined ? `[提取] 路径 ${e} 没取到` : typeof v === 'string' ? v : JSON.stringify(v, null, 1)
}

/** 把存好的接口定义套上参数，变成一个可发的 RawRequest */
export function build(meta: ApiMeta, args: Record<string, unknown>): RawRequest {
  const vars = { ...(meta.defaults ?? {}), ...args }
  const query: Record<string, string> = {}
  for (const [k, v] of Object.entries(meta.query ?? {})) query[k] = fill(v, vars, false)
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(meta.headers ?? {})) headers[k] = fill(v, vars, false)
  return {
    url: fill(meta.url, vars),
    method: meta.method || 'GET',
    headers,
    query,
    body: meta.body != null ? fill(meta.body, vars) : undefined,
    bodyType: meta.bodyType ?? 'none',
    withCookies: meta.withCookies
  }
}
