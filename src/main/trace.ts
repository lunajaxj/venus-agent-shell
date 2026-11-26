/**
 * browser_trace_request：在当前页面布一个"请求断点"（CDP DOMDebugger.setXHRBreakpoint，XHR 和 fetch 都覆盖），
 * 下一次 URL 含关键字的请求发出时捕获调用栈并立刻恢复执行（不卡页面），返回栈帧和每帧前后的源码片段。
 * 可选注入 fetch / XMLHttpRequest.open 包装做兜底（站点早早把 fetch 存成局部变量时 XHR 断点也照样生效，一般不需要）。
 */
import type { WebContents } from 'electron'
import { toolWebContents } from './browser'
import { formatCapture, snippetAt, type Capture, type Frame } from './traceCore'

interface Trace {
  keyword: string
  wcId: number
  armedAt: number
  captures: Capture[]
  scripts: Map<string, { url: string; sourceMapURL?: string }>
  sources: Map<string, string>
  handler: (e: unknown, method: string, params: any) => void
}

const traces = new Map<number, Trace>()

const WRAPPER_JS = (kw: string): string => `(() => { window.__venusTraceKw = ${JSON.stringify(kw)}; if (window.__venusTraceWrap) return 'already'; window.__venusTraceWrap = true;
  const of = window.fetch; window.fetch = function (input, init) { try { const u = typeof input === 'string' ? input : (input && input.url) || ''; if (window.__venusTraceKw && u.includes(window.__venusTraceKw)) { window.__venusTraceUrl = u; debugger; } } catch (_) {} return of.apply(this, arguments); };
  const oo = XMLHttpRequest.prototype.open; XMLHttpRequest.prototype.open = function (m, u) { try { if (window.__venusTraceKw && String(u).includes(window.__venusTraceKw)) { window.__venusTraceUrl = String(u); debugger; } } catch (_) {} return oo.apply(this, arguments); };
  return 'ok'; })()`

async function cdp(wc: WebContents, method: string, params?: object): Promise<any> {
  return wc.debugger.sendCommand(method, params)
}

async function disarm(wc: WebContents): Promise<void> {
  const t = traces.get(wc.id)
  if (!t) return
  traces.delete(wc.id)
  try {
    wc.debugger.removeListener('message', t.handler as any)
  } catch {
    /* 忽略 */
  }
  try {
    await cdp(wc, 'DOMDebugger.removeXHRBreakpoint', { url: t.keyword })
  } catch {
    /* 忽略 */
  }
  try {
    await cdp(wc, 'Debugger.disable')
  } catch {
    /* 忽略 */
  }
  try {
    await wc.executeJavaScript('window.__venusTraceKw = ""; true', true)
  } catch {
    /* 忽略 */
  }
}

async function arm(wc: WebContents, keyword: string, injectWrapper: boolean): Promise<Trace> {
  const existing = traces.get(wc.id)
  if (existing && existing.keyword === keyword) return existing
  if (existing) await disarm(wc)
  const t: Trace = { keyword, wcId: wc.id, armedAt: Date.now(), captures: [], scripts: new Map(), sources: new Map(), handler: () => undefined }
  t.handler = (_e, method, params) => {
    if (method === 'Debugger.scriptParsed') {
      t.scripts.set(String(params.scriptId), { url: params.url || '', sourceMapURL: params.sourceMapURL || undefined })
      return
    }
    if (method !== 'Debugger.paused') return
    void (async () => {
      try {
        const frames: Frame[] = ((params.callFrames as any[]) ?? []).slice(0, 15).map((f) => {
          const sid = String(f.location?.scriptId ?? '')
          const sc = t.scripts.get(sid)
          return { functionName: String(f.functionName ?? ''), url: String(f.url || sc?.url || ''), scriptId: sid, line: Number(f.location?.lineNumber ?? 0), column: Number(f.location?.columnNumber ?? 0), sourceMapURL: sc?.sourceMapURL }
        })
        let url = String(params.data?.url ?? '')
        if (!url && params.callFrames?.[0]?.callFrameId) {
          try {
            const r = await cdp(wc, 'Debugger.evaluateOnCallFrame', { callFrameId: params.callFrames[0].callFrameId, expression: 'String(window.__venusTraceUrl || "")', returnByValue: true })
            url = String(r?.result?.value ?? '')
          } catch {
            /* 忽略 */
          }
        }
        const reason = String(params.reason ?? '')
        // 不是我们要的（别的 debugger 语句、异常暂停）：直接恢复
        const ours = reason === 'XHR' || reason === 'EventListener' || (reason === 'other' && url.includes(keyword)) || url.includes(keyword)
        if (ours) {
          const last = t.captures[t.captures.length - 1]
          if (!(last && last.url === url && Date.now() - last.time < 500)) t.captures.push({ url, reason, time: Date.now(), frames: frames.filter((f, i) => i > 0 || f.url || f.functionName) })
          if (t.captures.length > 10) t.captures.splice(0, t.captures.length - 10)
        }
      } finally {
        try {
          await cdp(wc, 'Debugger.resume')
        } catch {
          /* 忽略 */
        }
      }
    })()
  }
  wc.debugger.on('message', t.handler as any)
  traces.set(wc.id, t)
  await cdp(wc, 'Debugger.enable')
  await cdp(wc, 'DOMDebugger.setXHRBreakpoint', { url: keyword })
  if (injectWrapper) {
    try {
      await wc.executeJavaScript(WRAPPER_JS(keyword), true)
    } catch {
      /* 页面禁止脚本 */
    }
  }
  return t
}

