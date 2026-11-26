/**
 * 解析 Spark 上 luna-mcp 的 web_search / fetch_pages / image_search 返回的文本（格式见 mcp-tools/luna_tools/web_search.py
 * 的 format_results 和 server.py），给 Venus 的搜索卡片用。纯函数，tests/unit/searchParse.test.ts 直接测。
 * 文本格式变了也不会报错：认不出的部分就是空的，卡片退回普通工具卡片的样子。
 */

export interface SearchItem {
  index: number
  title: string
  /** 标题后括号里的标签：日期、"2 组关键词都搜到" */
  tags: string
  url: string
  /** 哪些引擎搜到了这一条（主引擎在前） */
  engines: string[]
  snippet: string
  /** 网页正文：ok = 读到了；fail = 抓取失败；none = 没去抓 */
  page: 'ok' | 'fail' | 'none'
  pageChars?: number
  pageError?: string
  /** 正文是 Venus 用自己的浏览器补读的（Spark 抓不到的网页） */
  viaBrowser?: boolean
  /** 图片搜索：原图地址、缩略图、尺寸 */
  image?: string
  thumb?: string
  size?: string
}

export interface CreditInfo {
  balance?: number
  expires?: string
  usedMonth?: number
}

export interface SearchParsed {
  kind: 'search' | 'fetch' | 'image'
  queries: { q: string; n: number }[]
  items: SearchItem[]
  /** 按主引擎统计：[["Google", 12], ["DuckDuckGo", 3]] */
  engineCounts: [string, number][]
  /** 付费接口出错（这次只用了免费引擎） */
  apiError?: string
  /** 本月 Serper 已用额度 */
  serperUsed?: number
  /** Serper 余额 / 到期日 / 本月已用（结果末尾的额度行） */
  credit?: CreditInfo
  /** 额度快用完 / 快到期的提醒 */
  creditWarn?: string
  /** 图片搜索用的是哪个来源（Google 图片 / 免费图片引擎） */
  imageSource?: string
  pagesRead: number
}

/** Venus 自己用浏览器补读的正文开头带这个标记（main/pageRescue 写入）；手机版后台（luna_tools/mobile.py）写的是〔浏览器读取〕 */
export const BROWSER_MARK = '〔Venus 浏览器读取〕'
const MARK_RE = /^〔(?:Venus )?浏览器读取〕/

export function domainOf(url: string): string {
  return url.replace(/^https?:\/\//i, '').split(/[/?#]/)[0].replace(/^www\./i, '')
}

const CREDIT_RE = /\n*\[Serper ([^\]\n]+)\]\s*$/
const OLD_USAGE_RE = /\n*\[本月 Serper 额度已用 (\d+) 次\]\s*$/

/** 末尾的额度行：新格式 [Serper 余额 N 次 · YYYY-MM-DD 到期 · 本月已用 M 次]，旧格式 [本月 Serper 额度已用 M 次] */
export function parseCredit(text: string): { body: string; credit?: CreditInfo; warn?: string } {
  const warn = text.match(/（额度提醒：(.+?)。请在回答末尾/)?.[1]
  const old = text.match(OLD_USAGE_RE)
  if (old) return { body: text.replace(OLD_USAGE_RE, ''), credit: { usedMonth: Number(old[1]) }, warn }
  const m = text.match(CREDIT_RE)
  if (!m) return { body: text, warn }
  const c: CreditInfo = {}
  const bal = m[1].match(/余额 (\d+) 次/)
  const exp = m[1].match(/(\d{4}-\d{2}-\d{2}) 到期/)
  const used = m[1].match(/本月已用 (\d+) 次/)
  if (bal) c.balance = Number(bal[1])
  if (exp) c.expires = exp[1]
  if (used) c.usedMonth = Number(used[1])
  return { body: text.replace(CREDIT_RE, ''), credit: c, warn }
}

