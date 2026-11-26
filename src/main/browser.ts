/**
 * 右侧内嵌浏览器：每个标签一个 WebContentsView，只有当前标签挂在窗口上。
 * 位置由渲染层占位元素的矩形决定（渲染层用 ResizeObserver 上报）。
 * 关闭任意标签（包括最后一个）都只是移除视图并销毁其 webContents，不影响主窗口。
 */
import { app, BrowserWindow, session, webContents, WebContentsView, type WebContents } from 'electron'
import { existsSync, mkdirSync } from 'fs'
import { join, parse } from 'path'
import { attachContextMenu } from './contextMenu'
import type { BrowserState, Rect } from '@shared/types'
import { getSettings } from './settings'
import * as agentLog from './agentLog'
import { emptyWs, pushFrame, type WsInfo } from './wsCore'
import type { ImportedRequest } from './mitmCore'

/** 内嵌浏览器的会话（代理、登录态 cookie）；LoRA 安装也用它访问 Civitai */
export const PARTITION = 'persist:venus-browser'

interface Tab {
  id: string
  view: WebContentsView
  /** 这个标签属于哪个会话（每个会话各有各的浏览器标签） */
  session: string
}

export interface NetRequest {
  id: string
  method: string
  url: string
  type: string
  status?: number
  mime?: string
  time: number
  postData?: string
  /** 请求头（逆向签名 / token 用） */
  reqHeaders?: Record<string, string>
  /** 响应头（CDP 的 responseReceived 不含 Set-Cookie，见 setCookies） */
  respHeaders?: Record<string, string>
  /** 这个响应种下的 cookie 名字（来自 Network.responseReceivedExtraInfo 的 set-cookie；值不存，显示时打码） */
  setCookies?: string[]
  /** 记录来自哪个阶段：弹窗子窗口转成标签页时合并进来的记为「弹窗阶段」 */
  phase?: string
  /** WebSocket 连接（method 记为 WS）：帧、收发计数、是否已关闭 */
  ws?: WsInfo
  /** 导入的记录（mitm）自带的响应体：没有 webContents 可取，直接存 */
  storedBody?: string
}

/** mitmproxy 导入的流量：不属于任何标签，统一挂在这个伪页面下 */
export const MITM_WC = -1
export const MITM_TAB = 'mitm（自己设备的流量）'
const mitmBuffer: NetRequest[] = []
const mitmIds = new Set<string>()

/** 导入 mitmproxy 的记录；重复 id 跳过 */
export function importMitm(records: ImportedRequest[]): { added: number; total: number } {
  let added = 0
  for (const r of records) {
    if (mitmIds.has(r.id)) continue
    mitmIds.add(r.id)
    const rec: NetRequest = { id: r.id, method: r.method, url: r.url, type: r.type, time: r.time, status: r.status, mime: r.mime, reqHeaders: r.reqHeaders, respHeaders: r.respHeaders, postData: r.postData, setCookies: r.setCookies, storedBody: r.body, phase: 'mitm' }
    if (r.wsFrames?.length) {
      rec.ws = emptyWs()
      for (const f of r.wsFrames) pushFrame(rec.ws, f.dir, f.opcode, f.data, f.time)
    }
    mitmBuffer.push(rec)
    added++
  }
  mitmBuffer.sort((a, b) => a.time - b.time)
  if (mitmBuffer.length > 5000) {
    const drop = mitmBuffer.splice(0, mitmBuffer.length - 5000)
    for (const d of drop) mitmIds.delete(d.id)
  }
  return { added, total: mitmBuffer.length }
}

export function clearMitm(): number {
  const n = mitmBuffer.length
  mitmBuffer.length = 0
  mitmIds.clear()
  return n
}

/** tab 关键字不给、或匹配 mitm 伪页面名时，mitm 记录参与查询 */
function mitmIncluded(tab?: string): boolean {
  if (!mitmBuffer.length) return false
  if (!tab) return true
  return MITM_TAB.toLowerCase().includes(tab.toLowerCase()) || /mitm|手机|移动/i.test(tab)
}

/** 每个 webContents（标签页或弹窗子窗口）的抓包缓冲，按 wc.id 存；最近聚焦的 wc.id */
const reqBuffers = new Map<number, NetRequest[]>()
const childWins = new Map<number, BrowserWindow>()
let lastFocusedId: number | null = null
/** 每个 webContents 最近一次被用户聚焦 / 切到前台的时间（agent 找不到自己会话的标签时，接管最近看的那个） */
const focusAt = new Map<number, number>()
function touchFocus(id: number): void {
  focusAt.set(id, Date.now())
}
/** 会话 → 它刚弹出、还没转成标签页的子窗口：agent 的后续操作针对它（否则 window.open 出来的页面它看不见） */
const pendingChild = new Map<string, number>()
/** focusedWc() 接管了别的标签 / 子窗口、或一个都没找到时的说明，由工具层取走拼进结果 */
let takeoverNote = ''
export function takeNote(): string {
  const n = takeoverNote
  takeoverNote = ''
  return n
}

/** 给任意 webContents（标签页 / 弹窗）挂上抓包 + 焦点追踪 + F12；标签页和子窗口共用 */
function trackWc(wc: WebContents): void {
  const id = wc.id // 提前存下，销毁后再访问 wc.id 会抛 "Object has been destroyed"
  const buf: NetRequest[] = []
  reqBuffers.set(id, buf)
  try {
    wc.debugger.attach('1.3')
    wc.debugger.sendCommand('Network.enable')
    wc.debugger.on('message', (_e, method, params: any) => {
      if (method === 'Network.requestWillBeSent') {
        const r = params.request
        buf.push({ id: params.requestId, method: r.method, url: r.url, type: params.type || '', time: Date.now(), postData: typeof r.postData === 'string' ? r.postData.slice(0, 20000) : undefined, reqHeaders: r.headers && typeof r.headers === 'object' ? r.headers : undefined })
        if (buf.length > 400) buf.splice(0, buf.length - 400)
      } else if (method === 'Network.responseReceived') {
        const x = buf.find((q) => q.id === params.requestId)
        if (x) {
          x.status = params.response?.status
          x.mime = params.response?.mimeType
          if (params.response?.headers && typeof params.response.headers === 'object') x.respHeaders = params.response.headers
        }
      } else if (method === 'Network.webSocketCreated') {
        buf.push({ id: params.requestId, method: 'WS', url: String(params.url ?? ''), type: 'WebSocket', time: Date.now(), ws: emptyWs() })
        if (buf.length > 400) buf.splice(0, buf.length - 400)
      } else if (method === 'Network.webSocketWillSendHandshakeRequest') {
        const x = buf.find((q) => q.id === params.requestId)
        if (x && params.request?.headers && typeof params.request.headers === 'object') x.reqHeaders = params.request.headers
      } else if (method === 'Network.webSocketHandshakeResponseReceived') {
        const x = buf.find((q) => q.id === params.requestId)
        if (x) {
          x.status = params.response?.status
          if (params.response?.headers && typeof params.response.headers === 'object') x.respHeaders = params.response.headers
        }
      } else if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
        const x = buf.find((q) => q.id === params.requestId)
        if (x?.ws) pushFrame(x.ws, method === 'Network.webSocketFrameSent' ? 'out' : 'in', Number(params.response?.opcode ?? 1), String(params.response?.payloadData ?? ''))
      } else if (method === 'Network.webSocketClosed') {
        const x = buf.find((q) => q.id === params.requestId)
        if (x?.ws) x.ws.closed = true
      } else if (method === 'Network.responseReceivedExtraInfo') {
        // 真正的响应头在这里（含 Set-Cookie，多个用换行分隔）；只记 cookie 名字
        const x = buf.find((q) => q.id === params.requestId)
        const h = params.headers && typeof params.headers === 'object' ? (params.headers as Record<string, string>) : null
        if (x && h) {
          const key = Object.keys(h).find((k) => k.toLowerCase() === 'set-cookie')
          if (key && h[key]) {
            const names = String(h[key])
              .split(/\r?\n/)
              .map((c) => c.split(';')[0].split('=')[0].trim())
              .filter(Boolean)
            if (names.length) x.setCookies = [...new Set([...(x.setCookies ?? []), ...names])]
          }
          if (x.status == null && typeof params.statusCode === 'number') x.status = params.statusCode
        }
      }
    })
    wc.debugger.on('detach', () => undefined)
  } catch {
    /* 已附加 / 不支持 */
  }
  wc.on('focus', () => {
    lastFocusedId = id
    touchFocus(id)
  })
  wc.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12' && !wc.isDestroyed()) wc.toggleDevTools()
  })
  wc.once('destroyed', () => {
    reqBuffers.delete(id)
    focusAt.delete(id)
    if (lastFocusedId === id) lastFocusedId = null
  })
}

/**
 * 当前"正在看 / 操作"的 webContents。
 * 用户界面操作（toolSession 为空）：最近聚焦的弹窗子窗口优先，否则当前标签页。
 * agent 操作：先看它这个会话里刚弹出、还没转成标签页的子窗口（window.open 出来的页面，不看就等于没点）；
 * 再看它会话的活动标签；都没有就接管用户最近聚焦的标签 / 子窗口（任何会话的），并在 takeNote() 里说明。
 */
function focusedWc(): WebContents | null {
  if (toolSession == null) {
    if (lastFocusedId != null) {
      const child = childWins.get(lastFocusedId)
      if (child && !child.isDestroyed()) return child.webContents
    }
    const a = active()
    return a && !a.view.webContents.isDestroyed() ? a.view.webContents : null
  }
  const pc = pendingChild.get(toolSession)
  if (pc != null) {
    const child = childWins.get(pc)
    if (child && !child.isDestroyed() && !child.webContents.isDestroyed()) return child.webContents
    pendingChild.delete(toolSession)
  }
  const a = active()
  if (a && !a.view.webContents.isDestroyed()) return a.view.webContents
  return takeover(toolSession)
}

/** agent 的会话里没有标签：接管用户最近聚焦的标签页（划入这个会话）或弹窗子窗口；一个都没有就说明原因 */
function takeover(sess: string): WebContents | null {
  type Cand = { at: number; wc: WebContents; tab?: Tab; child?: BrowserWindow }
  const cands: Cand[] = []
  // 倒序放入：没有聚焦记录时，排序稳定，后开的排前面
  for (const t of [...tabs].reverse()) if (!t.view.webContents.isDestroyed()) cands.push({ at: focusAt.get(t.view.webContents.id) ?? 0, wc: t.view.webContents, tab: t })
  for (const [cid, w] of [...childWins].reverse()) if (!w.isDestroyed() && !w.webContents.isDestroyed()) cands.push({ at: focusAt.get(cid) ?? 0, wc: w.webContents, child: w })
  if (!cands.length) {
    takeoverNote = `[本机浏览器] 没有可操作的页面：当前会话没有标签页，其他会话也没有打开的标签页，也没有弹窗子窗口${visible ? '' : '（右侧浏览器面板当前是关着的）'}。用 browser_open 打开网址，或让用户在右侧浏览器面板里打开页面后再试。`
    return null
  }
  cands.sort((a, b) => b.at - a.at)
  const c = cands[0]
  const label = `《${c.wc.getTitle() || '无标题'}》 ${c.wc.getURL() || 'about:blank'}`
  if (c.tab) {
    const from = c.tab.session
    c.tab.session = sess
    if (activeBySession.get(from) === c.tab.id) {
      const next = tabs.find((t) => t.session === from)
      if (next) activeBySession.set(from, next.id)
      else activeBySession.delete(from)
    }
    activeBySession.set(sess, c.tab.id)
    if (currentSession === from || currentSession === sess) remountCurrent()
    emitState()
    takeoverNote = `[本机浏览器] 当前会话没有打开的标签页，已接管用户最近看的标签页${from === sess ? '' : '（原属另一个会话，已划入当前会话）'}：${label}。后续操作针对它。`
  } else {
    pendingChild.set(sess, c.wc.id)
    takeoverNote = `[本机浏览器] 当前会话没有打开的标签页，已接管用户最近看的弹窗子窗口：${label}。后续操作针对它。`
  }
  return c.wc
}

