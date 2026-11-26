/**
 * 录制回放的纯逻辑：步骤结构、注入页面的捕获脚本、产物生成（Playwright 脚本、http_request 调用序列）。
 * 不依赖 Electron，tests/unit/record.test.ts 直接测。凭据一律是占位符（录制产物会写进文件）。
 */

export type Step =
  | { t: 'start'; url: string; at: number }
  | { t: 'nav'; url: string; at: number }
  | { t: 'click'; sel: string; text?: string; tag?: string; url: string; at: number }
  | { t: 'input'; sel: string; value: string; tag?: string; type?: string; url: string; at: number }
  | { t: 'key'; key: string; sel?: string; url: string; at: number }

export interface RecordedRequest {
  method: string
  url: string
  status?: number
  mime?: string
  type?: string
  time: number
  /** 请求头（敏感头已换成占位符） */
  headers?: Record<string, string>
  body?: string
  tab?: string
}

export interface Recording {
  name: string
  startedAt: number
  stoppedAt: number
  startUrl: string
  steps: Step[]
  requests: RecordedRequest[]
}

/** 控制台消息前缀：页面里的捕获脚本用 console.debug 把事件送到主进程 */
export const REC_PREFIX = '__venus_rec__'

/** 注入页面的捕获脚本：click / change / Enter，带稳定选择器（#id → data-testid / name / aria-label / placeholder → 带 nth-of-type 的短路径） */
export const CAPTURE_JS = `(() => { if (window.__venusRec) return 'already'; window.__venusRec = true;
  const stableId = (id) => id && !/\\d{3,}/.test(id) && !/^(ember|react|vue|ng|el-|uid)/i.test(id);
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1'));
  const sel = (el) => { if (!el || el.nodeType !== 1) return '';
    if (stableId(el.id)) return '#' + esc(el.id);
    for (const a of ['data-testid', 'data-test', 'data-qa', 'name', 'aria-label', 'placeholder']) { const v = el.getAttribute(a); if (v) return el.tagName.toLowerCase() + '[' + a + '="' + v.replace(/"/g, '\\\\"') + '"]'; }
    const path = []; let n = el;
    while (n && n.nodeType === 1 && path.length < 5) { let s = n.tagName.toLowerCase(); if (stableId(n.id)) { path.unshift('#' + esc(n.id)); break; }
      const p = n.parentElement; if (p) { const sib = [...p.children].filter((c) => c.tagName === n.tagName); if (sib.length > 1) s += ':nth-of-type(' + (sib.indexOf(n) + 1) + ')'; }
      path.unshift(s); n = p; if (!p || p === document.body) break; }
    return path.join(' > '); };
  const txt = (el) => ((el && (el.innerText || el.value || el.getAttribute('aria-label'))) || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
  const send = (ev) => { try { console.debug('${REC_PREFIX}' + JSON.stringify(ev)); } catch (_) {} };
  document.addEventListener('click', (e) => { const t = e.target; const el = t && t.closest ? (t.closest('a, button, [role="button"], [role="menuitem"], [role="tab"], input, select, label, li, [onclick]') || t) : t; if (!el || el.nodeType !== 1) return; send({ t: 'click', sel: sel(el), text: txt(el), tag: el.tagName.toLowerCase(), url: location.href, at: Date.now() }); }, true);
  document.addEventListener('change', (e) => { const el = e.target; if (!el || !('value' in el)) return; const secret = el.type === 'password'; send({ t: 'input', sel: sel(el), value: secret ? '{{secret:password}}' : String(el.value).slice(0, 500), tag: el.tagName.toLowerCase(), type: el.type || '', url: location.href, at: Date.now() }); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter') send({ t: 'key', key: 'Enter', sel: sel(document.activeElement), url: location.href, at: Date.now() }); }, true);
  return 'ok'; })()`

/** 解析一条控制台消息；不是录制事件返回 null */
export function parseEvent(message: string): Step | null {
  if (!message || !message.startsWith(REC_PREFIX)) return null
  try {
    const v = JSON.parse(message.slice(REC_PREFIX.length)) as Step
    if (!v || typeof v !== 'object' || !('t' in v)) return null
    return v
  } catch {
    return null
  }
}

/** 静态资源不进 http 序列 */
export const STATIC_RE = /\.(js|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|otf|map|mp4|webm|mp3)(\?|$)/i

