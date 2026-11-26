/**
 * browser_trace_request 的纯逻辑：调用栈格式化、源码片段提取（压缩过的长行先美化再定位）。
 * 不依赖 Electron，tests/unit/trace.test.ts 直接测。
 */
import * as beautifyNs from 'js-beautify'

const beautifyJs = (code: string): string => {
  const ns = beautifyNs as unknown as { js?: (s: string, o?: object) => string; default?: { js?: (s: string, o?: object) => string } }
  const fn = ns.js ?? ns.default?.js
  return fn ? fn(code, { indent_size: 2, max_preserve_newlines: 2 }) : code
}

export interface Frame {
  functionName: string
  url: string
  scriptId: string
  /** 0 起 */
  line: number
  column: number
  sourceMapURL?: string
}

export interface Capture {
  /** 触发断点的请求地址 */
  url: string
  reason: string
  time: number
  frames: Frame[]
}

/** 栈帧列表：#0 最靠近请求发出点 */
export function formatFrames(frames: Frame[]): string {
  if (!frames.length) return '（没有栈帧）'
  return frames.map((f, i) => `#${i} ${f.functionName || '(匿名)'}  ${f.url || '(内联/eval)'}:${f.line + 1}:${f.column + 1}${f.sourceMapURL ? `  [有 source map: ${f.sourceMapURL.slice(0, 80)}]` : ''}`).join('\n')
}

export interface Snippet {
  text: string
  /** 这一行很长（压缩过）→ 取列附近 ±1500 字美化后展示 */
  beautified: boolean
  /** 标记行在片段里有没有定位到 */
  located: boolean
}

/**
 * 某帧前后 context 行的源码。普通源码直接按行取；压缩过的长行（> 400 字）取列前后 1500 字美化后，
 * 用列后面 20 个非空白字符去美化结果里找标记行。
 */
export function snippetAt(source: string, line: number, column: number, context = 20): Snippet {
  const lines = String(source ?? '').split('\n')
  const L = lines[line] ?? ''
  const mark = (arr: string[], idx: number, base: number): string => arr.map((l, i) => `${i === idx ? '→' : ' '} ${String(base + i + 1).padStart(5)} | ${l}`).join('\n')
  if (L.length <= 400) {
    const start = Math.max(0, line - context)
    const end = Math.min(lines.length, line + context + 1)
    return { text: mark(lines.slice(start, end), line - start, start), beautified: false, located: line < lines.length }
  }
  const from = Math.max(0, column - 1500)
  const to = Math.min(L.length, column + 1500)
  let frag = L.slice(from, to)
  let ok = true
  try {
    frag = beautifyJs(frag)
  } catch {
    ok = false
  }
  const out = frag.split('\n')
  // 列后面的字符去掉空白当探针：美化会把一行拆成几行，所以从 20 字逐步缩到 10 字，取第一个命中（再短会误中别的 function）
  const probe = L.slice(column, column + 60).replace(/\s+/g, '').slice(0, 20)
  let idx = -1
  const stripped = out.map((l) => l.replace(/\s+/g, ''))
  for (let n = probe.length; n >= 10 && idx < 0; n -= 2) {
    const p = probe.slice(0, n)
    idx = stripped.findIndex((l) => l.includes(p))
  }
  const center = idx >= 0 ? idx : Math.floor(out.length / 2)
  const start = Math.max(0, center - context)
  const end = Math.min(out.length, center + context + 1)
  const header = `（第 ${line + 1} 行是压缩过的长行，共 ${L.length} 字；下面是第 ${column + 1} 列附近 ±1500 字${ok ? '美化后' : ''}的片段，行号是片段内的）`
  return { text: `${header}\n${mark(out.slice(start, end), idx >= 0 ? idx - start : -1, start)}`, beautified: ok, located: idx >= 0 }
}

/** 整份结果 */
export function formatCapture(cap: Capture, snippets: { frame: Frame; snippet: Snippet }[], keyword: string): string {
  const when = new Date(cap.time).toLocaleTimeString('zh-CN', { hour12: false })
  const parts = [`[调用栈] 关键字"${keyword}"的请求在 ${when} 发出（断点原因 ${cap.reason}）：${cap.url}`, `栈帧（#0 最靠近发请求的地方，往下是调用它的代码）：\n${formatFrames(cap.frames)}`]
  for (const { frame, snippet } of snippets) {
    parts.push(`—— ${frame.functionName || '(匿名)'} @ ${frame.url || '(内联)'}:${frame.line + 1}:${frame.column + 1}${snippet.located ? '' : '（没能精确定位到标记行）'}\n${snippet.text}`)
  }
  parts.push('怎么用：从 #0 往上找"拼参数 / 算签名"的那一帧（通常是第 1～3 帧里带 sign、token、encrypt、md5、sha 字样的函数）；要看整个文件用 js_beautify(url=…)，要动态拿到函数的输入输出用 browser_eval 挂钩。')
  return parts.join('\n\n')
}