function parseSearch(text: string): SearchParsed {
  const { body, credit, warn } = parseCredit(text)
  const blocks = body.split(/\n(?=【\d+】)/)
  const head = blocks[0] ?? ''
  const queries: { q: string; n: number }[] = []
  for (const m of head.matchAll(/^- 「(.+)」(\d+) 条/gm)) queries.push({ q: m[1], n: Number(m[2]) })
  if (!queries.length) {
    const m = head.match(/「(.+)」共 (\d+) 条结果/)
    if (m) queries.push({ q: m[1], n: Number(m[2]) })
  }
  const api = head.match(/（搜索接口出错，这次只用了免费引擎：(.+?)。请把/)
  const items: SearchItem[] = []
  for (const b of blocks.slice(1)) {
    const lines = b.replace(/^\n+/, '').split('\n')
    const first = lines[0].match(/^【(\d+)】(.*?)(?:（([^（）]*)）)?$/)
    if (!first) continue
    const url = (lines[1] ?? '').trim()
    if (!/^https?:\/\//i.test(url)) continue
    const rest = lines.slice(2).join('\n')
    const eng = rest.match(/^引擎：(.*)$/m)
    const snip = rest.match(/^摘要：(.*)$/m)
    const pageAt = rest.startsWith('正文：') ? 0 : rest.indexOf('\n正文：')
    const fail = rest.match(/（抓取失败：([\s\S]*?)）\s*$/)
    let page: SearchItem['page'] = 'none'
    let pageChars: number | undefined
    let viaBrowser = false
    if (pageAt >= 0) {
      page = 'ok'
      const pageText = rest.slice(rest.indexOf('正文：', pageAt) + 3)
      viaBrowser = MARK_RE.test(pageText)
      const full = pageText.match(/…（全文 (\d+) 字，已截断）\s*$/)
      pageChars = full ? Number(full[1]) : pageText.replace(MARK_RE, '').trim().length
    } else if (fail) page = 'fail'
    items.push({
      index: Number(first[1]),
      title: first[2].trim() || domainOf(url),
      tags: first[3] ?? '',
      url,
      engines: eng ? eng[1].split('、').map((x) => x.trim()).filter((x) => x && x !== '未知') : [],
      snippet: snip ? snip[1].trim() : '',
      page,
      pageChars,
      pageError: fail ? fail[1].trim() : undefined,
      viaBrowser: viaBrowser || undefined
    })
  }
  const counts = new Map<string, number>()
  const from = head.match(/^结果来自：(.*)$/m)
  if (from) {
    for (const part of from[1].split('、')) {
      const m = part.match(/^(.*?)\s*(\d+) 条$/)
      if (m) counts.set(m[1].trim(), Number(m[2]))
    }
  } else {
    for (const it of items) if (it.engines[0]) counts.set(it.engines[0], (counts.get(it.engines[0]) ?? 0) + 1)
  }
  return {
    kind: 'search',
    queries,
    items,
    engineCounts: [...counts.entries()].sort((a, b) => b[1] - a[1]),
    apiError: api ? api[1] : undefined,
    serperUsed: credit?.usedMonth,
    credit,
    creditWarn: warn,
    pagesRead: items.filter((i) => i.page === 'ok').length
  }
}

function parseFetch(raw: string): SearchParsed {
  const text = parseCredit(raw).body
  const items: SearchItem[] = []
  for (const b of text.split(/\n(?=【\d+】)/).slice(1)) {
    const lines = b.replace(/^\n+/, '').split('\n')
    const first = lines[0].match(/^【(\d+)】(.*)$/)
    if (!first) continue
    // 失败：【i】url\n抓取失败：…；成功：【i】标题\nurl\n正文…
    if (/^https?:\/\//i.test(first[2].trim()) && /^抓取失败：/.test(lines[1] ?? '')) {
      const url = first[2].trim()
      items.push({ index: Number(first[1]), title: domainOf(url), tags: '', url, engines: [], snippet: '', page: 'fail', pageError: (lines[1] ?? '').replace(/^抓取失败：/, '') })
      continue
    }
    const url = (lines[1] ?? '').trim()
    if (!/^https?:\/\//i.test(url)) continue
    const pageText = lines.slice(2).join('\n')
    const full = pageText.match(/…（全文 (\d+) 字，已截断）\s*$/)
    items.push({
      index: Number(first[1]),
      title: first[2].trim() || domainOf(url),
      tags: '',
      url,
      engines: [],
      snippet: '',
      page: 'ok',
      pageChars: full ? Number(full[1]) : pageText.replace(MARK_RE, '').trim().length,
      viaBrowser: MARK_RE.test(pageText) || undefined
    })
  }
  return { kind: 'fetch', queries: [], items, engineCounts: [], pagesRead: items.filter((i) => i.page === 'ok').length }
}

function parseImages(raw: string): SearchParsed {
  const { body, credit, warn } = parseCredit(raw)
  const blocks = body.split(/\n(?=【\d+】)/)
  const q = (blocks[0] ?? '').match(/「(.+)」共 (\d+) 张（(.+?)）/)
  const items: SearchItem[] = []
  for (const b of blocks.slice(1)) {
    const first = b.replace(/^\n+/, '').split('\n')[0].match(/^【(\d+)】(.*)$/)
    const img = b.match(/^图片：(\S+)（(.+?)）$/m)
    if (!first || !img) continue
    const page = b.match(/^来源网页：(\S*)$/m)?.[1] ?? ''
    items.push({
      index: Number(first[1]),
      title: first[2].trim(),
      tags: '',
      url: page || img[1],
      engines: [],
      snippet: '',
      page: 'none',
      image: img[1],
      size: img[2],
      thumb: b.match(/^缩略图：(\S+)$/m)?.[1] ?? img[1]
    })
  }
  return { kind: 'image', queries: q ? [{ q: q[1], n: Number(q[2]) }] : [], items, engineCounts: [], imageSource: q?.[3], serperUsed: credit?.usedMonth, credit, creditWarn: warn, pagesRead: 0 }
}

/** 认不出（不是这几个工具、或者是出错信息）返回 null */
export function parseSearchResult(tool: string, text: string | undefined): SearchParsed | null {
  if (!text) return null
  if (tool === 'web_search' && text.startsWith('[联网搜索·')) return parseSearch(text)
  if (tool === 'fetch_pages' && text.startsWith('[抓取 ')) return parseFetch(text)
  if (tool === 'image_search' && text.startsWith('[图片搜索] ') && /\n【1】/.test(text)) return parseImages(text)
  return null
}