export function isApiRequest(r: { url: string; type?: string; mime?: string; method: string }): boolean {
  if (r.method.toUpperCase() === 'OPTIONS') return false
  if (STATIC_RE.test(r.url)) return false
  const t = (r.type || '').toLowerCase()
  if (t === 'xhr' || t === 'fetch') return true
  if (t === 'document') return true
  const m = (r.mime || '').toLowerCase()
  if (m.includes('json') || m.includes('xml') || m.includes('x-www-form')) return true
  return !t && !m
}

const js = (s: string): string => JSON.stringify(s)

/** Playwright 脚本（Node）：可直接 node 运行，或拿到 Spark 的 Playwright 环境跑 */
export function toPlaywright(rec: Recording): string {
  const lines: string[] = [`// Venus 录制 ${rec.name}（${new Date(rec.startedAt).toLocaleString('zh-CN', { hour12: false })}），共 ${rec.steps.length} 步`, '// 凭据占位符（{{cookie:…}} / {{header:…}} / {{secret:password}}）需要在运行前用真值替换，或改用 Venus 的 browser_replay。', "const { chromium } = require('playwright');", '', '(async () => {', '  const browser = await chromium.launch({ headless: false });', '  const page = await browser.newPage();']
  let lastUrl = ''
  for (const s of rec.steps) {
    if (s.t === 'start' || s.t === 'nav') {
      if (s.url && s.url !== lastUrl) {
        lines.push(`  await page.goto(${js(s.url)});`)
        lastUrl = s.url
      }
    } else if (s.t === 'click') {
      if (s.sel) lines.push(`  await page.click(${js(s.sel)});${s.text ? `  // ${s.text}` : ''}`)
      else if (s.text) lines.push(`  await page.getByText(${js(s.text)}).first().click();`)
    } else if (s.t === 'input') {
      if (s.tag === 'select') lines.push(`  await page.selectOption(${js(s.sel)}, ${js(s.value)});`)
      else if (s.type === 'checkbox' || s.type === 'radio') lines.push(`  await page.check(${js(s.sel)});`)
      else lines.push(`  await page.fill(${js(s.sel)}, ${js(s.value)});`)
    } else if (s.t === 'key') {
      lines.push(`  await page.press(${js(s.sel || 'body')}, ${js(s.key)});`)
    }
  }
  lines.push("  await page.waitForLoadState('networkidle').catch(() => {});", '  // await browser.close();', '})();', '')
  return lines.join('\n')
}

export interface HttpCall {
  tool: 'http_request'
  args: { url: string; method: string; headers?: Record<string, string>; body?: string; body_type?: 'json' | 'form' | 'text' | 'none' }
  note: string
}

/** http_request 调用序列（接口请求，按时间顺序）；headers 已是占位符 */
export function toHttpSequence(rec: Recording): HttpCall[] {
  const out: HttpCall[] = []
  for (const r of rec.requests) {
    if (!isApiRequest(r)) continue
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(r.headers ?? {})) {
      const lk = k.toLowerCase()
      if (lk.startsWith(':') || ['host', 'content-length', 'connection', 'accept-encoding', 'cookie'].includes(lk)) continue
      headers[k] = v
    }
    const ct = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? ''
    const body_type: HttpCall['args']['body_type'] = !r.body ? 'none' : /json/i.test(ct) || /^\s*[[{]/.test(r.body) ? 'json' : /x-www-form-urlencoded/i.test(ct) ? 'form' : 'text'
    out.push({ tool: 'http_request', args: { url: r.url, method: r.method.toUpperCase(), headers: Object.keys(headers).length ? headers : undefined, body: r.body || undefined, body_type }, note: `${new Date(r.time).toLocaleTimeString('zh-CN', { hour12: false })} ${r.status ?? '-'} ${r.mime ?? ''}${r.tab ? ` [${r.tab}]` : ''}` })
  }
  return out
}

/** 步骤给人看的一行 */
export function describeStep(s: Step): string {
  switch (s.t) {
    case 'start':
      return `开始于 ${s.url}`
    case 'nav':
      return `跳转到 ${s.url}`
    case 'click':
      return `点击 ${s.tag ?? ''}${s.text ? `「${s.text}」` : ''} ${s.sel}`
    case 'input':
      return `输入 ${s.sel} = ${s.value.length > 40 ? s.value.slice(0, 40) + '…' : s.value}`
    case 'key':
      return `按键 ${s.key}${s.sel ? ` @ ${s.sel}` : ''}`
  }
}