/** agent 当前操作的页面（video_watch 录网页里的视频用） */
export function toolWebContents(): WebContents | null {
  return focusedWc()
}

/** 按定位写法找一条请求（request_diff 等用）：关键字在 URL 里（或等于 requestId），method / status 限定，默认跳过 OPTIONS，按时间新→旧取第 nth 条 */
export function locateRequest(spec: { keyword: string; method?: string; status?: number; nth?: number }, tab?: string): { req: NetRequest; wcId: number; tab: string } | { error: string } {
  const all = sessionPages()
  const withMitm = mitmIncluded(tab)
  if (!all.length && !withMitm) return { error: '没有打开的页面' }
  const pages = tab ? sessionPages(tab) : all
  if (!pages.length && !withMitm) return { error: `没有 URL / 标题含"${tab}"的标签` }
  const k = spec.keyword.toLowerCase()
  const matches = (r: NetRequest): boolean => !k || r.id === spec.keyword || r.url.toLowerCase().includes(k)
  let cands = pages.flatMap((p) => (reqBuffers.get(p.wc.id) ?? []).filter(matches).map((r) => ({ req: r, wcId: p.wc.id, tab: p.label })))
  if (withMitm) cands.push(...mitmBuffer.filter(matches).map((r) => ({ req: r, wcId: MITM_WC, tab: MITM_TAB })))
  const total = cands.length
  if (spec.method) cands = cands.filter((c) => c.req.method.toUpperCase() === spec.method!.toUpperCase())
  else cands = cands.filter((c) => c.req.method.toUpperCase() !== 'OPTIONS')
  if (spec.status) cands = cands.filter((c) => c.req.status === spec.status)
  cands.sort((a, b) => b.req.time - a.req.time)
  const i = (spec.nth ?? 1) - 1
  const hit = cands[i]
  if (!hit) return { error: total ? `"${spec.keyword}" 匹配到 ${total} 条，但按 ${[spec.method && `method=${spec.method}`, spec.status && `status=${spec.status}`, spec.nth && `#${spec.nth}`].filter(Boolean).join(' ') || '跳过 OPTIONS'} 筛完只剩 ${cands.length} 条` : `本会话 ${pages.length} 个标签里没有 URL 含"${spec.keyword}"的请求（先 browser_requests 看看）` }
  return hit
}

/** 取某条请求的响应体（文本）；浏览器已释放就返回 undefined */
export async function bodyOf(wcId: number, req: NetRequest): Promise<string | undefined> {
  if (wcId === MITM_WC || req.storedBody !== undefined) return req.storedBody
  const wc = webContents.fromId(wcId)
  if (!wc || wc.isDestroyed()) return undefined
  try {
    const r = (await Promise.race([wc.debugger.sendCommand('Network.getResponseBody', { requestId: req.id }), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10_000))])) as { body: string; base64Encoded: boolean }
    return (r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf-8') : r.body).slice(0, 200_000)
  } catch {
    return undefined
  }
}

/** 本会话里 URL 含关键字的 WebSocket 连接（新→旧） */
export function wsConnections(keyword?: string, tab?: string): { req: NetRequest; tab: string }[] {
  const pages = sessionPages(tab)
  const k = (keyword || '').toLowerCase()
  const out: { req: NetRequest; tab: string }[] = []
  for (const p of pages) for (const r of reqBuffers.get(p.wc.id) ?? []) if (r.ws && (!k || r.url.toLowerCase().includes(k))) out.push({ req: r, tab: p.label })
  if (mitmIncluded(tab)) for (const r of mitmBuffer) if (r.ws && (!k || r.url.toLowerCase().includes(k))) out.push({ req: r, tab: MITM_TAB })
  out.sort((a, b) => b.req.time - a.req.time)
  return out
}

/** 按 CDP requestId 在所有标签 / 弹窗的缓冲里找一条请求（凭据占位符 {{header:<id>:<名>}} 解析用） */
export function findRequest(id: string): NetRequest | undefined {
  for (const buf of reqBuffers.values()) {
    const r = buf.find((x) => x.id === id)
    if (r) return r
  }
  return mitmBuffer.find((x) => x.id === id)
}

/** 标签的简称：标题（截 30 字）+ host，抓包结果里标明每条请求来自哪个标签 */
function labelOf(wc: WebContents): string {
  if (wc.isDestroyed()) return '已关闭'
  const title = (wc.getTitle() || '').replace(/\s+/g, ' ').trim().slice(0, 30)
  let host = ''
  try {
    host = new URL(wc.getURL()).host
  } catch {
    /* about:blank */
  }
  return title ? `${title}${host ? ` · ${host}` : ''}` : host || wc.getURL() || '空白页'
}

/**
 * 本会话的所有页面（标签 + 还没转成标签的弹窗），tab 给了就只留 URL / 标题含这个关键字的。
 * 先调一次 focusedWc()：会话里一个标签都没有时它会接管用户最近看的那个。
 */
function sessionPages(tab?: string): { wc: WebContents; label: string }[] {
  focusedWc()
  const sess = es()
  const out: { wc: WebContents; label: string }[] = []
  for (const t of tabs) if (t.session === sess && !t.view.webContents.isDestroyed()) out.push({ wc: t.view.webContents, label: labelOf(t.view.webContents) })
  const pc = pendingChild.get(sess)
  if (pc != null) {
    const child = childWins.get(pc)
    if (child && !child.isDestroyed() && !child.webContents.isDestroyed()) out.push({ wc: child.webContents, label: `弹窗 ${labelOf(child.webContents)}` })
  }
  if (tab) {
    const k = tab.toLowerCase()
    const sel = out.filter((x) => x.wc.getURL().toLowerCase().includes(k) || (x.wc.getTitle() || '').toLowerCase().includes(k))
    return sel
  }
  return out
}

export interface TabRequest extends NetRequest {
  tab: string
}

/**
 * 抓到的请求：默认汇总本会话所有标签（点「广告」弹出的新标签成了活动标签后，ERP 首页那条 oauth 请求仍在旧标签的缓冲里，不汇总就查不到），
 * 每条带上来自哪个标签；tab 给关键字只查某个标签。
 */
export function activeRequests(filter?: string, limit = 60, tab?: string): { scope: string; tabs: string[]; requests: TabRequest[] } | null {
  const all = sessionPages()
  const withMitm = mitmIncluded(tab)
  if (!all.length && !withMitm) return null
  const pages = tab ? sessionPages(tab) : all
  if (!pages.length && !withMitm) return { scope: `没有 URL / 标题含"${tab}"的标签`, tabs: all.map((p) => p.label), requests: [] }
  let list: TabRequest[] = pages.flatMap((p) => (reqBuffers.get(p.wc.id) ?? []).map((r) => ({ ...r, tab: p.label })))
  if (withMitm) list.push(...mitmBuffer.map((r) => ({ ...r, tab: MITM_TAB })))
  if (filter) {
    const f = filter.toLowerCase()
    list = list.filter((r) => r.url.toLowerCase().includes(f) || (r.type || '').toLowerCase() === f || r.method.toLowerCase() === f)
  }
  list.sort((a, b) => a.time - b.time)
  const labels = [...pages.map((p) => p.label), ...(withMitm ? [MITM_TAB] : [])]
  return { scope: labels.length === 1 ? labels[0] : `本会话 ${labels.length} 个来源`, tabs: labels, requests: list.slice(-limit) }
}

/** browser_request_detail 命中的一条（多条命中时在结果开头列出来，让模型知道还有哪些） */
export interface RequestHit {
  method: string
  status?: number
  time: number
  url: string
  tab: string
  mime?: string
}

/**
 * 取某条抓到的请求的响应体（逆向接口用）：在本会话所有标签里按 URL 关键字或 requestId 找。
 * 同一 URL 常有 OPTIONS 预检 + 真正的 GET/POST 两条，预检没有正文：默认跳过 OPTIONS（除非 method 明确要它），
 * 多条命中时优先"非 OPTIONS、2xx、收到了响应"的最近一条；method / status 可以进一步限定。
 */
export async function responseBody(match: string, tab?: string, method?: string, status?: number): Promise<{ ok: boolean; req?: NetRequest; tab?: string; hits: RequestHit[]; body?: string; base64?: boolean; error?: string; released?: boolean }> {
  const all = sessionPages()
  const withMitm = mitmIncluded(tab)
  if (!all.length && !withMitm) return { ok: false, hits: [], error: '没有打开的页面' }
  const pages = tab ? sessionPages(tab) : all
  if (!pages.length && !withMitm) return { ok: false, hits: [], error: `没有 URL / 标题含"${tab}"的标签；本会话的标签：${all.map((p) => p.label).join('、')}` }
  const m = String(match || '').toLowerCase()
  const wantMethod = method ? method.toUpperCase().trim() : ''
  type Cand = { req: NetRequest; wc?: WebContents; tab: string }
  let cands: Cand[] = []
  for (const p of pages) for (const r of reqBuffers.get(p.wc.id) ?? []) if (r.id === match || r.url.toLowerCase().includes(m)) cands.push({ req: r, wc: p.wc, tab: p.label })
  if (withMitm) for (const r of mitmBuffer) if (r.id === match || r.url.toLowerCase().includes(m)) cands.push({ req: r, tab: MITM_TAB })
  const hitsOf = (list: Cand[]): RequestHit[] => list.map((c) => ({ method: c.req.method, status: c.req.status, time: c.req.time, url: c.req.url, tab: c.tab, mime: c.req.mime }))
  const allHits = hitsOf(cands)
  if (wantMethod) cands = cands.filter((c) => c.req.method.toUpperCase() === wantMethod)
  else cands = cands.filter((c) => c.req.method.toUpperCase() !== 'OPTIONS')
  if (status) cands = cands.filter((c) => c.req.status === status)
  if (!cands.length) {
    const why = allHits.length ? `匹配"${match}"的 ${allHits.length} 条里没有符合条件的（${wantMethod ? `method=${wantMethod}` : '已跳过 OPTIONS 预检'}${status ? `、status=${status}` : ''}）` : `在本会话 ${pages.length} 个标签（${pages.map((p) => p.label).join('、')}）里都没有抓到匹配"${match}"的请求（先 browser_requests 看看有哪些，或在页面上操作一下再抓）`
    return { ok: false, hits: allHits, error: why }
  }
  // 优先：非 OPTIONS > 2xx > 收到了响应（有 status） > 最近
  const score = (c: Cand): number => (c.req.method.toUpperCase() !== 'OPTIONS' ? 4 : 0) + (c.req.status != null && c.req.status >= 200 && c.req.status < 300 ? 2 : 0) + (c.req.status != null ? 1 : 0)
  cands.sort((a, b) => score(b) - score(a) || b.req.time - a.req.time)
  const { req, wc, tab: tabLabel } = cands[0]
  if (!wc || req.storedBody !== undefined) {
    // 导入的记录：正文随记录存着
    if (req.storedBody !== undefined) return { ok: true, req, tab: tabLabel, hits: allHits, body: req.storedBody.slice(0, 20000) }
    return { ok: false, req, tab: tabLabel, hits: allHits, released: true, error: '这条导入的记录没有带响应体' }
  }
  try {
    const r = (await Promise.race([
      wc.debugger.sendCommand('Network.getResponseBody', { requestId: req.id }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('取响应体超时')), 10_000))
    ])) as { body: string; base64Encoded: boolean }
    const raw = r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf-8') : r.body
    return { ok: true, req, tab: tabLabel, hits: allHits, body: raw.slice(0, 20000), base64: r.base64Encoded }
  } catch (e: any) {
    return { ok: false, req, tab: tabLabel, hits: allHits, released: true, error: `响应体取不到：${String(e?.message ?? e)}（浏览器已经释放了它，或这条本来就没有正文）` }
  }
}

