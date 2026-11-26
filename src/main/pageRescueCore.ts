/**
 * Spark 抓不到的网页（要执行 JS、403、超时）由 Venus 用自己的浏览器补读：这里是纯文本部分（挑出哪些网址要补读、
 * 把读到的正文写回工具结果），不依赖 Electron，tests/unit/pageRescue.test.ts 直接测。读网页本身在 pageRescue.ts。
 */
import { BROWSER_MARK } from '../shared/searchParse'

/** 值得用浏览器再试的失败：要 JS / 登录、被拒、限流、服务端错误、超时、连接问题。404、不是文本（PDF、图片）的不试 */
const RESCUABLE = /没有可读正文|HTTP (40[13]|419|429|5\d\d)|Timeout|ClientConnector|ServerDisconnected|ClientPayload|ClientOSError|SSL|Connection/i
const SKIP_URL = /\.(pdf|zip|rar|7z|exe|msi|dmg|apk|mp4|mp3|jpg|jpeg|png|gif|webp)(\?|$)/i
const CREDIT_TAIL = /\n*\[(?:Serper [^\]\n]+|本月 Serper 额度已用 \d+ 次)\]\s*$/

function splitTail(text: string): [string, string] {
  const m = text.match(CREDIT_TAIL)
  return m ? [text.slice(0, m.index), text.slice(m.index)] : [text, '']
}

/** YouTube 视频页：Spark 只能拿到一个空壳，一律交给 Venus 的浏览器读（标题、简介、字幕全文） */
export const YT_RE = /^https?:\/\/(www\.|m\.)?(youtube\.com\/(watch\?|shorts\/|live\/)|youtu\.be\/)/i

/** 一块结果里的网址、是否失败、失败原因（web_search：第二行是网址；fetch_pages：失败时第一行是网址，成功时第二行是网址） */
function blockInfo(tool: string, b: string): { url: string; failed: boolean; err: string } | null {
  const lines = b.replace(/^\n+/, '').split('\n')
  if (tool === 'web_search') {
    const f = b.match(/（抓取失败：([\s\S]*?)）\s*$/)
    return { url: (lines[1] ?? '').trim(), failed: !!f, err: f ? f[1] : '' }
  }
  if (tool === 'fetch_pages') {
    const head = (lines[0] ?? '').replace(/^【\d+】/, '').trim()
    if (/^https?:\/\//i.test(head) && /^抓取失败：/.test(lines[1] ?? '')) return { url: head, failed: true, err: lines[1] }
    return { url: (lines[1] ?? '').trim(), failed: false, err: '' }
  }
  return null
}

/** 要补读的网址（按结果顺序，最多 max 个）：值得重试的失败网页，加上所有 YouTube 视频页 */
export function failedUrls(tool: string, text: string, max = 6): string[] {
  const [body] = splitTail(text)
  const out: string[] = []
  for (const b of body.split(/\n(?=【\d+】)/).slice(1)) {
    const info = blockInfo(tool, b)
    if (!info) return []
    const { url, failed, err } = info
    if (!/^https?:\/\//i.test(url) || out.includes(url)) continue
    const yt = YT_RE.test(url) && (failed || tool === 'fetch_pages' || /\n正文：/.test(b))
    if (yt || (failed && !SKIP_URL.test(url) && RESCUABLE.test(err))) out.push(url)
    if (out.length >= max) break
  }
  return out
}

function clip(t: string, n: number): string {
  const s = t.trim()
  return s.length > n ? `${s.slice(0, n)}…（全文 ${s.length} 字，已截断）` : s
}

/** 补读结果：limit = 这一页最多保留多少字（YouTube 字幕比普通网页给得多） */
export interface Rescued {
  title: string
  text: string
  limit?: number
  /** 被拦（验证页 / 登录墙）：不写正文，把这句提示接在"抓取失败"后面，让模型转告用户怎么办 */
  blocked?: string
}

/** 把补读到的正文写回结果（失败的换成正文；YouTube 原有的空壳正文也换掉）；web_search 开头的"已抓取其中 N 个网页正文"同步加上 */
export function applyRescued(tool: string, text: string, got: Map<string, Rescued>, pageChars: number): string {
  if (!got.size) return text
  const [body, tail] = splitTail(text)
  const blocks = body.split(/\n(?=【\d+】)/)
  let n = 0
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i]
    const info = blockInfo(tool, b)
    const page = info && got.get(info.url)
    if (!info || !page) continue
    if (page.blocked) {
      if (!info.failed) continue
      blocks[i] = tool === 'web_search'
        ? b.replace(/（抓取失败：([\s\S]*?)）(\s*)$/, (_m, why: string, sp: string) => `（抓取失败：${why}；${page.blocked}）${sp}`)
        : b.replace(/^(\n*【\d+】\S+\n抓取失败：)(.*)$/m, (_m, pre: string, why: string) => `${pre}${why}；${page.blocked}`)
      continue
    }
    const lead = b.match(/^\n*/)?.[0] ?? ''
    const trail = b.match(/\s*$/)?.[0] ?? ''
    const body2 = BROWSER_MARK + clip(page.text, page.limit ?? pageChars)
    if (tool === 'web_search') {
      if (info.failed) blocks[i] = b.replace(/（抓取失败：[\s\S]*?）(\s*)$/, (_m, sp: string) => `正文：${body2}${sp}`)
      else if (/\n正文：/.test(b)) blocks[i] = b.slice(0, b.indexOf('\n正文：')) + `\n正文：${body2}${trail}`
      else continue
      if (info.failed) n++
    } else {
      const idx = b.slice(lead.length).match(/^【\d+】/)?.[0] ?? ''
      blocks[i] = `${lead}${idx}${page.title || ''}\n${info.url}\n${body2}${trail}`
      if (info.failed) n++
    }
  }
  let out = blocks.join('\n')
  if (n && tool === 'web_search') {
    out = out.replace(/已抓取其中 (\d+) 个网页正文/, (_m, k: string) => `已抓取其中 ${Number(k) + n} 个网页正文（其中 ${n} 个是 Venus 用浏览器补读的）`)
  }
  return out + tail
}

