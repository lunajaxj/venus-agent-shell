/**
 * 录制回放（Electron 侧）：browser_record_start / browser_record_stop / browser_replay。
 * 录：往当前标签注入捕获脚本（页面跳转后在 dom-ready 重新注入），事件经 console.debug 回到主进程；导航由 did-navigate 记；
 *     停止时把期间本会话的接口请求（敏感头换成占位符、已知 cookie 值回扫）一起存成 userData/luna/recordings/<时间>/：
 *     recording.json、replay.playwright.js、replay.http.json、README.md。
 * 放：local = 在右侧浏览器按选择器重放；http = 按 http_request 序列重放（占位符注入凭据）；playwright = 经 Spark 的 Playwright MCP 重放。
 */
import { app, type WebContents } from 'electron'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import * as browser from './browser'
import * as mcp from './mcp'
import * as vault from './vault'
import * as webapi from './webapi'
import { isSensitiveHeader, headerPlaceholder } from './vaultCore'
import { CAPTURE_JS, describeStep, parseEvent, toHttpSequence, toPlaywright, type HttpCall, type RecordedRequest, type Recording, type Step } from './recordCore'

interface Active {
  wc: WebContents
  startedAt: number
  steps: Step[]
  onConsole: (ev: any, ...rest: any[]) => void
  onNav: (_e: unknown, url: string) => void
  onReady: () => void
}

let active: Active | null = null

