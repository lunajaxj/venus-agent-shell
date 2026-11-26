/** 向渲染层请求用户确认（工具调用前 / 沙箱危险代码），供 agent 与 MCP elicitation 共用。 */
import { randomUUID } from 'crypto'
import type { BrowserWindow } from 'electron'
import type { ConfirmCode } from '@shared/types'

let win: BrowserWindow | null = null
const pending = new Map<string, (ok: boolean | null) => void>()

export function attach(w: BrowserWindow): void {
  win = w
}

/**
 * 正在执行的工具调用（agent 执行前设、执行后清）：MCP 工具（如 run_code）自己弹的确认只带一句省略过的说明，
 * 渲染层要显示完整代码就从这里取。
 */
let current: { name: string; args: Record<string, unknown> } | null = null
export function setCurrentCall(name: string | null, args?: Record<string, unknown>): void {
  current = name ? { name, args: args ?? {} } : null
}
export function currentCode(): ConfirmCode | undefined {
  return current ? extractCode(current.name, current.args) : undefined
}

const CODE_KEYS = ['code', 'content', 'body', 'script', 'js', 'sql', 'command', 'html', 'text']
const EXT_LANG: Record<string, string> = { py: 'python', js: 'javascript', mjs: 'javascript', ts: 'typescript', tsx: 'typescript', jsx: 'javascript', json: 'json', md: 'markdown', html: 'html', htm: 'html', css: 'css', sh: 'bash', ps1: 'powershell', sql: 'sql', yaml: 'yaml', yml: 'yaml', xml: 'xml', csv: 'plaintext', txt: 'plaintext' }

/** 从参数里挑出"代码 / 大段正文"字段（最长的那个、至少 120 字），连同语言给渲染层整段高亮显示，不省略 */
export function extractCode(name: string, args: Record<string, unknown>): ConfirmCode | undefined {
  let best: { key: string; text: string } | null = null
  for (const k of CODE_KEYS) {
    const v = args[k]
    if (typeof v === 'string' && v.length >= 120 && (!best || v.length > best.text.length)) best = { key: k, text: v }
  }
  if (!best) return undefined
  let lang = typeof args.language === 'string' ? args.language : ''
  if (!lang) {
    if (name === 'run_code') lang = 'python'
    else if (/^browser_eval/.test(name)) lang = 'javascript'
    else if (/^doc_/.test(name)) lang = 'markdown'
    else if (name === 'http_request' || /^api_/.test(name)) lang = args.body_type === 'json' ? 'json' : 'plaintext'
    else if (typeof args.path === 'string') lang = EXT_LANG[args.path.split('.').pop()?.toLowerCase() ?? ''] ?? 'plaintext'
    else lang = 'plaintext'
  }
  return { lang, text: best.text, label: best.key }
}

/** 返回 true 允许、false 拒绝、null 无法弹窗 / 取消。code = 完整代码（渲染层放可滚动高亮区，不省略） */
export function ask(message: string, title?: string, code?: ConfirmCode): Promise<boolean | null> {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) return resolve(null)
    const id = randomUUID()
    pending.set(id, resolve)
    win.webContents.send('confirm:request', { id, message, title, code })
  })
}

export function answer(id: string, ok: boolean | null): void {
  pending.get(id)?.(ok)
  pending.delete(id)
}