/**
 * web_search / fetch_pages 的结果太长时（几十篇正文 + 浏览器补读的），不能像别的工具那样从尾部一刀切：
 * 后面几十条结果的标题、链接和末尾的额度行会整段丢掉。这里按比例把每篇"正文"压短，条目和额度行全部保留。
 */
export function fitSearchResult(tool: string, text: string, limit = 58_000): string {
  if (text.length <= limit || (tool !== 'web_search' && tool !== 'fetch_pages')) return text
  const [body, tail] = splitTail(text)
  const blocks = body.split(/\n(?=【\d+】)/)
  // 每块拆成"固定部分"和"正文"：web_search 的正文在「正文：」之后；fetch_pages 的正文是第三行起
  const parts = blocks.map((b, i) => {
    if (i === 0) return { fixed: b, page: '', pre: '' }
    if (tool === 'web_search') {
      const k = b.indexOf('\n正文：')
      if (k < 0) return { fixed: b, page: '', pre: '' }
      return { fixed: b.slice(0, k + 4), page: b.slice(k + 4), pre: '' }
    }
    const lines = b.replace(/^\n+/, '').split('\n')
    const lead = b.slice(0, b.length - b.replace(/^\n+/, '').length)
    if (lines.length < 3 || /^抓取失败：/.test(lines[1] ?? '')) return { fixed: b, page: '', pre: '' }
    return { fixed: lead + lines.slice(0, 2).join('\n') + '\n', page: lines.slice(2).join('\n'), pre: '' }
  })
  const fixed = parts.reduce((n, p) => n + p.fixed.length + 1, 0) + tail.length
  const pages = parts.filter((p) => p.page)
  if (!pages.length) return text.slice(0, limit) + `\n…（结果过长，已截断 ${text.length - limit} 字）`
  // 平均分配剩下的篇幅（短的正文用不完的份额再分给长的）
  let budget = Math.max(pages.length * 200, limit - fixed - pages.length * 30)
  const sorted = [...pages].sort((a, b) => a.page.length - b.page.length)
  let left = sorted.length
  for (const p of sorted) {
    const share = Math.floor(budget / left)
    const marker = BROWSER_MARK && p.page.startsWith(BROWSER_MARK) ? BROWSER_MARK : ''
    const raw = p.page.slice(marker.length).replace(/…（全文 \d+ 字，已截断）\s*$/, '')
    const total = Number(p.page.match(/…（全文 (\d+) 字，已截断）\s*$/)?.[1] ?? raw.trim().length)
    if (p.page.length > share) p.page = marker + raw.slice(0, Math.max(150, share - marker.length - 20)).trimEnd() + `…（全文 ${total} 字，已截断）`
    budget -= p.page.length
    left--
  }
  return parts.map((p) => p.fixed + p.page).join('\n') + tail
}