export async function evalActive(js: string): Promise<{ ok: boolean; value: string; url: string }> {
  const wc = focusedWc()
  if (!wc) return { ok: false, value: '没有打开的页面', url: '' }
  try {
    const v = await Promise.race([wc.executeJavaScript(js, true), new Promise((_, rej) => setTimeout(() => rej(new Error('执行超时（20 秒）')), 20_000))])
    const text = typeof v === 'string' ? v : JSON.stringify(v, null, 1)
    return { ok: true, value: (text ?? 'undefined').slice(0, 20000), url: wc.getURL() }
  } catch (e: any) {
    return { ok: false, value: String(e?.message ?? e), url: wc.getURL() }
  }
}

let win: BrowserWindow | null = null
const tabs: Tab[] = []
let activeId: string | null = null
/** 当前正在看的会话；标签按它过滤。每个会话各记各的活动标签 */
let currentSession = ''
const activeBySession = new Map<string, string>()
/** agent 执行浏览器工具时临时指定的"操作会话"（它在哪个会话跑就操作哪个会话的浏览器，和用户正在看的无关）；null = 用户界面操作，用当前查看的会话 */
let toolSession: string | null = null
export function setToolSession(id: string | null): void {
  toolSession = id || null
}
/** 当前该操作哪个会话的浏览器：agent 工具调用时用它的会话，否则用户正在看的会话 */
function es(): string {
  return toolSession ?? currentSession
}

/** 切换到某个会话的浏览器（显示它的标签，隐藏别的会话的） */
export function setSession(id: string): void {
  currentSession = id || ''
  activeId = activeBySession.get(currentSession) ?? null
  mount(active())
  emitState()
}
let bounds: Rect = { x: 0, y: 0, width: 0, height: 0 }
let visible = false
let seq = 0
/** 面板当前显示的是本机标签页，还是 spark-b 的 noVNC 画面 */
let mode: 'tabs' | 'spark' = 'tabs'
/** spark-b 浏览器的 noVNC 页面：noVNC 在 iframe（非 TLS）里拿不到安全上下文，所以用独立视图承载 */
let sparkView: WebContentsView | null = null
let sparkUrl = ''

function ensureSpark(): WebContentsView | null {
  const url = getSettings().remoteBrowserUrl?.trim()
  if (!url) return null
  if (sparkView && !sparkView.webContents.isDestroyed() && sparkUrl === url) return sparkView
  if (sparkView && !sparkView.webContents.isDestroyed()) sparkView.webContents.close()
  sparkView = new WebContentsView({ webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false } })
  sparkUrl = url
  sparkView.webContents.loadURL(url).catch(() => undefined)
  return sparkView
}

function emitState(): void {
  if (!win || win.isDestroyed()) return
  win.webContents.send('browser:state', state())
}

export function state(): BrowserState {
  return {
    tabs: tabs
      .filter((t) => t.session === currentSession)
      .map((t) => {
        const wc = t.view.webContents
        const alive = !wc.isDestroyed()
        return {
          id: t.id,
          title: alive ? wc.getTitle() || wc.getURL() || '新标签页' : '已关闭',
          url: alive ? wc.getURL() : '',
          loading: alive ? wc.isLoading() : false,
          canGoBack: alive ? wc.navigationHistory.canGoBack() : false,
          canGoForward: alive ? wc.navigationHistory.canGoForward() : false
        }
      }),
    activeId: activeBySession.get(currentSession) ?? null
  }
}

export function attach(w: BrowserWindow): void {
  win = w
  applyProxy()
  setupDownloads()
  for (const ev of ['resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen'] as const) w.on(ev as any, () => setTimeout(relayout, 60))
  w.webContents.on('zoom-changed', () => setTimeout(relayout, 60))
}

// ---------- 下载：不弹"另存为"，自动存到固定目录，并把结果记成会话事件让模型看到 ----------

export interface DownloadRec {
  /** 归哪个会话（触发下载的标签 / 子窗口所属） */
  session: string
  url: string
  name: string
  file: string
  size: number
  state: 'progressing' | 'completed' | 'failed'
  error?: string
  time: number
}
const downloads: DownloadRec[] = []
/** 会话 → 还没被工具结果带走的事件文字（下载完成 / 失败），下一次浏览器工具结果里附上 */
const pendingEvents = new Map<string, string[]>()
let downloadsReady = false

function pushEvent(sess: string, text: string): void {
  const list = pendingEvents.get(sess) ?? []
  list.push(text)
  if (list.length > 20) list.splice(0, list.length - 20)
  pendingEvents.set(sess, list)
}
/** 取走某会话累积的事件（点击结果 / browser_read 等带上后就清掉） */
export function takeEvents(sess: string = es()): string[] {
  const list = pendingEvents.get(sess) ?? []
  pendingEvents.delete(sess)
  return list
}
/** 某会话正在进行中的下载 */
export function activeDownloads(sess: string = es()): DownloadRec[] {
  return downloads.filter((d) => d.session === sess && d.state === 'progressing')
}
/** 某会话最近的下载记录（新→旧） */
export function listDownloads(sess: string = es(), limit = 20): DownloadRec[] {
  return downloads.filter((d) => d.session === sess).slice(-limit).reverse()
}

