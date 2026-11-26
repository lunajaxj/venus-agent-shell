/**
 * 凭据保险箱（Electron 侧）：占位符 ↔ 真值。
 *  - 真值来源：内嵌浏览器会话的 cookie（{{cookie:域:名}}）、抓到的请求的请求头（{{header:请求id:名}}）。
 *  - substitute()：http_request / api_* 发请求前、run_code 的代码发往 Spark 前，把参数里的占位符换成真值。
 *  - scrub()：工具结果写进会话 / 日志前，把已知真值（会话里所有 cookie 的值 + 替换过、展示过的头）换回占位符。
 * 纯逻辑在 vaultCore.ts。
 */
import { session } from 'electron'
import { PARTITION, findRequest } from './browser'
import { collectPlaceholders, cookiePlaceholder, headerPlaceholder, scrubText, substituteDeep, type Placeholder, type Secret, type SubstituteResult } from './vaultCore'

/** 展示 / 替换过的占位符 → 真值（回扫用；只在内存里，不落盘） */
const registry = new Map<string, string>()

export function remember(placeholder: string, value: string): void {
  if (value && value.length >= 6) registry.set(placeholder, value)
}

function normDomain(d: string | undefined): string {
  return (d || '').replace(/^\./, '').toLowerCase()
}

async function cookieValue(domain: string, name: string): Promise<string | undefined> {
  const ses = session.fromPartition(PARTITION)
  const d = normDomain(domain)
  let list = await ses.cookies.get({ name })
  list = list.filter((c) => {
    const cd = normDomain(c.domain)
    return cd === d || d.endsWith('.' + cd) || cd.endsWith('.' + d)
  })
  // 域完全一致的优先，其次最近过期的（通常是最新种下的）
  list.sort((a, b) => Number(normDomain(b.domain) === d) - Number(normDomain(a.domain) === d) || (b.expirationDate ?? 0) - (a.expirationDate ?? 0))
  return list[0]?.value
}

function headerValue(requestId: string, name: string): string | undefined {
  const r = findRequest(requestId)
  if (!r?.reqHeaders) return undefined
  const key = Object.keys(r.reqHeaders).find((k) => k.toLowerCase() === name.toLowerCase())
  return key ? r.reqHeaders[key] : undefined
}

/** 把 value（参数对象 / 字符串）里的占位符换成真值；解析不出的保留并列在 missing */
export async function substitute<T>(value: T): Promise<SubstituteResult<T>> {
  const ps = collectPlaceholders(value)
  if (!ps.length) return { value, missing: [], used: [] }
  const table = new Map<string, string>()
  for (const p of ps) {
    let v: string | undefined
    try {
      v = p.kind === 'cookie' ? await cookieValue(p.scope, p.name) : headerValue(p.scope, p.name)
    } catch {
      v = undefined
    }
    if (v !== undefined) table.set(p.raw, v)
  }
  const r = substituteDeep(value, (p: Placeholder) => table.get(p.raw))
  for (const u of r.used) remember(u.placeholder, u.value)
  return r
}

/** 解析不出的占位符给模型的说明 */
export function missingText(missing: string[]): string {
  return `[占位符无法解析] ${missing.join('、')}。cookie 占位符要用 browser_cookies 列出来的域和名字（登录态可能已失效，先在右侧浏览器里刷新 / 重新登录）；header 占位符要用 browser_request_detail 显示的那条请求的 id 和头名字（请求记录在页面重新加载后会清掉，重新抓一次）。`
}

/** 所有已知真值：登记表 + 浏览器会话里全部 cookie（≥ 8 位的） */
async function secrets(): Promise<Secret[]> {
  const out: Secret[] = [...registry].map(([placeholder, value]) => ({ value, placeholder }))
  try {
    const all = await session.fromPartition(PARTITION).cookies.get({})
    for (const c of all) if (c.value && c.value.length >= 8) out.push({ value: c.value, placeholder: cookiePlaceholder(c.domain || '', c.name) })
  } catch {
    /* 会话还没建 */
  }
  return out
}

/** 工具结果 / 日志里的真值换回占位符 */
export async function scrub(text: string): Promise<string> {
  if (!text) return text
  try {
    return scrubText(text, await secrets())
  } catch {
    return text
  }
}

/** browser_request_detail 显示请求头：敏感头换成占位符并登记真值 */
export function maskRequestHeaders(requestId: string, headers: Record<string, string> | undefined, isSensitive: (name: string) => boolean): Record<string, string> | undefined {
  if (!headers) return headers
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (isSensitive(k) && v) {
      const ph = headerPlaceholder(requestId, k)
      remember(ph, v)
      out[k] = ph
    } else out[k] = v
  }
  return out
}
