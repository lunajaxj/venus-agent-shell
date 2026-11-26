// 手机版和 Spark 上 luna-mcp 的通信（同源：页面在 /m/，接口在 /m/api/、/auth/、/search/）

export interface ToolCall {
  id: string
  name: string
  arguments: string
  status: 'running' | 'done' | 'error'
  statusLines: string[]
  result: string
  seconds?: number
}
export interface Msg {
  id: string
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  toolCalls?: ToolCall[]
  searchMode?: 'on' | 'deep'
  images?: { id: string; name: string }[]
  files?: { id: string; name: string; chars: number }[]
  error?: string
  createdAt: number
}
export interface Session {
  id: string
  title: string
  messages: Msg[]
  running?: boolean
}
export interface SessionItem {
  id: string
  title: string
  updatedAt: number
  running: boolean
}
export type SearchMode = 'off' | 'on' | 'deep'
/** 上传后 Spark 返回的附件信息 */
export interface Uploaded {
  id: string
  kind: 'image' | 'file'
  name: string
  chars?: number
}
/** 对话里显示图片用（<img> 带不了请求头，token 放在地址里） */
export const fileUrl = (id: string): string => `/m/api/files/${id}?token=${encodeURIComponent(getToken())}`
/** Spark 上服务守护（svc_guard.sh）写的状态 */
export interface Health {
  checked: string
  mode: string
  items: Record<string, { ok: boolean; note: string }>
  events: { t: string; what: string }[]
}
export interface Status {
  user: string
  model: string
  credit: { balance?: number; expires?: string; used_month?: number; warn?: string } | null
  health: Health | null
}
export type StreamEvent =
  | { type: 'user'; message: Msg }
  | { type: 'message'; message: Msg }
  | { type: 'delta' | 'reasoning'; id: string; delta: string }
  | { type: 'tool_start' | 'tool_done'; id: string; call: ToolCall }
  | { type: 'tool_status'; id: string; callId: string; line: string }
  | { type: 'drop'; id: string }
  | { type: 'captcha'; callId: string; text: string }
  | { type: 'done' }
  | { type: 'error'; error: string }

const KEY = 'venus.m.token'

export function getToken(): string {
  try {
    return localStorage.getItem(KEY) || ''
  } catch {
    return ''
  }
}
export function setToken(t: string): void {
  try {
    if (t) localStorage.setItem(KEY, t)
    else localStorage.removeItem(KEY)
  } catch {
    /* 隐私模式存不了：只在这次打开有效 */
  }
}

export class AuthError extends Error {}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken(), ...(init.headers || {}) } })
  if (r.status === 401) throw new AuthError('要先登录')
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || `出错了（${r.status}）`)
  return j as T
}

export const api = {
  login: async (username: string, password: string): Promise<void> => {
    const r = await fetch('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) })
    const j = await r.json().catch(() => ({}))
    if (!r.ok || !j.token) throw new Error(j.error || '登录失败')
    setToken(j.token)
  },
  status: () => call<Status>('/m/api/status'),
  /** 语音输入：录音原样发过去，Spark 上的语音识别服务转成文字 */
  stt: async (audio: Blob): Promise<string> => {
    const r = await fetch('/m/api/stt', { method: 'POST', headers: { 'Content-Type': audio.type || 'audio/webm', Authorization: 'Bearer ' + getToken() }, body: audio })
    if (r.status === 401) throw new AuthError('要先登录')
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || `语音识别失败（${r.status}）`)
    return j.text || ''
  },
  /** 上传图片或文件：内容原样发过去，文件名放在地址里 */
  upload: async (body: Blob, name: string): Promise<Uploaded> => {
    const r = await fetch('/m/api/upload?name=' + encodeURIComponent(name), {
      method: 'POST',
      headers: { 'Content-Type': body.type || 'application/octet-stream', Authorization: 'Bearer ' + getToken() },
      body
    })
    if (r.status === 401) throw new AuthError('要先登录')
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || `上传失败（${r.status}）`)
    return j as Uploaded
  },
  sessions: () => call<{ items: SessionItem[] }>('/m/api/sessions').then((j) => j.items),
  create: () => call<Session>('/m/api/sessions', { method: 'POST', body: '{}' }),
  get: (id: string) => call<Session>(`/m/api/sessions/${id}`),
  remove: (id: string) => call<unknown>(`/m/api/sessions/${id}`, { method: 'DELETE' }),
  /** spark-b 浏览器实时画面：切可控（能点）/ 只看 */
  browserControl: (on: boolean) => call<{ mode: string; left: number }>(`/m/api/browser/control?on=${on ? 1 : 0}`, { method: 'POST' }),
  stop: (id: string) => call<unknown>(`/m/api/sessions/${id}/stop`, { method: 'POST' })
}

/** spark-b 浏览器的实时画面（noVNC）：局域网 / ZeroTier 直连 A 的 6080 网关；
 *  公网入口走同域的 /novnc/（隧道把它转到 A 的 6080，见 deploy/spark-a/novnc_public.sh） */
export function vncUrl(): string | null {
  const q = 'autoconnect=1&reconnect=1&reconnect_delay=2000&resize=scale&path=novnc/websockify&view_only=0'
  return location.port === '8800' ? `http://${location.hostname}:6080/novnc/vnc.html?${q}` : `/novnc/vnc.html?${q}`
}

/** 读 SSE 事件流（发消息 / 重新接上正在生成的回答）。返回时流已结束（done / error / 断开）。 */
export async function stream(path: string, init: RequestInit, onEvent: (e: StreamEvent) => void, signal: AbortSignal): Promise<'ended' | 'notrunning'> {
  const r = await fetch(path, { ...init, signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken() } })
  if (r.status === 401) throw new AuthError('要先登录')
  if (!r.ok) {
    const j = await r.json().catch(() => ({}))
    throw new Error(j.error || `出错了（${r.status}）`)
  }
  if (!(r.headers.get('content-type') || '').includes('event-stream')) return 'notrunning'
  const reader = r.body!.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return 'ended'
    buf += dec.decode(value, { stream: true })
    let i: number
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i)
      buf = buf.slice(i + 2)
      for (const line of chunk.split('\n')) {
        if (line.startsWith('data:')) {
          try {
            onEvent(JSON.parse(line.slice(5)))
          } catch {
            /* 半截的行，忽略 */
          }
        }
      }
    }
  }
}