async function render(wc: WebContents, t: Trace, cap: Capture): Promise<string> {
  const snippets: { frame: Frame; snippet: ReturnType<typeof snippetAt> }[] = []
  for (const f of cap.frames.slice(0, 6)) {
    if (!f.scriptId) continue
    let src = t.sources.get(f.scriptId)
    if (src === undefined) {
      try {
        const r = await cdp(wc, 'Debugger.getScriptSource', { scriptId: f.scriptId })
        src = String(r?.scriptSource ?? '')
      } catch {
        src = ''
      }
      t.sources.set(f.scriptId, src)
    }
    if (!src) continue
    snippets.push({ frame: f, snippet: snippetAt(src, f.line, f.column, 20) })
  }
  return formatCapture(cap, snippets, t.keyword)
}

/**
 * 布断点并等最多 timeoutMs；抓到就返回栈和源码；没抓到断点保留，下次同关键字再调直接取结果。stop=true 撤掉断点。
 */
export async function traceRequest(keyword: string, timeoutMs = 15_000, stop = false, injectWrapper = false): Promise<string> {
  const wc = toolWebContents()
  if (!wc) return '[调用栈] 没有打开的页面。'
  if (stop) {
    const had = traces.has(wc.id)
    await disarm(wc)
    return had ? '[调用栈] 已撤掉这个页面上的请求断点。' : '[调用栈] 这个页面上没有布过断点。'
  }
  const kw = keyword.trim()
  if (!kw) return '[调用栈] 没有给 URL 关键字。'
  let t: Trace
  try {
    t = await arm(wc, kw, injectWrapper)
  } catch (e: any) {
    return `[调用栈] 布断点失败：${String(e?.message ?? e).slice(0, 200)}（页面可能刚刷新，稍后再试）`
  }
  const limit = Math.max(1000, Math.min(timeoutMs || 15_000, 60_000))
  const t0 = Date.now()
  const seen = t.captures.length
  while (Date.now() - t0 < limit && t.captures.length === seen && t.captures.length === 0) await new Promise((r) => setTimeout(r, 200))
  const cap = t.captures[t.captures.length - 1]
  if (!cap) {
    return `[调用栈] 等了 ${Math.round(limit / 1000)} 秒，URL 含"${kw}"的请求还没发出。断点已布下并保留（XHR 和 fetch 都覆盖）：现在用 browser_click / browser_eval 触发那个请求，然后再调一次 browser_trace_request（同一关键字）直接取栈；不需要了就 stop=true 撤掉。${injectWrapper ? '' : '站点如果把 fetch 存成了局部变量导致抓不到，可以加 inject_wrapper=true 再试。'}`
  }
  const text = await render(wc, t, cap)
  return `${text}\n\n（断点仍保留，共抓到 ${t.captures.length} 次；再触发会覆盖为最新一次。不需要了就 browser_trace_request(url_keyword="${kw}", stop=true)）`
}