export function recordingsDir(): string {
  const d = join(app.getPath('userData'), 'luna', 'recordings')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

function stamp(t: number): string {
  const d = new Date(t)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

async function inject(wc: WebContents): Promise<void> {
  try {
    await wc.executeJavaScript(CAPTURE_JS, true)
  } catch {
    /* 页面禁止脚本 / 正在跳转 */
  }
}

export async function start(): Promise<string> {
  if (active) return `[录制] 已经在录了（从 ${new Date(active.startedAt).toLocaleTimeString('zh-CN', { hour12: false })} 起，${active.steps.length} 步）。先 browser_record_stop。`
  const wc = browser.toolWebContents()
  if (!wc) return '[录制] 没有打开的页面。先 browser_open 或让用户打开要录的页面。'
  const a: Active = {
    wc,
    startedAt: Date.now(),
    steps: [{ t: 'start', url: wc.getURL(), at: Date.now() }],
    onConsole: () => undefined,
    onNav: () => undefined,
    onReady: () => undefined
  }
  a.onConsole = (ev: any, ...rest: any[]) => {
    // Electron ≥ 32：ev.message；旧签名：(event, level, message, …)
    const msg: string = typeof ev?.message === 'string' ? ev.message : typeof rest[1] === 'string' ? rest[1] : ''
    const step = parseEvent(msg)
    if (step) a.steps.push(step)
  }
  a.onNav = (_e, url) => {
    const last = a.steps[a.steps.length - 1]
    if (!(last && last.t === 'nav' && last.url === url)) a.steps.push({ t: 'nav', url, at: Date.now() })
  }
  a.onReady = () => void inject(wc)
  wc.on('console-message', a.onConsole as any)
  wc.on('did-navigate', a.onNav as any)
  wc.on('dom-ready', a.onReady)
  active = a
  await inject(wc)
  return `[录制] 开始录制，当前页 ${wc.getURL()}。接下来用户在右侧浏览器里的点击、输入、回车、页面跳转和期间的接口请求都会记下来；做完后调用 browser_record_stop 生成 Playwright 脚本和 http_request 序列。（密码框的值不会记录，请求头里的 Cookie / token 存成占位符）`
}

export async function stop(): Promise<string> {
  const a = active
  if (!a) return '[录制] 没有在录制。先 browser_record_start。'
  active = null
  const wc = a.wc
  try {
    wc.removeListener('console-message', a.onConsole as any)
    wc.removeListener('did-navigate', a.onNav as any)
    wc.removeListener('dom-ready', a.onReady)
    if (!wc.isDestroyed()) await wc.executeJavaScript('window.__venusRec = false; true', true).catch(() => undefined)
  } catch {
    /* 忽略 */
  }
  const stoppedAt = Date.now()
  // 期间本会话所有标签的请求
  const got = browser.activeRequests(undefined, 5000)
  const reqs: RecordedRequest[] = []
  for (const q of got?.requests ?? []) {
    if (q.time < a.startedAt - 500 || q.time > stoppedAt) continue
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(q.reqHeaders ?? {})) {
      if (isSensitiveHeader(k) && v) {
        const ph = headerPlaceholder(q.id, k)
        vault.remember(ph, v)
        headers[k] = ph
      } else headers[k] = v
    }
    reqs.push({ method: q.method, url: await vault.scrub(q.url), status: q.status, mime: q.mime, type: q.type, time: q.time, headers, body: q.postData ? await vault.scrub(q.postData) : undefined, tab: q.tab })
  }
  const name = stamp(a.startedAt)
  const rec: Recording = { name, startedAt: a.startedAt, stoppedAt, startUrl: (a.steps[0] as { url: string }).url, steps: a.steps, requests: reqs }
  const dir = join(recordingsDir(), name)
  mkdirSync(dir, { recursive: true })
  const http = toHttpSequence(rec)
  writeFileSync(join(dir, 'recording.json'), JSON.stringify(rec, null, 2), 'utf-8')
  writeFileSync(join(dir, 'replay.playwright.js'), toPlaywright(rec), 'utf-8')
  writeFileSync(join(dir, 'replay.http.json'), JSON.stringify(http, null, 2), 'utf-8')
  const summary = [`# 录制 ${name}`, '', `起点：${rec.startUrl}`, `时长：${Math.round((stoppedAt - a.startedAt) / 1000)} 秒，${a.steps.length} 步，接口请求 ${http.length} 条（共抓到 ${reqs.length} 条请求）`, '', '## 步骤', ...a.steps.map((s, i) => `${i + 1}. ${describeStep(s)}`), '', '## 接口', ...http.map((h) => `- ${h.args.method} ${h.args.url}  ${h.note}`), '', '产物：replay.playwright.js（Playwright 脚本）、replay.http.json（http_request 调用序列，凭据是占位符）。回放：browser_replay(name=' + name + ', mode=local|http|playwright)。'].join('\n')
  writeFileSync(join(dir, 'README.md'), summary, 'utf-8')
  return `[录制] 已停止并保存到 ${dir}\n${summary}`
}

export function list(): string[] {
  const d = recordingsDir()
  return readdirSync(d).filter((f) => existsSync(join(d, f, 'recording.json'))).sort().reverse()
}

function load(name: string): Recording {
  const file = join(recordingsDir(), name, 'recording.json')
  if (!existsSync(file)) throw new Error(`没有叫 ${name} 的录制。已有：${list().slice(0, 10).join('、') || '无'}`)
  return JSON.parse(readFileSync(file, 'utf-8')) as Recording
}

/** 回放 */
export async function replay(name: string, mode: 'local' | 'http' | 'playwright' = 'local'): Promise<string> {
  if (!name) return `[回放] 没有给录制名。已有录制（新→旧）：${list().slice(0, 10).join('、') || '无'}`
  let rec: Recording
  try {
    rec = load(name)
  } catch (e: any) {
    return `[回放] ${e?.message ?? e}`
  }
  const lines: string[] = [`[回放 ${name}，模式 ${mode}]`]
  if (mode === 'http') {
    const seq = toHttpSequence(rec)
    if (!seq.length) return `[回放 ${name}] 这次录制里没有接口请求。`
    for (const c of seq) {
      const sub = await vault.substitute(c.args)
      if (sub.missing.length) {
        lines.push(`✗ ${c.args.method} ${c.args.url}：${vault.missingText(sub.missing)}`)
        continue
      }
      const r = await webapi.request({ url: sub.value.url, method: sub.value.method, headers: sub.value.headers, body: sub.value.body, bodyType: sub.value.body_type })
      lines.push(`${r.ok ? '✓' : '✗'} ${c.args.method} ${c.args.url} → ${r.status || r.error || '-'}（${r.bytes} 字节）${r.body ? `\n    ${(await vault.scrub(r.body)).replace(/\s+/g, ' ').slice(0, 200)}` : ''}`)
    }
    lines.push(`共 ${seq.length} 条；要看某条完整响应，用 http_request 单独发（参数见 replay.http.json）。`)
    return lines.join('\n')
  }
  if (mode === 'playwright') {
    const nav = mcp.serverOf('browser_navigate')
    const ev = mcp.serverOf('browser_evaluate')
    if (!nav || !ev) return `[回放 ${name}] Spark 上的 Playwright MCP 没有 browser_navigate / browser_evaluate 工具，没法远程回放。脚本在 ${join(recordingsDir(), name, 'replay.playwright.js')}，可在装了 playwright 的环境里 node 运行；或用 mode=local 在右侧浏览器回放。`
    const meta = { user_id: 'luna' }
    const call = async (tool: string, args: Record<string, unknown>): Promise<string> => {
      const r = await mcp.callTool(tool, args, meta)
      return (r.isError ? '✗ ' : '✓ ') + r.text.replace(/\s+/g, ' ').slice(0, 120)
    }
    for (const s of rec.steps) {
      try {
        if (s.t === 'start' || s.t === 'nav') lines.push(`${describeStep(s)} → ${await call('browser_navigate', { url: s.url })}`)
        else if (s.t === 'click') lines.push(`${describeStep(s)} → ${await call('browser_evaluate', { function: `() => { const el = document.querySelector(${JSON.stringify(s.sel)}); if (!el) return 'not found'; el.click(); return 'clicked'; }` })}`)
        else if (s.t === 'input') lines.push(`${describeStep(s)} → ${await call('browser_evaluate', { function: `() => { const el = document.querySelector(${JSON.stringify(s.sel)}); if (!el) return 'not found'; const d = Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value'); if (d && d.set) d.set.call(el, ${JSON.stringify(s.value)}); else el.value = ${JSON.stringify(s.value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; }` })}`)
        else if (s.t === 'key') lines.push(`${describeStep(s)} → ${await call('browser_press_key', { key: s.key })}`)
      } catch (e: any) {
        lines.push(`${describeStep(s)} → ✗ ${String(e?.message ?? e).slice(0, 120)}`)
      }
      await new Promise((r) => setTimeout(r, 600))
    }
    return lines.join('\n')
  }
  // local：在右侧浏览器重放
  for (const s of rec.steps) {
    let r = ''
    if (s.t === 'start' || s.t === 'nav') {
      const p = await browser.openAndRead(s.url, 1500)
      r = p ? `✓ ${p.title || p.url}` : '✗ 打不开'
    } else if (s.t === 'click') {
      const a = await browser.clickActive(undefined, s.sel || undefined, s.sel ? undefined : s.text)
      if (/点击失败/.test(a.text) && s.text) r = (await browser.clickActive(undefined, undefined, s.text)).text
      else r = a.text
    } else if (s.t === 'input') {
      if (s.value === '{{secret:password}}') r = '跳过（密码没有录制）'
      else {
        const sub = await vault.substitute(s.value)
        r = await browser.typeActive(sub.value, undefined, s.sel)
      }
    } else if (s.t === 'key') r = (await browser.pressKey(s.key)).text
    lines.push(`${describeStep(s)} → ${r.replace(/\s+/g, ' ').slice(0, 160)}`)
  }
  return lines.join('\n')
}

export type { HttpCall }
