/**
 * 凭据保险箱的纯函数部分（不依赖 Electron，tests/unit/vault.test.ts 直接测）。
 * 原则：模型看到的凭据一律是占位符，真值只在主进程里、发请求 / 发代码前的最后一步替换进去；
 * 工具结果、会话记录、日志里出现的真值再用 scrubText 换回占位符。
 *
 * 占位符格式：
 *   {{cookie:<域>:<名>}}      浏览器会话里某个域的某个 cookie 的值
 *   {{header:<请求id>:<名>}}  抓到的某条请求的某个请求头的值（Cookie / Authorization / 各种 token）
 */

export type PlaceholderKind = 'cookie' | 'header'

export interface Placeholder {
  raw: string
  kind: PlaceholderKind
  /** cookie 的域 / header 所属的请求 id */
  scope: string
  name: string
}

const PLACEHOLDER_RE = /\{\{(cookie|header):([^:{}]+):([^{}]+)\}\}/g

export function cookiePlaceholder(domain: string, name: string): string {
  return `{{cookie:${domain.replace(/^\./, '')}:${name}}}`
}

export function headerPlaceholder(requestId: string, name: string): string {
  return `{{header:${requestId}:${name}}}`
}

/** 文本里出现的全部占位符（去重，按出现顺序） */
export function parsePlaceholders(text: string): Placeholder[] {
  const out: Placeholder[] = []
  const seen = new Set<string>()
  for (const m of String(text ?? '').matchAll(PLACEHOLDER_RE)) {
    if (seen.has(m[0])) continue
    seen.add(m[0])
    out.push({ raw: m[0], kind: m[1] as PlaceholderKind, scope: m[2], name: m[3] })
  }
  return out
}

/** 任意值（对象 / 数组 / 字符串，字符串里嵌的 JSON 文本也算）里出现的全部占位符 */
export function collectPlaceholders(value: unknown): Placeholder[] {
  let text = ''
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  } catch {
    text = String(value)
  }
  return parsePlaceholders(text)
}

/** 占位符 → 真值；返回 undefined 表示解析不出来（这个占位符原样保留并记进 missing） */
export type Resolver = (p: Placeholder) => string | undefined

export interface SubstituteResult<T> {
  value: T
  /** 没解析出来的占位符原文 */
  missing: string[]
  /** 这次替换进去的真值（调用方登记到回扫表） */
  used: { placeholder: string; value: string }[]
}

/** 替换一段纯文本里的占位符 */
export function substituteText(text: string, resolve: Resolver): SubstituteResult<string> {
  const missing: string[] = []
  const used: { placeholder: string; value: string }[] = []
  const out = String(text ?? '').replace(PLACEHOLDER_RE, (raw, kind: PlaceholderKind, scope: string, name: string) => {
    const v = resolve({ raw, kind, scope, name })
    if (v === undefined) {
      if (!missing.includes(raw)) missing.push(raw)
      return raw
    }
    used.push({ placeholder: raw, value: v })
    return v
  })
  return { value: out, missing, used }
}

/**
 * 递归替换对象 / 数组 / 字符串里的占位符。
 * 字符串本身是一段 JSON 文本（如 http_request 的 body '{"token":"{{cookie:…}}"}'）时，先解析再替换再序列化，
 * 这样真值里的引号 / 反斜杠会被正确转义，不会把 JSON 弄坏。
 */
export function substituteDeep<T>(value: T, resolve: Resolver): SubstituteResult<T> {
  const missing: string[] = []
  const used: { placeholder: string; value: string }[] = []
  const merge = <U>(r: SubstituteResult<U>): U => {
    for (const m of r.missing) if (!missing.includes(m)) missing.push(m)
    used.push(...r.used)
    return r.value
  }
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (!PLACEHOLDER_RE.test(v)) {
        PLACEHOLDER_RE.lastIndex = 0
        return v
      }
      PLACEHOLDER_RE.lastIndex = 0
      const t = v.trim()
      if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
        try {
          const parsed = JSON.parse(v)
          if (parsed && typeof parsed === 'object') return JSON.stringify(walk(parsed))
        } catch {
          /* 不是合法 JSON，按纯文本替换 */
        }
      }
      return merge(substituteText(v, resolve))
    }
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x)
      return out
    }
    return v
  }
  return { value: walk(value) as T, missing, used }
}

/** 这些请求头的值不能给模型看：Cookie、Authorization、各种 token / 签名 / 密钥 / 会话 */
export const SENSITIVE_HEADER = /cookie|authorization|token|auth|sign|secret|session|api-?key|csrf|xsrf|credential|passw/i

export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER.test(name)
}

export interface Secret {
  value: string
  placeholder: string
}

/** vault_export_file 的输出路径：扩展名前插 .resolved（a/b.yml → a/b.resolved.yml），没有扩展名就直接加后缀 */
export function resolvedPath(path: string): string {
  const m = /^(.*?)(\.[A-Za-z0-9]{1,10})$/.exec(path)
  if (m && !/[\\/]$/.test(m[1])) return `${m[1]}.resolved${m[2]}`
  return `${path}.resolved`
}

/**
 * 把文本里出现的已知真值换回占位符（工具结果 / 日志 / 会话记录的最后一道闸）。
 * 太短的值（< 6 位）不扫，免得把普通数字误伤；长的先换；URL 编码过的变体也换。
 */
export function scrubText(text: string, secrets: Iterable<Secret>): string {
  let out = String(text ?? '')
  if (!out) return out
  const list = [...secrets].filter((s) => s.value && s.value.length >= 6)
  list.sort((a, b) => b.value.length - a.value.length)
  for (const s of list) {
    if (out.includes(s.value)) out = out.split(s.value).join(s.placeholder)
    let enc = ''
    try {
      enc = encodeURIComponent(s.value)
    } catch {
      enc = ''
    }
    if (enc && enc !== s.value && out.includes(enc)) out = out.split(enc).join(s.placeholder)
  }
  return out
}
