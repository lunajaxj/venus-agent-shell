/**
 * mitm_import（Electron 侧）：把 mitmproxy 抓到的（用户自己手机 / 其它设备的）流量导入成和浏览器抓包同结构的记录，
 * 之后 browser_requests / browser_request_detail / request_diff / api_doc / browser_ws_frames 通用，来源标「mitm」。
 * 支持：mitmproxy 流文件（mitmdump -w 保存的 tnetstring）、HAR、mitmweb 的 /flows 地址（JSON，正文另取）。
 */
import * as browser from './browser'
import { parseAny, parseMitmwebFlows, type ImportedRequest } from './mitmCore'

function summarize(records: ImportedRequest[], format: string, label: string, added: number, total: number): string {
  const hosts = new Map<string, number>()
  for (const r of records) {
    try {
      const h = new URL(r.url).host
      hosts.set(h, (hosts.get(h) ?? 0) + 1)
    } catch {
      /* 忽略 */
    }
  }
  const top = [...hosts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
  const ws = records.filter((r) => r.method === 'WS').length
  const sample = records
    .slice(-12)
    .map((r) => `  ${new Date(r.time).toLocaleTimeString('zh-CN', { hour12: false })} ${r.method} ${r.status ?? '-'} ${r.url.slice(0, 120)}${r.setCookies?.length ? `（种了 ${r.setCookies.length} 个 cookie）` : ''}`)
    .join('\n')
  return `[mitm 导入] 来源 ${label}（${format}）：解析到 ${records.length} 条，新加入 ${added} 条，当前 mitm 记录共 ${total} 条${ws ? `，其中 WebSocket ${ws} 个` : ''}。\n按域名：${top.map(([h, n]) => `${h} ${n}`).join('、') || '无'}\n最近几条：\n${sample || '  （无）'}\n这些记录已并入 browser_requests（标签 mitm）：browser_requests(filter=…) 列、browser_request_detail / request_diff 看细节和差异、api_doc 整理成文档、browser_ws_frames 看 WS 帧。只用于你自己设备和账号的流量。`
}

export async function importBuffer(buf: Buffer, label: string): Promise<string> {
  const { format, records } = parseAny(buf)
  if (format === 'unknown') return `[mitm 导入] 认不出 ${label} 的格式：支持 mitmproxy 流文件（mitmdump -w / mitmproxy 里 w 保存的）、HAR（mitmproxy ≥ 10 的 --set hardump=xx.har，或 mitmweb 导出）、mitmweb /flows 的 JSON。`
  if (!records.length) return `[mitm 导入] ${label} 里没有 HTTP 流。`
  const r = browser.importMitm(records)
  return summarize(records, format, label, r.added, r.total)
}

/** mitmweb：GET <base>/flows 取元数据，再逐条取最近 100 条的响应正文 */
export async function importMitmweb(base: string): Promise<string> {
  const root = base.replace(/\/+$/, '').replace(/\/flows$/, '')
  let json: unknown
  try {
    const r = await fetch(`${root}/flows`, { signal: AbortSignal.timeout(10_000) })
    if (!r.ok) return `[mitm 导入] ${root}/flows 返回 HTTP ${r.status}（mitmweb 要用 --web-host 0.0.0.0 监听，默认端口 8081；设置里填 http://<手机或电脑>:8081）`
    json = await r.json()
  } catch (e: any) {
    return `[mitm 导入] 连不上 ${root}/flows：${String(e?.message ?? e).slice(0, 160)}`
  }
  const records = parseMitmwebFlows(json)
  if (!records.length) return `[mitm 导入] ${root} 上还没有流量（手机的代理指到 mitmproxy 后操作一下 App）。`
  const recent = records.slice(-100)
  await Promise.all(
    recent.map(async (rec) => {
      if (!rec.status) return
      try {
        const r = await fetch(`${root}/flows/${rec.id.replace(/^mitm-/, '')}/response/content.data`, { signal: AbortSignal.timeout(8000) })
        if (!r.ok) return
        const buf = Buffer.from(await r.arrayBuffer())
        const mime = rec.mime || ''
        rec.body = /json|text|xml|javascript|x-www-form|html|csv/i.test(mime) || buf.length < 2 ? buf.toString('utf-8').slice(0, 200_000) : `<二进制 ${buf.length} 字节${mime ? `，${mime}` : ''}>`
      } catch {
        /* 单条拿不到就算了 */
      }
    })
  )
  const r = browser.importMitm(records)
  return summarize(records, 'mitmweb', root, r.added, r.total)
}