/** 下载目录：设置里填的，或 userData/luna/downloads */
export function downloadDir(): string {
  const d = getSettings().downloadDir?.trim() || join(app.getPath('userData'), 'luna', 'downloads')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

/** 目录里不重名的完整路径：去掉文件名里的非法字符，重名加 " (n)" */
export function uniquePath(dir: string, want: string): string {
  const safe = want.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'download'
  const { name, ext } = parse(safe)
  let file = join(dir, safe)
  for (let i = 1; existsSync(file) && i < 1000; i++) file = join(dir, `${name} (${i})${ext}`)
  return file
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** 触发下载的 webContents 归哪个会话：标签页看 tabs，还没转标签的子窗口看 pendingChild，都找不到就当前操作的会话 */
function sessionOfWc(wcId: number): string {
  const t = tabs.find((x) => !x.view.webContents.isDestroyed() && x.view.webContents.id === wcId)
  if (t) return t.session
  for (const [sess, cid] of pendingChild) if (cid === wcId) return sess
  return es()
}

function setupDownloads(): void {
  if (downloadsReady) return
  downloadsReady = true
  session.fromPartition(PARTITION).on('will-download', (_e, item, wc) => {
    const sess = sessionOfWc(wc.id)
    const dir = downloadDir()
    const want = item.getFilename() || 'download'
    const file = uniquePath(dir, want)
    item.setSavePath(file)
    const rec: DownloadRec = { session: sess, url: item.getURL(), name: want, file, size: 0, state: 'progressing', time: Date.now() }
    downloads.push(rec)
    if (downloads.length > 200) downloads.splice(0, downloads.length - 200)
    item.on('done', (_ev, state) => {
      rec.size = item.getReceivedBytes()
      if (state === 'completed') {
        rec.state = 'completed'
        pushEvent(sess, `已下载：${file}（${fmtSize(rec.size)}）`)
      } else {
        rec.state = 'failed'
        rec.error = state === 'cancelled' ? '下载被取消' : `下载中断（${state}）`
        pushEvent(sess, `下载失败：${want}，${rec.error}；来源 ${rec.url.slice(0, 200)}`)
      }
      emitState()
    })
  })
}

export async function applyProxy(): Promise<void> {
  const s = getSettings()
  const ses = session.fromPartition(PARTITION)
  try {
    if (s.proxy?.trim()) await ses.setProxy({ proxyRules: s.proxy.trim(), proxyBypassRules: s.proxyBypass || '' })
    else await ses.setProxy({ mode: 'system' })
  } catch (e) {
    console.warn('设置浏览器代理失败', e)
  }
}

function active(): Tab | undefined {
  const sess = es()
  const id = activeBySession.get(sess)
  return tabs.find((t) => t.id === id && t.session === sess)
}

/** 用户面板此刻该显示的标签（按正在看的会话，不受 agent 的 toolSession 影响）；agent 改了标签归属后用它重挂 */
function remountCurrent(): void {
  const id = activeBySession.get(currentSession)
  activeId = id ?? null
  mount(tabs.find((t) => t.id === id && t.session === currentSession))
}

/**
 * 渲染层报上来的是 CSS 像素，setBounds 要的是窗口的 DIP：主窗口被 Ctrl+- / Ctrl+= 缩放过（默认菜单的快捷键，菜单栏藏着也生效）时两者差一个
 * zoomFactor，不换算视图就会整体往左上缩、盖到聊天列上。
 */
function applyBounds(v: WebContentsView): void {
  let z = 1
  try {
    z = win && !win.isDestroyed() ? win.webContents.getZoomFactor() || 1 : 1
  } catch {
    /* 忽略 */
  }
  v.setBounds({ x: Math.round(bounds.x * z), y: Math.round(bounds.y * z), width: Math.max(1, Math.round(bounds.width * z)), height: Math.max(1, Math.round(bounds.height * z)) })
}

/** 窗口尺寸 / 状态变了：先按已知矩形重放一次，再让渲染层重新量一次占位元素（位置可能变了但尺寸没变，ResizeObserver 不会报） */
export function relayout(): void {
  if (!win || win.isDestroyed()) return
  if (visible) {
    const v = mode === 'spark' ? sparkView : active()?.view
    if (v && !v.webContents.isDestroyed()) applyBounds(v)
  }
  win.webContents.send('browser:reportBounds')
}

/** 只把"该显示的那个视图"挂到窗口上，其余全部摘下 */
function mount(t: Tab | undefined): void {
  if (!win || win.isDestroyed()) return
  const want: WebContentsView | null = !visible ? null : mode === 'spark' ? ensureSpark() : t && !t.view.webContents.isDestroyed() ? t.view : null
  const all: WebContentsView[] = [...tabs.map((x) => x.view)]
  if (sparkView) all.push(sparkView)
  for (const v of all) {
    if (v !== want) {
      try {
        win.contentView.removeChildView(v)
      } catch {
        /* 未挂载 */
      }
    }
  }
  if (want) {
    win.contentView.addChildView(want)
    applyBounds(want)
  }
}

/**
 * 开新标签页。sess 不给就归当前操作的会话；子窗口转标签页时传弹出它的那个会话（定时器回调里 es() 已经不是它了）。
 * existing 给了就直接接管这个 view（window.open 的 createWindow 回调里建好的、还没加载的视图），不另建也不 loadURL。
 */
export function newTab(url?: string, sess: string = es(), existing?: WebContentsView): string {
  const id = `tab${++seq}`
  const view = existing ?? new WebContentsView({ webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const wc = view.webContents
  const tab: Tab = { id, view, session: sess }
  tabs.push(tab)
  activeBySession.set(sess, id)
  trackWc(wc)
  if (toolSession == null) touchFocus(wc.id)
  for (const ev of ['did-start-loading', 'did-stop-loading', 'page-title-updated', 'did-navigate', 'did-navigate-in-page', 'did-fail-load'] as const) {
    wc.on(ev as any, () => emitState())
  }
  attachContextMenu(wc, { browser: true })
  // 这个标签此刻归哪个会话：takeover 会把标签划到别的会话，所以不能用创建时的 sess
  const owner = (): string => tabs.find((t) => t.id === id)?.session ?? sess
  // 一律放行 window.open / target=_blank：页面要拿得到 window 引用、内容才写得进去，很多后台的"广告 / 报表"模块靠它通信，拦掉就空白或报"被拦截"。
  // createWindow：不开独立窗口，直接把弹窗做成本会话的标签页（视图在这里建好、交给 Electron 加载）。好处：
  //  - debugger 从 about:blank 起就挂着，登录跳转链（如 ads 的 erp/login?code= → Set-Cookie → 302 /amazon/store-dashboard）全在这个标签的记录里；
  //  - window.opener 保留，不用 close 再 newTab 重新加载，页面状态和请求记录都不丢。
  // 下面的 did-create-window 是 createWindow 没生效时的兜底（独立窗口 → 转标签页）。
  wc.setWindowOpenHandler(() => ({
    action: 'allow',
    outlivesOpener: true,
    overrideBrowserWindowOptions: { width: 1180, height: 820, autoHideMenuBar: true, webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false } },
    createWindow: (opts) => {
      // Electron 的约定：返回的 webContents 必须就是 options.webContents（Electron 预建好的来宾页，webPreferences 已在它身上生效），
      // 自己另 new 一个会报 "Invalid webContents. Created window should be connected to webContents passed with options object." 并把主进程打崩。
      const guest = (opts as { webContents?: WebContents }).webContents
      try {
        if (!guest || guest.isDestroyed()) throw new Error('options.webContents 为空')
        const view = new WebContentsView({ webContents: guest })
        newTab(undefined, owner(), view)
        return guest
      } catch (e: any) {
        agentLog.log('browser', `弹窗直接转标签页失败，退回独立窗口：${String(e?.stack ?? e).slice(0, 400)}`)
        try {
          // 兜底：照 Electron 默认方式开独立窗口（接管同一个来宾 webContents），之后由 did-create-window 那条路径转成标签页
          const w = new BrowserWindow({ ...(opts as Record<string, unknown>), show: true } as Electron.BrowserWindowConstructorOptions)
          return w.webContents
        } catch (e2: any) {
          agentLog.log('browser', `兜底开独立窗口也失败：${String(e2?.message ?? e2).slice(0, 200)}`)
          // 最后：把来宾 webContents 原样交回去（页面会在后台加载，至少不崩）
          return guest as WebContents
        }
      }
    }
  }))
  wc.on('did-create-window', (child) => {
    try {
      const cid = child.webContents.id
      childWins.set(cid, child)
      // 兜底路径也要从一开始就抓包：转成标签页时把这些记录合并过去
      trackWc(child.webContents)
      // 子窗口归弹出它的那个会话（按此刻归属）：agent 在这个会话里点出来的弹窗，它的后续操作就针对这个弹窗（转成标签页之前）
      const owned = owner()
      pendingChild.set(owned, cid)
      touchFocus(cid)
      // 用户不想要独立弹窗：等它导航到真实地址后，在 Venus 里开一个标签页加载同一地址，并关掉这个独立窗口。
      // 新标签页归同一个会话并成为活动标签，agent 接着操作的就是它。
      // 注意：标签页没有 window.opener，若站点靠 opener 认登录会失败（需退回窗口模式）。
      const toTab = (): void => {
        if (!childWins.has(cid) || child.isDestroyed()) return
        const u = child.webContents.isDestroyed() ? '' : child.webContents.getURL()
        if (!u || u === 'about:blank') return
        childWins.delete(cid)
        const o = owner()
        for (const [k, v] of pendingChild) if (v === cid) pendingChild.delete(k)
        // 子窗口阶段的请求（登录跳转、Set-Cookie）合并到新标签记录的开头，不随窗口关闭丢掉
        const childBuf = (reqBuffers.get(cid) ?? []).map((r) => ({ ...r, phase: '弹窗阶段' }))
        const nid = newTab(u, o)
        const nt = tabs.find((t) => t.id === nid)
        if (nt && childBuf.length) {
          const nb = reqBuffers.get(nt.view.webContents.id)
          if (nb) nb.unshift(...childBuf)
        }
        if (!child.isDestroyed()) child.close()
      }
      // 多个触发点 + 兜底，手点 / agent 点都能尽快转成标签页（幂等，childWins.has 守着）
      child.webContents.on('did-navigate', () => setTimeout(toTab, 80))
      child.webContents.on('did-finish-load', () => setTimeout(toTab, 80))
      ;[150, 500, 1200, 2500].forEach((ms) => setTimeout(toTab, ms))
      child.on('closed', () => {
        childWins.delete(cid)
        for (const [k, v] of pendingChild) if (v === cid) pendingChild.delete(k)
        if (lastFocusedId === cid) lastFocusedId = null
      })
    } catch {
      /* 忽略 */
    }
  })
  wc.on('destroyed', () => {
    const idx = tabs.findIndex((t) => t.id === id)
    const sess = idx >= 0 ? tabs[idx].session : undefined
    if (idx >= 0) tabs.splice(idx, 1)
    if (sess !== undefined && activeBySession.get(sess) === id) {
      const next = tabs.find((t) => t.session === sess)
      if (next) activeBySession.set(sess, next.id)
      else activeBySession.delete(sess)
    }
    if (sess === currentSession) remountCurrent()
    emitState()
  })
  if (sess === currentSession) {
    activeId = id
    mount(tab)
  }
  if (!existing) wc.loadURL(url && /^[a-z]+:\/\//i.test(url) ? url : url ? 'https://' + url : 'about:blank').catch(() => undefined)
  emitState()
  return id
}

export function closeTab(id: string): void {
  const i = tabs.findIndex((t) => t.id === id)
  if (i < 0) return
  const [t] = tabs.splice(i, 1)
  if (win && !win.isDestroyed()) {
    try {
      win.contentView.removeChildView(t.view)
    } catch {
      /* 未挂载 */
    }
  }
  if (activeBySession.get(t.session) === id) {
    const next = tabs.find((x) => x.session === t.session)
    if (next) activeBySession.set(t.session, next.id)
    else activeBySession.delete(t.session)
  }
  if (currentSession === t.session) {
    activeId = activeBySession.get(currentSession) ?? null
    mount(active())
  }
  emitState()
  // 销毁放在最后：'destroyed' 事件里会再查一次列表，此时已经移除
  try {
    if (!t.view.webContents.isDestroyed()) t.view.webContents.close()
  } catch {
    /* 忽略 */
  }
}

export function activate(id: string): void {
  const t = tabs.find((x) => x.id === id)
  if (!t || t.session !== currentSession) return
  activeBySession.set(currentSession, id)
  activeId = id
  if (!t.view.webContents.isDestroyed()) touchFocus(t.view.webContents.id)
  mount(active())
  emitState()
}

export function navigate(id: string, url: string): void {
  const t = tabs.find((x) => x.id === id)
  if (!t) return
  const u = /^[a-z]+:\/\//i.test(url) ? url : 'https://' + url
  t.view.webContents.loadURL(u).catch(() => undefined)
}

export function action(id: string, what: 'back' | 'forward' | 'reload' | 'stop'): void {
  const t = tabs.find((x) => x.id === id)
  if (!t) return
  const wc = t.view.webContents
  if (what === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
  else if (what === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
  else if (what === 'reload') wc.reload()
  else if (what === 'stop') wc.stop()
}

export function setBounds(r: Rect): void {
  bounds = r
  if (!visible) return
  const v = mode === 'spark' ? sparkView : active()?.view
  if (v && !v.webContents.isDestroyed()) applyBounds(v)
}

export function setVisible(v: boolean): void {
  visible = v
  mount(active())
}

export function setMode(m: 'tabs' | 'spark'): void {
  mode = m
  mount(active())
}

export function reloadSpark(): void {
  if (sparkView && !sparkView.webContents.isDestroyed()) sparkView.webContents.reload()
}

export function sparkDevTools(): void {
  sparkView?.webContents.openDevTools({ mode: 'detach' })
}

export function openDevTools(id: string): void {
  tabs.find((x) => x.id === id)?.view.webContents.openDevTools({ mode: 'detach' })
}

/** 调试：把当前标签页的画面存成 PNG（主窗口截图不含子视图） */
export async function capture(file: string): Promise<string> {
  const v = mode === 'spark' ? sparkView : active()?.view
  if (!v || v.webContents.isDestroyed()) return 'no active view'
  const img = await v.webContents.capturePage()
  const { writeFileSync } = await import('fs')
  writeFileSync(file, img.toPNG())
  const b = v.getBounds()
  return `saved ${img.getSize().width}x${img.getSize().height} bounds=${JSON.stringify(b)} url=${v.webContents.getURL()}`
}

export interface PageRead {
  url: string
  title: string
  text: string
  html?: string
  screenshot?: string
  /** browser_open 发现这个网址已经开着：切到了那个标签，没有重新加载（请求记录保留） */
  reused?: boolean
}

/** 比较网址时忽略末尾斜杠和 #hash */
function sameUrl(a: string, b: string): boolean {
  const n = (u: string): string => u.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()
  return !!a && n(a) === n(b)
}

const READ_JS = `(() => { const b = document.body; return { text: (b ? b.innerText : '').slice(0, 60000) } })()`

/** 读取当前页面（标签页或弹窗子窗口）：标题、正文文字；screenshot=true 才附 JPEG 截图（base64，回灌给模型要上千 tokens） */
export async function readActive(includeHtml = false, screenshot = false): Promise<PageRead | null> {
  const wc = focusedWc()
  if (!wc) return null
  if (!wc.getURL() || wc.getURL() === 'about:blank') return null
  let text = ''
  let html: string | undefined
  try {
    const r = (await wc.executeJavaScript(READ_JS, true)) as { text: string }
    text = r?.text ?? ''
    if (includeHtml) html = String(await wc.executeJavaScript('document.documentElement.outerHTML', true)).slice(0, 200000)
  } catch {
    /* 页面可能禁止脚本 */
  }
  let shot: string | undefined
  if (screenshot) {
    try {
      const img = await wc.capturePage()
      shot = img.resize({ width: Math.min(1280, img.getSize().width) }).toJPEG(70).toString('base64')
    } catch {
      /* 视图未显示时可能截不到 */
    }
  }
  return { url: wc.getURL(), title: wc.getTitle(), text, html, screenshot: shot }
}

/** 在本机浏览器里打开网址（复用 Agent 的标签页），等待加载后读取 */
const agentBySession = new Map<string, string>()
export async function openAndRead(url: string, waitMs: number, screenshot = false): Promise<PageRead | null> {
  if (!win || win.isDestroyed()) return null
  const sess = es()
  if (sess === currentSession) win.webContents.send('panel:open', 'browser')
  // 这个网址本会话里已经开着：直接切到那个标签，不重新加载（重开会把之前抓到的请求记录清掉，模型就陷入 点→查不到→重开→再点 的循环）
  const full = /^[a-z]+:\/\//i.test(url) ? url : 'https://' + url
  const existing = tabs.find((t) => t.session === sess && !t.view.webContents.isDestroyed() && sameUrl(t.view.webContents.getURL(), full))
  if (existing) {
    activeBySession.set(sess, existing.id)
    remountCurrent()
    emitState()
    await new Promise((r) => setTimeout(r, 300))
    const page = await readActive(false, screenshot)
    return page ? { ...page, reused: true } : page
  }
  let aTab = agentBySession.get(sess)
  if (aTab && tabs.some((t) => t.id === aTab && t.session === sess)) {
    activeBySession.set(sess, aTab)
    if (sess === currentSession) {
      activeId = aTab
      mount(active())
    }
    navigate(aTab, url)
  } else {
    aTab = newTab(url)
    agentBySession.set(sess, aTab)
  }
  const t = tabs.find((x) => x.id === aTab)
  if (!t) return null
  const wc = t.view.webContents
  await new Promise<void>((resolve) => {
    const done = (): void => {
      wc.removeListener('did-finish-load', done)
      wc.removeListener('did-fail-load', done)
      resolve()
    }
    wc.once('did-finish-load', done)
    wc.once('did-fail-load', done)
    setTimeout(done, 30_000)
  })
  await new Promise((r) => setTimeout(r, Math.max(0, Math.min(waitMs, 15_000))))
  return readActive(false, screenshot)
}

/** 可交互元素的选择器 + 可见性判断，快照和按文字找元素共用 */
const INTERACTIVE_SEL = `'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="option"], [contenteditable="true"], [onclick]'`
const VIS_JS = `(el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; }`

/**
 * 没有文字的元素（只有图标的按钮等）怎么描述，按优先级：aria-label / title / placeholder → 内部 <i>/<svg> class 里的图标名
 * （el-icon-arrow-right → 图标 arrow-right）→ 自身 class 的语义片段（el-button--primary → 主按钮）→ 左右最近的文字节点。
 * 有文字的元素只补"禁用"。
 */
const DESC_JS = `(el, hasText) => {
  const parts = [];
  const cls = (x) => (typeof x.className === 'string' ? x.className : (x.getAttribute && x.getAttribute('class')) || '');
  if (!hasText) {
    const icons = [];
    for (const x of [el, ...el.querySelectorAll('i, svg, use, [class*="icon"]')]) {
      const c = cls(x) + ' ' + ((x.getAttribute && (x.getAttribute('href') || x.getAttribute('xlink:href'))) || '');
      for (const m of c.matchAll(/(?:^|[\\s#_-])(?:el-)?icon-?([a-z][a-z0-9_-]*)|anticon-([a-z][a-z0-9-]*)/gi)) { const name = (m[1] || m[2] || '').replace(/^(?:el-|ant-)/, ''); if (name && !icons.includes(name)) icons.push(name); }
    }
    if (icons.length) parts.push('图标 ' + icons.slice(0, 3).join('/'));
    const c = cls(el);
    if (/--primary/.test(c)) parts.push('主按钮'); else if (/--danger/.test(c)) parts.push('危险按钮'); else if (/--success/.test(c)) parts.push('成功色按钮'); else if (/--warning/.test(c)) parts.push('警告色按钮'); else if (/--text|is-link|-link\\b/.test(c)) parts.push('文字按钮');
    if (/is-circle|-circle\\b/.test(c)) parts.push('圆形');
  }
  if (el.disabled || el.getAttribute('aria-disabled') === 'true' || /is-disabled|\\bdisabled\\b/.test(cls(el))) parts.push('禁用');
  if (!hasText && !parts.some((p) => p.startsWith('图标'))) {
    const near = (dir) => { let n = el; for (let i = 0; i < 6 && n && n !== document.body; i++) { let s = dir < 0 ? n.previousElementSibling : n.nextElementSibling; while (s) { const t = (s.innerText || '').replace(/\\s+/g, ' ').trim(); if (t) return t.slice(0, 20); s = dir < 0 ? s.previousElementSibling : s.nextElementSibling; } n = n.parentElement; } return ''; };
    const l = near(-1), r = near(1);
    if (l && r) parts.push('位于 ' + l + ' 与 ' + r + ' 之间'); else if (l) parts.push('在 ' + l + ' 右侧/下方'); else if (r) parts.push('在 ' + r + ' 左侧/上方');
  }
  return parts.join(', ');
}`

const SNAPSHOT_JS = `(() => {
  const vis = ${VIS_JS};
  const desc = ${DESC_JS};
  const els = [...document.querySelectorAll(${INTERACTIVE_SEL})].filter(vis);
  const out = [];
  els.forEach((el, i) => {
    el.setAttribute('data-vref', String(i + 1));
    const r = el.getBoundingClientRect();
    const txt = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.alt || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    let d = ''; try { d = desc(el, !!txt); } catch (_) {}
    out.push({ ref: i + 1, tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || el.getAttribute('role') || '', text: txt, desc: d, href: el.href ? String(el.href).slice(0, 120) : undefined, inView: r.bottom > 0 && r.top < innerHeight });
  });
  return { title: document.title, url: location.href, scrollY: Math.round(scrollY), scrollH: document.documentElement.scrollHeight, innerH: innerHeight, elements: out.slice(0, 300), total: out.length };
})()`

/** 列出当前页面的可交互元素（给模型的"快照"），同时给元素打上 data-vref 编号 */
export async function snapshotActive(): Promise<string> {
  const r = await evalActive(SNAPSHOT_JS)
  if (!r.ok) return `[本机浏览器] 快照失败：${r.value}`
  try {
    const j = JSON.parse(r.value)
    const lines = (j.elements as any[]).map((e) => `[${e.ref}] ${e.tag}${e.type ? ':' + e.type : ''}${e.inView ? '' : ' (不在视口)'} ${e.text ? JSON.stringify(e.text) : ''}${e.desc ? ` (${e.desc})` : ''}${e.href ? ' → ' + e.href : ''}`)
    return `[本机浏览器快照] ${j.title} — ${j.url}\n滚动位置 ${j.scrollY}/${j.scrollH}（视口高 ${j.innerH}），可交互元素 ${j.total} 个${j.total > 300 ? '（只列前 300）' : ''}（括号里是没有文字的元素的图标 / 样式 / 位置描述，点这类元素用 ref，不要猜文字）：\n` + lines.join('\n')
  } catch {
    return `[本机浏览器] 快照解析失败：${r.value.slice(0, 300)}`
  }
}

function esc(s: string): string {
  return JSON.stringify(s)
}

function targetJs(ref: number | undefined, selector: string | undefined, text: string | undefined): string {
  if (ref) return `document.querySelector('[data-vref="${ref}"]')`
  if (selector) return `document.querySelector(${esc(selector)})`
  if (text) return `[...document.querySelectorAll('a, button, [role="button"], input[type="submit"], [role="link"], [role="tab"], [role="menuitem"]')].find(e => (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().includes(${esc(text)}))`
  return 'null'
}

// ---------- 点击类操作的"变化"对比：让模型分得清点了有没有用 ----------

/** 点击类工具（click / 触发点击的 eval / press_key）的返回：text 给模型看；changed / target / page 给 agent 的刹车用 */
export interface ActionResult {
  text: string
  /** 页面有没有可见变化（URL / 标题 / 新标签 / 新文字）；操作本身失败时不给 */
  changed?: boolean
  /** 这次点到的元素（标签名 + 文字），同一元素反复点无效时刹车用 */
  target?: string
  /** 操作后页面指纹（URL + 可见文字摘要），连续多步没变时刹车用 */
  page?: string
}

interface PageState {
  wcId: number | null
  url: string
  title: string
  lines: Set<string>
  textHead: string
  /** 全部标签 id（不分会话）：点击后新出现的标签不管记在哪个会话名下都算这次点出来的 */
  tabIds: string[]
  childIds: number[]
}

const STATE_JS = `(() => ({ t: document.title, x: document.body ? document.body.innerText.slice(0, 40000) : '' }))()`

function textLines(text: string): Set<string> {
  return new Set(
    text
      .split(/\n+/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter((l) => l.length > 0)
  )
}

/** 字符串短指纹（djb2），只用来比较"有没有变" */
function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

async function pageState(wc: WebContents | null): Promise<PageState> {
  const st: PageState = { wcId: null, url: '', title: '', lines: new Set(), textHead: '', tabIds: tabs.map((t) => t.id), childIds: [...childWins.keys()] }
  if (!wc || wc.isDestroyed()) return st
  st.wcId = wc.id
  st.url = wc.getURL()
  st.title = wc.getTitle()
  try {
    const r = (await Promise.race([wc.executeJavaScript(STATE_JS, true), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))])) as { t: string; x: string }
    st.title = r?.t ?? st.title
    st.lines = textLines(r?.x ?? '')
    st.textHead = (r?.x ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
  } catch {
    /* 页面禁止脚本 / 正在跳转 */
  }
  return st
}

function fingerprintOf(st: PageState): string {
  return `${st.url}#${hash([...st.lines].join('\n'))}`
}

/** 当前页面指纹（URL + 可见文字摘要）：非点击类浏览器工具也带上它，agent 据此判断连续多步有没有进展 */
export async function fingerprint(): Promise<string | undefined> {
  const wc = focusedWc()
  if (!wc) return undefined
  const st = await pageState(wc)
  return fingerprintOf(st)
}

const sleep = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms))

/** 等新开的标签页加载完（最多 maxMs），拿到真实标题 / 地址 */
async function waitTabLoaded(t: Tab, maxMs: number): Promise<void> {
  const t0 = Date.now()
  const wc = t.view.webContents
  while (Date.now() - t0 < maxMs) {
    if (wc.isDestroyed()) return
    const u = wc.getURL()
    if (u && u !== 'about:blank' && !wc.isLoading()) return
    await sleep(100)
  }
}

/**
 * 执行一个点击类操作并对比前后：URL、标题、新开标签页 / 弹窗子窗口、新出现的可见文字（前 300 字）。
 * run 返回 ok=false 时视为操作本身失败，不做对比。
 */
async function withChange(run: () => Promise<{ ok: boolean; text: string; target?: string }>): Promise<ActionResult> {
  const sess = es()
  const before = await pageState(focusedWc())
  const r = await run()
  if (!r.ok) return { text: r.text, target: r.target }
  await sleep(800)
  // 前端路由跳转、异步渲染 800ms 常常还没动：无变化就每 200ms 再看一次，最多等到 2.5s；URL / 标题 / 标签数 / 子窗口数 / 可见文字任一变了就立刻往下走
  const quickChanged = async (): Promise<boolean> => {
    if (tabs.length !== before.tabIds.length || childWins.size !== before.childIds.length) return true
    const wc = focusedWc()
    if (!wc || wc.isDestroyed()) return wc !== null || before.wcId !== null
    if (wc.id !== before.wcId || wc.getURL() !== before.url || wc.getTitle() !== before.title) return true
    const cur = await pageState(wc)
    return cur.lines.size !== before.lines.size || [...cur.lines].some((l) => !before.lines.has(l))
  }
  const tPoll = Date.now()
  while (Date.now() - tPoll < 1700 && !(await quickChanged())) await sleep(200)
  // 点出了弹窗：等它转成标签页（最多 3 秒），转不成就留着当子窗口操作。弹窗可能记在别的会话名下（归属错了），所以不分会话找
  const newChildOf = (): number | undefined => [...childWins.keys()].find((cid) => !before.childIds.includes(cid))
  if (newChildOf() != null) {
    const t0 = Date.now()
    while (Date.now() - t0 < 3000 && newChildOf() != null) await sleep(100)
  }
  // 兜底：点击后新出现的标签页，不管记在哪个会话名下，都划入当前会话并设为活动标签（归属再错一次也能自愈）
  const newTabs = tabs.filter((t) => !before.tabIds.includes(t.id))
  for (const t of newTabs) {
    if (t.session !== sess) {
      const from = t.session
      t.session = sess
      if (activeBySession.get(from) === t.id) {
        const next = tabs.find((x) => x.session === from)
        if (next) activeBySession.set(from, next.id)
        else activeBySession.delete(from)
      }
    }
    await waitTabLoaded(t, 2500)
  }
  if (newTabs.length) {
    const nt = newTabs[newTabs.length - 1]
    activeBySession.set(sess, nt.id)
    remountCurrent()
    emitState()
  }
  // 还没转成标签页的新弹窗也归当前会话
  const pcNew = newChildOf()
  if (pcNew != null) pendingChild.set(sess, pcNew)
  const after = await pageState(focusedWc())
  const parts: string[] = []
  let changed = false
  if (newTabs.length) {
    changed = true
    const nt = newTabs[newTabs.length - 1]
    const w = nt.view.webContents
    parts.push(`已新开标签页：《${w.isDestroyed() ? '' : w.getTitle() || '无标题'}》 ${w.isDestroyed() ? '' : w.getURL()}，后续操作针对它`)
  }
  const newChild = after.childIds.find((cid) => !before.childIds.includes(cid) && childWins.has(cid))
  if (newChild != null) {
    changed = true
    const w = childWins.get(newChild)
    const cw = w && !w.isDestroyed() ? w.webContents : null
    parts.push(`已弹出子窗口：《${cw?.getTitle() || '无标题'}》 ${cw?.getURL() || ''}（没能转成标签页，后续操作针对它）`)
  }
  if (!newTabs.length && newChild == null) {
    if (after.url !== before.url) {
      changed = true
      parts.push(`URL 从 ${before.url} 变为 ${after.url}`)
    }
    if (after.title !== before.title) {
      changed = true
      parts.push(`标题从「${before.title}」变为「${after.title}」`)
    }
  }
  if (after.wcId === before.wcId) {
    const added = [...after.lines].filter((l) => !before.lines.has(l))
    if (added.length) {
      changed = true
      const s = added.join(' / ')
      parts.push(`新出现的可见文字：${s.slice(0, 300)}${s.length > 300 ? '…' : ''}`)
    }
  } else if (after.textHead) {
    parts.push(`新页面可见文字开头：${after.textHead}`)
  }
  // 这次点击触发的下载：完成 / 失败的事件，以及还在进行中的
  const dl = takeEvents(sess)
  const going = activeDownloads(sess).filter((d) => d.time >= tPoll - 3000)
  if (dl.length || going.length) {
    changed = true
    parts.push(...dl)
    for (const d of going) parts.push(`正在下载：${d.name}（进行中，存到 ${d.file}；完成后下一次浏览器工具的结果会告知，或用 browser_downloads 查看）`)
  }
  const change = parts.length ? parts.join('；') : '页面没有可见变化（URL、标题、可见文字都和点击前一样）。不要再点这个元素；换 browser_hover、换别的元素、browser_snapshot 重新看，或如实告诉用户。'
  return { text: `${r.text}\n变化：${change}`, changed, target: r.target, page: fingerprintOf(after) }
}

/** 元素标签：标签名 + 文字（刹车按它识别"同一个元素"） */
const LABEL_JS = `(el) => el.tagName.toLowerCase() + ' ' + (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 60)`

/** 只查目标元素是什么（不点），刹车前置检查用：返回"标签名 文字"，找不到返回 null */
export async function describeTarget(ref?: number, selector?: string, text?: string): Promise<string | null> {
  const r = await evalActive(`(() => { const el = ${targetJs(ref, selector, text)}; return el ? (${LABEL_JS})(el) : null; })()`)
  if (!r.ok || r.value === 'null' || r.value === 'undefined') return null
  return r.value.replace(/^"|"$/g, '')
}

/** 按文字找元素：列出所有包含匹配的可见元素（没有可见的就放宽到全部），顺手打上 data-vmatch 编号供点击 */
interface TextMatch {
  i: number
  ref: string | null
  label: string
  exact: boolean
  noText: boolean
  desc: string
}
async function matchByText(text: string): Promise<TextMatch[] | null> {
  const js = `(() => { const q = ${esc(text)}; const vis = ${VIS_JS}; const lab = ${LABEL_JS}; const desc = ${DESC_JS};
    const val = (e) => (e.innerText || e.value || e.getAttribute('aria-label') || '').trim();
    const all = [...document.querySelectorAll(${INTERACTIVE_SEL})].filter((e) => val(e).includes(q));
    const shown = all.filter(vis); const els = shown.length ? shown : all;
    document.querySelectorAll('[data-vmatch]').forEach((e) => e.removeAttribute('data-vmatch'));
    return els.slice(0, 20).map((e, i) => { e.setAttribute('data-vmatch', String(i)); const noText = !(e.innerText || '').trim(); let d = ''; try { d = desc(e, !noText); } catch (_) {}
      return { i, ref: e.getAttribute('data-vref'), label: lab(e), exact: val(e) === q, noText, desc: d }; }); })()`
  const r = await evalActive(js)
  if (!r.ok) return null
  try {
    return JSON.parse(r.value) as TextMatch[]
  } catch {
    return null
  }
}

export async function clickActive(ref?: number, selector?: string, text?: string): Promise<ActionResult> {
  let targetExpr = targetJs(ref, selector, text)
  let extra = ''
  if (!ref && !selector && text) {
    const ms = await matchByText(text)
    if (ms && ms.length > 1) {
      const list = ms.map((m) => `  - ${m.ref ? `[${m.ref}] ` : ''}${m.label}${m.desc ? ` (${m.desc})` : ''}${m.exact ? '（完全一致）' : ''}`).join('\n')
      const exact = ms.filter((m) => m.exact)
      if (exact.length !== 1) {
        return { text: `[本机浏览器] 没有点击：文字"${text}"是包含匹配，命中了 ${ms.length} 个元素，分不清要点哪个：\n${list}\n请先 browser_snapshot 拿编号，用 ref 点准确的那个（没有文字的图标按钮看括号里的描述）。`, target: `text ${text}` }
      }
      targetExpr = `document.querySelector('[data-vmatch="${exact[0].i}"]')`
      extra = `\n（"${text}"命中了 ${ms.length} 个元素，点的是文字完全一致的那个；其余：\n${ms.filter((m) => !m.exact).map((m) => `  - ${m.ref ? `[${m.ref}] ` : ''}${m.label}${m.desc ? ` (${m.desc})` : ''}`).join('\n')}\n要点别的请用 ref）`
    } else if (ms && ms.length === 1) {
      targetExpr = `document.querySelector('[data-vmatch="0"]')`
    }
  }
  // 点击前先派发 hover 事件：很多菜单项要先 hover 父级才可点 / 才绑定事件
  const js = `(() => { const el = ${targetExpr}; if (!el) return null; el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
    for (const type of ['pointerover','mouseover','mouseenter','mousemove']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, view: window }));
    el.click(); let d = ''; try { d = (${DESC_JS})(el, !!(el.innerText || '').trim()); } catch (_) {}
    return { label: (${LABEL_JS})(el), noText: !(el.innerText || '').trim(), desc: d }; })()`
  return withChange(async () => {
    const r = await evalActive(js)
    if (!r.ok) return { ok: false, text: `[本机浏览器] 点击失败：${r.value}` }
    if (r.value === 'null') return { ok: false, text: `[本机浏览器] 点击失败：未找到目标元素（${ref ? `ref=${ref}` : selector ? `selector=${selector}` : `text=${text}`}）。ref 在页面变化后会失效，先 browser_snapshot 重新拿编号。` }
    let label = r.value.replace(/^"|"$/g, '')
    let noText = false
    let desc = ''
    try {
      const j = JSON.parse(r.value) as { label: string; noText: boolean; desc: string }
      label = j.label
      noText = !!j.noText
      desc = j.desc || ''
    } catch {
      /* 旧格式 */
    }
    const note = noText ? `（这个元素没有可见文字${desc ? `，描述：${desc}` : ''}；匹配到的是它的 aria-label / value）` : desc ? `（${desc}）` : ''
    return { ok: true, text: `[本机浏览器] 已点击 ${label}${note}；当前 ${focusedWc()?.getURL() ?? ''}${extra}`, target: label }
  })
}

/** 在页面里装一个捕获阶段的 click 监听，记下最后被点的元素（el.click() / dispatchEvent 也会经过它） */
const CLICK_CAPTURE_JS = `(() => { if (!window.__venusClickCap) { window.__venusClickCap = true; window.__venusLastClick = null;
  document.addEventListener('click', (e) => { try { const el = e.target && e.target.closest ? (e.target.closest('a, button, li, [role], input, label, span, div') || e.target) : e.target; if (el && el.tagName) window.__venusLastClick = (${LABEL_JS})(el); } catch (_) {} }, true); }
  window.__venusLastClick = null; return true; })()`

/** browser_eval 里带点击 / 跳转的代码：用变化对比包起来，并记下它点到了哪个元素 */
export async function evalWithChange(js: string): Promise<ActionResult> {
  return withChange(async () => {
    await evalActive(CLICK_CAPTURE_JS)
    const r = await evalActive(js)
    if (!r.ok) return { ok: false, text: `[本机浏览器] 执行失败：${r.value}` }
    let target: string | undefined
    try {
      const c = await evalActive('window.__venusLastClick')
      if (c.ok && c.value && c.value !== 'null' && c.value !== 'undefined') target = c.value.replace(/^"|"$/g, '')
    } catch {
      /* 忽略 */
    }
    return { ok: true, text: `[本机浏览器 ${r.url}] 执行结果：\n${r.value}${target ? `\n（这段代码点击了：${target}）` : ''}`, target }
  })
}

/** 悬停元素（Element-UI 等很多侧边栏 / 下拉的子菜单是 hover 才展开，click 不行） */
export async function hoverActive(ref?: number, selector?: string, text?: string): Promise<string> {
  const js = `(() => { const el = ${targetJs(ref, selector, text)}; if (!el) return '未找到目标元素';
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
    for (const type of ['pointerover','pointerenter','mouseover','mouseenter','mousemove']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, view: window }));
    return '已悬停 ' + el.tagName.toLowerCase() + ' ' + JSON.stringify((el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 40)); })()`
  const r = await evalActive(js)
  await new Promise((res) => setTimeout(res, 700))
  return r.ok ? `[本机浏览器] ${r.value.replace(/^"|"$/g, '')}；悬停后可能展开了子菜单，用 browser_snapshot 看新出现的项再点` : `[本机浏览器] 悬停失败：${r.value}`
}

/** 等某个文字 / 元素出现（轮询）；动态页面点完要等它加载再继续，别盲冲 */
export async function waitFor(text?: string, selector?: string, timeoutMs?: number): Promise<string> {
  const t0 = Date.now()
  const timeout = Math.min(Math.max(timeoutMs || 8000, 500), 30000)
  const check = selector ? `!!document.querySelector(${esc(selector)})` : text ? `!!(document.body && document.body.innerText.includes(${esc(text)}))` : 'true'
  while (Date.now() - t0 < timeout) {
    const r = await evalActive(`(() => (${check}))()`)
    if (r.ok && r.value === 'true') return `[本机浏览器] 已出现${text ? `"${text}"` : selector ? `元素 ${selector}` : ''}（用时 ${Math.round((Date.now() - t0) / 1000)}s）`
    await new Promise((res) => setTimeout(res, 400))
  }
  const st = await pageState(focusedWc())
  return `[本机浏览器] 等了 ${Math.round(timeout / 1000)}s 还没出现${text ? `"${text}"` : selector || ''}；可能没加载出来、名字不对、或藏在悬停子菜单里（试试先 browser_hover 父菜单）。当前页面 ${st.url}，可见文字开头：${st.textHead || '（空）'}`
}

export async function typeActive(textToType: string, ref?: number, selector?: string, submit = false): Promise<string> {
  const js = `(() => { const el = ${targetJs(ref, selector, undefined)} || document.activeElement; if (!el) return '未找到输入框';
    el.focus();
    if (el.isContentEditable) { el.textContent = ${esc(textToType)}; el.dispatchEvent(new InputEvent('input', { bubbles: true })); return 'ok'; }
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value'); if (setter && setter.set) setter.set.call(el, ${esc(textToType)}); else el.value = ${esc(textToType)};
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; })()`
  const r = await evalActive(js)
  if (!r.ok || r.value.replace(/^"|"$/g, '') !== 'ok') return `[本机浏览器] 输入失败：${r.value}`
  if (submit) {
    const wc = focusedWc()
    if (wc) {
      wc.focus()
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      wc.sendInputEvent({ type: 'char', keyCode: 'Return' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      await new Promise((res) => setTimeout(res, 1500))
    }
  }
  return `[本机浏览器] 已输入${submit ? '并回车' : ''}；当前 ${focusedWc()?.getURL() ?? ''}`
}

/** 给当前页面发一个按键（Enter / Escape / Tab / 方向键等）：下拉、日期选择、表单常要用键盘。结果带前后变化对比 */
export async function pressKey(key: string): Promise<ActionResult> {
  const wc = focusedWc()
  if (!wc) return { text: '[本机浏览器] 没有打开的页面' }
  const map: Record<string, string> = { enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', up: 'Up', down: 'Down', left: 'Left', right: 'Right', arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right', backspace: 'Backspace', delete: 'Delete', space: 'Space', pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End' }
  const k = map[key.toLowerCase().trim()] || key
  return withChange(async () => {
    try {
      wc.focus()
      wc.sendInputEvent({ type: 'keyDown', keyCode: k })
      if (k === 'Return' || k === 'Space') wc.sendInputEvent({ type: 'char', keyCode: k })
      wc.sendInputEvent({ type: 'keyUp', keyCode: k })
      return { ok: true, text: `[本机浏览器] 已按 ${k}；当前 ${wc.getURL()}`, target: k }
    } catch (e: any) {
      return { ok: false, text: `[本机浏览器] 按键失败：${String(e?.message ?? e)}` }
    }
  })
}

export async function scrollActive(direction: string, amount?: number): Promise<string> {
  const px = amount && amount > 0 ? amount : 600
  const js = direction === 'top' ? 'scrollTo(0,0)' : direction === 'bottom' ? 'scrollTo(0, document.documentElement.scrollHeight)' : `scrollBy(0, ${direction === 'up' ? -px : px})`
  const r = await evalActive(`(() => { ${js}; return Math.round(scrollY) + '/' + document.documentElement.scrollHeight; })()`)
  return r.ok ? `[本机浏览器] 已滚动，位置 ${r.value.replace(/"/g, '')}` : `[本机浏览器] 滚动失败：${r.value}`
}

export async function navActive(what: 'back' | 'forward' | 'reload'): Promise<string> {
  const wc = focusedWc()
  if (!wc) return '[本机浏览器] 没有打开的页面'
  if (what === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
  else if (what === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
  else if (what === 'reload') wc.reload()
  await new Promise((res) => setTimeout(res, 1500))
  return `[本机浏览器] 已${what === 'back' ? '后退' : what === 'forward' ? '前进' : '刷新'}；当前 ${wc.getURL()}`
}

/** 截取当前标签页为 PNG dataURL（给截图标注用） */
export async function captureDataUrl(): Promise<string | null> {
  const v = mode === 'spark' ? sparkView : active()?.view
  if (!v || v.webContents.isDestroyed()) return null
  try {
    const img = await v.webContents.capturePage()
    if (img.isEmpty()) return null
    return 'data:image/png;base64,' + img.toPNG().toString('base64')
  } catch {
    return null
  }
}

// ---------- 原地标注：把画布 + 工具栏注入页面本身，直接在当前页上画 ----------
const ANNOTATE_JS = `(() => {
  if (document.getElementById('__venusAnno')) return;
  window.__venusAnno = null;
  const esc = (s)=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;');
  const root = document.createElement('div'); root.id='__venusAnno';
  root.style.cssText='position:fixed;inset:0;z-index:2147483646;';
  const cv = document.createElement('canvas'); cv.width=innerWidth; cv.height=innerHeight;
  cv.style.cssText='position:absolute;left:0;top:0;width:'+innerWidth+'px;height:'+innerHeight+'px;cursor:crosshair;';
  root.appendChild(cv); const ctx=cv.getContext('2d');
  let tool='arrow', color='#ef4444', w=3, shapes=[], draft=null, ti=null, stepNo=1;
  const COLORS=['#ef4444','#f59e0b','#22c55e','#3b82f6','#111111','#ffffff'];
  const WIDTHS=[2,4,7,11];
  const SHAPES=[['line','/','Line'],['arrow','↗','Arrow'],['rect','▭','Rectangle'],['ellipse','◯','Ellipse'],['step','①','Step']];
  function drawShape(s){ ctx.strokeStyle=s.color; ctx.fillStyle=s.color; ctx.lineWidth=s.w; ctx.lineCap='round'; ctx.lineJoin='round';
    const dx=s.x1-s.x0, dy=s.y1-s.y0;
    if(s.t==='pen'&&s.pts){ ctx.beginPath(); s.pts.forEach((p,i)=>i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y)); ctx.stroke(); }
    else if(s.t==='line'){ ctx.beginPath(); ctx.moveTo(s.x0,s.y0); ctx.lineTo(s.x1,s.y1); ctx.stroke(); }
    else if(s.t==='arrow'){ ctx.beginPath(); ctx.moveTo(s.x0,s.y0); ctx.lineTo(s.x1,s.y1); ctx.stroke(); const a=Math.atan2(dy,dx), h=10+s.w*2; ctx.beginPath(); ctx.moveTo(s.x1,s.y1); ctx.lineTo(s.x1-h*Math.cos(a-Math.PI/6),s.y1-h*Math.sin(a-Math.PI/6)); ctx.lineTo(s.x1-h*Math.cos(a+Math.PI/6),s.y1-h*Math.sin(a+Math.PI/6)); ctx.closePath(); ctx.fill(); }
    else if(s.t==='rect'){ ctx.strokeRect(s.x0,s.y0,dx,dy); }
    else if(s.t==='ellipse'){ ctx.beginPath(); ctx.ellipse(s.x0+dx/2,s.y0+dy/2,Math.abs(dx/2),Math.abs(dy/2),0,0,Math.PI*2); ctx.stroke(); }
    else if(s.t==='step'){ ctx.beginPath(); ctx.arc(s.x0,s.y0,13,0,Math.PI*2); ctx.fill(); ctx.save(); ctx.fillStyle='#fff'; ctx.font='bold 15px system-ui'; ctx.textAlign='center'; ctx.textBaseline='middle'; ctx.fillText(String(s.n||1),s.x0,s.y0+1); ctx.restore(); }
    else if(s.t==='text'&&s.text){ ctx.font='bold '+(14+s.w*4)+'px system-ui'; ctx.textBaseline='top'; ctx.fillText(s.text,s.x0,s.y0); }
  }
  function redraw(){ ctx.clearRect(0,0,cv.width,cv.height); for(const s of shapes) drawShape(s); if(draft) drawShape(draft); }
  function pos(e){ const r=cv.getBoundingClientRect(); return {x:e.clientX-r.left, y:e.clientY-r.top}; }
  cv.addEventListener('mousedown',e=>{ if(tool==='select') return; const p=pos(e);
    if(tool==='text'){ if(ti) return; ti=document.createElement('input'); ti.style.cssText='position:absolute;left:'+p.x+'px;top:'+p.y+'px;font:bold 16px system-ui;color:'+color+';background:rgba(255,255,255,.95);border:1px solid '+color+';border-radius:3px;padding:1px 4px;z-index:2147483647;outline:none;min-width:80px;'; ti.placeholder='type, Enter'; root.appendChild(ti); setTimeout(function(){ if(ti) ti.focus(); },0);
      var commit=function(){ if(!ti) return; if(ti.value.trim()) shapes.push({t:'text',color,w,x0:p.x,y0:p.y,x1:p.x,y1:p.y,text:ti.value}); ti.remove(); ti=null; redraw(); };
      ti.addEventListener('keydown',ev=>{ ev.stopPropagation(); if(ev.key==='Enter'){ ev.preventDefault(); commit(); } else if(ev.key==='Escape'){ ti.remove(); ti=null; } });
      ti.addEventListener('blur',commit); return; }
    if(tool==='step'){ shapes.push({t:'step',color,w,x0:p.x,y0:p.y,x1:p.x,y1:p.y,n:stepNo++}); redraw(); return; }
    draft={t:tool,color,w,x0:p.x,y0:p.y,x1:p.x,y1:p.y,pts:tool==='pen'?[p]:null}; });
  cv.addEventListener('mousemove',e=>{ if(!draft) return; const p=pos(e); draft.x1=p.x; draft.y1=p.y; if(draft.t==='pen') draft.pts.push(p); redraw(); });
  window.addEventListener('mouseup',()=>{ if(draft){ shapes.push(draft); draft=null; redraw(); } });
  // 工具栏（仿 Claude：英文、形状/颜色/粗细下拉）
  const bar=document.createElement('div'); bar.id='__venusAnnoBar';
  bar.style.cssText='position:fixed;left:50%;bottom:22px;transform:translateX(-50%);display:flex;align-items:center;gap:2px;background:#fff;border:1px solid #e3e3e3;border-radius:12px;padding:5px 7px;box-shadow:0 6px 24px rgba(0,0,0,.18);font:13px -apple-system,system-ui,sans-serif;color:#1f2937;z-index:2147483647;';
  const btnBase='border:0;background:transparent;cursor:pointer;border-radius:8px;height:30px;min-width:30px;display:inline-flex;align-items:center;justify-content:center;gap:3px;font:15px system-ui;color:#374151;padding:0 7px;';
  let openMenu=null; const closeMenu=()=>{ if(openMenu){ openMenu.remove(); openMenu=null; } };
  const setCursor=()=>{ cv.style.cursor = tool==='select'?'default':(tool==='text'?'text':'crosshair'); };
  const toolBtns=[];
  const refreshTools=()=>{ toolBtns.forEach(o=>{ const on=o.match(); o.el.style.background=on?'#eef2ff':'transparent'; o.el.style.color=on?'#4f46e5':'#374151'; }); };
  const mkTool=(html,title,onClick,match)=>{ const b=document.createElement('button'); b.innerHTML=html; b.title=title; b.style.cssText=btnBase; b._m=match; b.onclick=(e)=>{ e.stopPropagation(); closeMenu(); onClick(); refreshTools(); setCursor(); }; b.onmouseenter=()=>{ if(!b._m||!b._m()) b.style.background='#f3f4f6'; }; b.onmouseleave=refreshTools; bar.appendChild(b); toolBtns.push({el:b,match}); return b; };
  mkTool('↖','Select',()=>{tool='select';},()=>tool==='select');
  mkTool('✎','Pen',()=>{tool='pen';},()=>tool==='pen');
  // 形状下拉
  const shapeBtn=document.createElement('button'); shapeBtn.title='Shapes'; shapeBtn.style.cssText=btnBase+'position:relative;';
  const renderShape=()=>{ const s=SHAPES.find(x=>x[0]===tool); shapeBtn.innerHTML=(s?s[1]:'▭')+' <span style="font-size:9px;color:#9ca3af">▼</span>'; };
  shapeBtn.onclick=(e)=>{ e.stopPropagation(); if(openMenu){ closeMenu(); return; } const m=document.createElement('div'); m.style.cssText='position:absolute;bottom:calc(100% + 8px);left:0;background:#fff;border:1px solid #e3e3e3;border-radius:10px;padding:4px;box-shadow:0 6px 20px rgba(0,0,0,.15);display:flex;flex-direction:column;gap:1px;min-width:130px;'; SHAPES.forEach(a=>{ const it=document.createElement('button'); it.innerHTML='<span style="width:20px;display:inline-block;text-align:center">'+a[1]+'</span> '+a[2]; it.style.cssText='border:0;background:transparent;cursor:pointer;text-align:left;padding:7px 8px;border-radius:6px;font:13px system-ui;color:#374151;'; it.onmouseenter=()=>it.style.background='#f3f4f6'; it.onmouseleave=()=>it.style.background='transparent'; it.onclick=(ev)=>{ ev.stopPropagation(); tool=a[0]; renderShape(); refreshTools(); setCursor(); closeMenu(); }; m.appendChild(it); }); shapeBtn.appendChild(m); openMenu=m; };
  bar.appendChild(shapeBtn); toolBtns.push({el:shapeBtn,match:()=>['line','arrow','rect','ellipse','step'].indexOf(tool)>=0}); renderShape();
  mkTool('<span style="font-weight:700">T</span>','Text',()=>{tool='text';},()=>tool==='text');
  const sep=()=>{ const s=document.createElement('span'); s.style.cssText='width:1px;height:20px;background:#e5e7eb;margin:0 4px;'; bar.appendChild(s); };
  sep();
  // 颜色下拉
  const colorBtn=document.createElement('button'); colorBtn.title='Color'; colorBtn.style.cssText=btnBase+'position:relative;';
  const renderColor=()=>{ colorBtn.innerHTML='<span style="width:16px;height:16px;border-radius:50%;background:'+color+';border:1px solid #d1d5db;display:inline-block"></span> <span style="font-size:9px;color:#9ca3af">▼</span>'; };
  colorBtn.onclick=(e)=>{ e.stopPropagation(); if(openMenu){ closeMenu(); return; } const m=document.createElement('div'); m.style.cssText='position:absolute;bottom:calc(100% + 8px);left:0;background:#fff;border:1px solid #e3e3e3;border-radius:10px;padding:7px;box-shadow:0 6px 20px rgba(0,0,0,.15);display:flex;gap:6px;'; COLORS.forEach(c=>{ const it=document.createElement('button'); it.style.cssText='width:22px;height:22px;border-radius:50%;background:'+c+';border:'+(c===color?'2px solid #4f46e5':'1px solid #d1d5db')+';cursor:pointer;'; it.onclick=(ev)=>{ ev.stopPropagation(); color=c; renderColor(); closeMenu(); }; m.appendChild(it); }); colorBtn.appendChild(m); openMenu=m; };
  bar.appendChild(colorBtn); renderColor();
  // 粗细下拉
  const widthBtn=document.createElement('button'); widthBtn.title='Stroke width'; widthBtn.style.cssText=btnBase+'position:relative;';
  const renderWidth=()=>{ widthBtn.innerHTML='<span style="width:20px;height:0;border-top:'+w+'px solid #374151;border-radius:3px;display:inline-block"></span> <span style="font-size:9px;color:#9ca3af">▼</span>'; };
  widthBtn.onclick=(e)=>{ e.stopPropagation(); if(openMenu){ closeMenu(); return; } const m=document.createElement('div'); m.style.cssText='position:absolute;bottom:calc(100% + 8px);left:0;background:#fff;border:1px solid #e3e3e3;border-radius:10px;padding:6px;box-shadow:0 6px 20px rgba(0,0,0,.15);display:flex;flex-direction:column;gap:3px;'; WIDTHS.forEach(ww=>{ const it=document.createElement('button'); it.innerHTML='<span style="width:56px;height:0;border-top:'+ww+'px solid #374151;border-radius:3px;display:inline-block"></span>'; it.style.cssText='border:0;background:'+(ww===w?'#f3f4f6':'transparent')+';cursor:pointer;padding:8px;border-radius:6px;'; it.onclick=(ev)=>{ ev.stopPropagation(); w=ww; renderWidth(); closeMenu(); }; m.appendChild(it); }); widthBtn.appendChild(m); openMenu=m; };
  bar.appendChild(widthBtn); renderWidth();
  mkTool('↶','Undo',()=>{ shapes.pop(); redraw(); },()=>false);
  sep();
  const addBtn=document.createElement('button'); addBtn.textContent='Add to chat'; addBtn.title='Add annotated screenshot to chat'; addBtn.style.cssText='border:0;background:#111827;color:#fff;cursor:pointer;border-radius:8px;height:30px;padding:0 12px;font:13px system-ui;font-weight:500;'; addBtn.onclick=(e)=>{ e.stopPropagation(); window.__venusAnno='send'; }; bar.appendChild(addBtn);
  mkTool('✕','Close',()=>{ root.remove(); window.__venusAnno='closed'; },()=>false);
  refreshTools(); setCursor();
  document.addEventListener('mousedown',(e)=>{ if(openMenu && !bar.contains(e.target)) closeMenu(); },true);
  root.appendChild(bar);
  (document.body||document.documentElement).appendChild(root);
})()`

let annoTimer: NodeJS.Timeout | null = null

/** 原地标注：把画布 + 工具栏注入当前页，用户直接在页上画；动作按钮由主进程轮询处理 */
export async function startAnnotate(): Promise<string> {
  const wc = focusedWc()
  if (!wc) return '没有打开的页面'
  if (annoTimer) {
    clearInterval(annoTimer)
    annoTimer = null
  }
  try {
    await wc.executeJavaScript(ANNOTATE_JS, true)
  } catch (e: any) {
    return `注入失败：${String(e?.message ?? e)}`
  }
  // 轮询工具栏动作
  annoTimer = setInterval(async () => {
    const live = focusedWc()
    if (!live || live.isDestroyed()) {
      if (annoTimer) clearInterval(annoTimer)
      annoTimer = null
      return
    }
    let action: string | null = null
    try {
      action = (await live.executeJavaScript('(() => { const a = window.__venusAnno; if (a && a !== "closed") window.__venusAnno = null; return a; })()', true)) as string | null
    } catch {
      return
    }
    if (!action) return
    if (action === 'closed') {
      if (annoTimer) clearInterval(annoTimer)
      annoTimer = null
      return
    }
    if (action === 'copy' || action === 'save' || action === 'send') {
      try {
        await live.executeJavaScript('(() => { const b = document.getElementById("__venusAnnoBar"); if (b) b.style.display = "none"; })()', true)
        const img = await live.capturePage()
        const dataUrl = 'data:image/png;base64,' + img.toPNG().toString('base64')
        await live.executeJavaScript('(() => { const r = document.getElementById("__venusAnno"); if (r) r.remove(); window.__venusAnno = null; })()', true)
        if (win && !win.isDestroyed()) win.webContents.send('browser:annotateDone', { action, dataUrl })
      } catch {
        /* 忽略 */
      }
      if (annoTimer) clearInterval(annoTimer)
      annoTimer = null
    }
  }, 300)
  return 'ok'
}

/** 视口模拟（响应式调试）：desktop = 关闭模拟；其余套用设备尺寸 */
export function setViewport(preset: string): void {
  const wc = active()?.view.webContents
  if (!wc || wc.isDestroyed()) return
  if (!preset || preset === 'desktop') {
    try {
      wc.disableDeviceEmulation()
    } catch {
      /* 忽略 */
    }
    return
  }
  const sizes: Record<string, { width: number; height: number }> = { mobile: { width: 390, height: 844 }, tablet: { width: 820, height: 1180 }, wide: { width: 1600, height: 900 } }
  const size = sizes[preset] || sizes.mobile
  try {
    wc.enableDeviceEmulation({ screenPosition: preset === 'mobile' ? 'mobile' : 'desktop', screenSize: size, viewSize: size, viewPosition: { x: 0, y: 0 }, deviceScaleFactor: 0, scale: 1 })
  } catch {
    /* 忽略 */
  }
}

/** 页内查找：高亮匹配文字 */
export function findInPage(text: string): void {
  const wc = active()?.view.webContents
  if (!wc || wc.isDestroyed()) return
  if (text) wc.findInPage(text)
  else wc.stopFindInPage('clearSelection')
}
export function stopFind(): void {
  const wc = active()?.view.webContents
  if (wc && !wc.isDestroyed()) wc.stopFindInPage('clearSelection')
}

/** 页面缩放：delta=+1/-1 调整，0 = 复位。返回当前缩放倍数 */
export function zoom(delta: number): number {
  const wc = active()?.view.webContents
  if (!wc || wc.isDestroyed()) return 1
  const f = delta === 0 ? 1 : Math.max(0.4, Math.min(3, wc.getZoomFactor() + delta * 0.1))
  wc.setZoomFactor(f)
  return Math.round(f * 100) / 100
}

/** 用浏览器会话测试代理 / 连通性：返回延迟毫秒或错误 */
export async function testProxy(url = 'https://www.gstatic.com/generate_204'): Promise<{ ok: boolean; ms?: number; error?: string }> {
  const t0 = Date.now()
  try {
    const r = await session.fromPartition(PARTITION).fetch(url, { signal: AbortSignal.timeout(10_000) })
    return { ok: r.status < 500, ms: Date.now() - t0 }
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}

/** 清除内嵌浏览器的浏览数据（cookie、缓存、本地存储等） */
export async function clearData(): Promise<void> {
  const ses = session.fromPartition(PARTITION)
  await ses.clearStorageData()
  await ses.clearCache()
}

/** "退出即清 cookie"策略下，启动时清一次 cookie（等效于不跨重启保留登录态） */
export async function clearCookies(): Promise<void> {
  await session.fromPartition(PARTITION).clearStorageData({ storages: ['cookies'] })
}

/** 读取内嵌浏览器会话里某个网址 / 域名的 cookie（理解登录态怎么维持） */
export async function cookies(urlOrDomain: string): Promise<Electron.Cookie[]> {
  const ses = session.fromPartition(PARTITION)
  const s = String(urlOrDomain || '').trim()
  if (/^[a-z]+:\/\//i.test(s)) return ses.cookies.get({ url: s })
  if (s) return ses.cookies.get({ domain: s.replace(/^\./, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '') })
  return ses.cookies.get({})
}

export function destroyAll(): void {
  activeBySession.clear()
  for (const t of [...tabs]) closeTab(t.id)
  for (const w of childWins.values()) if (!w.isDestroyed()) w.close()
  childWins.clear()
  pendingChild.clear()
  if (sparkView && !sparkView.webContents.isDestroyed()) sparkView.webContents.close()
  sparkView = null
}
