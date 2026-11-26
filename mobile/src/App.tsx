import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, ArrowUp, Brain, Camera, ChevronDown, ChevronRight, FileText, Globe, Image as ImageIcon, Loader2, LogOut, Menu, Mic, Plus, Square, Trash2, X } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api, AuthError, fileUrl, vncUrl, getToken, setToken, stream, type Msg, type SearchMode, type Session, type SessionItem, type Status, type StreamEvent } from './api'
import ToolView from './ToolView'

const MODES: { key: SearchMode; label: string; desc: string }[] = [
  { key: 'off', label: '自动', desc: '模型觉得需要时自己搜' },
  { key: 'on', label: '联网', desc: '每次先搜再答，附来源链接' },
  { key: 'deep', label: '深度搜索', desc: '至少搜 3 轮再读原文核对，1～3 分钟' }
]

function pref<T extends string>(k: string, def: T): T {
  try {
    return (localStorage.getItem(k) as T) || def
  } catch {
    return def
  }
}
function savePref(k: string, v: string): void {
  try {
    localStorage.setItem(k, v)
  } catch {
    /* 存不了就只在这次有效 */
  }
}

/* ------------------------------------------------------------------ 登录 */
function Login({ onDone }: { onDone: () => void }): JSX.Element {
  const [u, setU] = useState('')
  const [p, setP] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const go = async (): Promise<void> => {
    setBusy(true)
    setErr('')
    try {
      await api.login(u.trim(), p)
      onDone()
    } catch (e: any) {
      setErr(String(e?.message ?? e))
    }
    setBusy(false)
  }
  return (
    <div className="safe-top flex h-full flex-col items-center justify-center px-8">
      <img src="/m/icon-512.png" className="mb-4 h-16 w-16 rounded-2xl" alt="" />
      <div className="mb-6 font-serif text-[26px] font-semibold">Venus</div>
      <input className="mb-3 w-full rounded-xl border border-line bg-card px-4 py-3" placeholder="用户名" autoCapitalize="none" value={u} onChange={(e) => setU(e.target.value)} />
      <input className="mb-3 w-full rounded-xl border border-line bg-card px-4 py-3" placeholder="密码" type="password" value={p} onChange={(e) => setP(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} />
      {err && <div className="mb-3 text-[13px] text-red-500">{err}</div>}
      <button className="w-full rounded-xl bg-accent py-3 font-medium text-white disabled:opacity-50" disabled={busy || !u || !p} onClick={go}>
        {busy ? '登录中…' : '登录'}
      </button>
      <div className="mt-4 text-center text-[12px] text-ink-3">用 Venus 电脑版的账号登录</div>
    </div>
  )
}

/* ------------------------------------------------------------------ 一条消息 */
function Thinking({ text, live }: { text: string; live: boolean }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="my-1.5 rounded-xl bg-[var(--c-think)] text-[13px] text-ink-2">
      <button className="flex w-full items-center gap-1.5 px-3 py-1.5" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Brain size={13} className={live ? 'text-accent' : ''} />
        {live ? '正在思考…' : `思考过程 ${text.length} 字`}
      </button>
      {open && <div className="whitespace-pre-wrap px-3 pb-2 leading-6">{text}</div>}
    </div>
  )
}

const fmtChars = (n: number): string => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万字` : `${n} 字`)

/** 手机拍的照片动辄 4000 像素、好几 MB：先缩到长边 1600、转 JPEG 再传，省流量，模型看着也够清楚 */
async function shrinkImage(f: File): Promise<Blob> {
  let bmp: ImageBitmap
  try {
    bmp = await createImageBitmap(f, { imageOrientation: 'from-image' } as any)
  } catch {
    throw new Error(`「${f.name}」这个图片格式手机浏览器打不开，换成 JPG / PNG 再试`)
  }
  const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height))
  if (k === 1 && f.size < 1.5e6 && /^image\/(jpeg|png|webp)$/.test(f.type)) return f
  const c = document.createElement('canvas')
  c.width = Math.round(bmp.width * k)
  c.height = Math.round(bmp.height * k)
  const g = c.getContext('2d')!
  g.fillStyle = '#fff'
  g.fillRect(0, 0, c.width, c.height)
  g.drawImage(bmp, 0, 0, c.width, c.height)
  return await new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('图片压缩失败'))), 'image/jpeg', 0.86))
}

interface Pending {
  key: string
  kind: 'image' | 'file'
  name: string
  preview?: string
  state: 'up' | 'ok' | 'err'
  id?: string
  chars?: number
  error?: string
}

const FILE_ACCEPT =
  '.pdf,.docx,.xlsx,.xlsm,.pptx,.txt,.md,.csv,.tsv,.json,.xml,.html,.htm,.log,.yaml,.yml,.ini,.py,.js,.ts,.tsx,.jsx,.java,.c,.cpp,.h,.go,.rs,.sql,.sh,.css,application/pdf,text/*'

function MessageView({ m, live }: { m: Msg; live: boolean }): JSX.Element {
  if (m.role === 'user') {
    return (
      <div className="my-3 flex flex-col items-end">
        {!!m.images?.length && (
          <div className="mb-1 flex max-w-[85%] flex-wrap justify-end gap-1.5">
            {m.images.map((im) => (
              <a key={im.id} href={fileUrl(im.id)} target="_blank" rel="noreferrer">
                <img src={fileUrl(im.id)} alt={im.name} className="h-28 max-w-[60vw] rounded-xl border border-line object-cover" />
              </a>
            ))}
          </div>
        )}
        {!!m.files?.length && (
          <div className="mb-1 flex max-w-[85%] flex-col items-end gap-1">
            {m.files.map((f) => (
              <div key={f.id} className="flex items-center gap-1.5 rounded-xl border border-line bg-card px-2.5 py-1.5 text-[13px]">
                <FileText size={14} className="shrink-0 text-accent" />
                <span className="truncate">{f.name}</span>
                <span className="shrink-0 text-[11px] text-ink-3">{fmtChars(f.chars)}</span>
              </div>
            ))}
          </div>
        )}
        <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-bubble px-3.5 py-2 text-[15.5px] leading-7">{m.content}</div>
        {m.searchMode && <div className="mt-0.5 text-[11px] text-ink-3">🌐 {m.searchMode === 'deep' ? '深度搜索' : '联网'}</div>}
      </div>
    )
  }
  return (
    <div className="my-2">
      {m.reasoning ? <Thinking text={m.reasoning} live={live && !m.content && !(m.toolCalls || []).length} /> : null}
      {(m.toolCalls || []).map((c) => (
        <ToolView key={c.id} c={c} />
      ))}
      {m.content ? (
        <div className={`md text-[15.5px] ${live ? 'caret' : ''}`}>
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a> }}>
            {m.content}
          </ReactMarkdown>
        </div>
      ) : live && !(m.toolCalls || []).some((c) => c.status === 'running') && !m.reasoning ? (
        <div className="caret text-ink-3" />
      ) : null}
      {m.error && <div className="mt-1 rounded-lg bg-red-500/10 px-3 py-2 text-[13px] text-red-500">出错了：{m.error}</div>}
    </div>
  )
}

/* ------------------------------------------------------------------ 主界面 */
export default function App(): JSX.Element {
  const [authed, setAuthed] = useState(!!getToken())
  const [items, setItems] = useState<SessionItem[]>([])
  const [cur, setCur] = useState<Session | null>(null)
  const [drawer, setDrawer] = useState(false)
  // 以图搜图碰上 Google 人机验证：提示条 + 全屏实时画面（用户自己点验证）
  const [captcha, setCaptcha] = useState<string | null>(null)
  const [vnc, setVnc] = useState(false)
  const [text, setText] = useState('')
  const [mode, setMode] = useState<SearchMode>(pref('venus.m.search', 'off'))
  const [thinking, setThinking] = useState(pref('venus.m.thinking', 'on') === 'on')
  const [menu, setMenu] = useState(false)
  const [running, setRunning] = useState(false)
  const [status, setStatus] = useState<Status | null>(null)
  const [rec, setRec] = useState<'idle' | 'rec' | 'busy'>('idle')
  const recorder = useRef<MediaRecorder | null>(null)
  const ta = useRef<HTMLTextAreaElement>(null)
  const [atts, setAtts] = useState<Pending[]>([])
  const [plus, setPlus] = useState(false)
  const camIn = useRef<HTMLInputElement>(null)
  const picIn = useRef<HTMLInputElement>(null)
  const fileIn = useRef<HTMLInputElement>(null)

  /** 选了图片 / 文件：马上开始上传，输入框上面显示进度和预览 */
  const addFiles = (list: FileList | null): void => {
    setPlus(false)
    const fs = Array.from(list || []).slice(0, 10)
    for (const f of fs) {
      const isImg = f.type.startsWith('image/')
      const key = Math.random().toString(36).slice(2)
      const item: Pending = { key, kind: isImg ? 'image' : 'file', name: f.name || (isImg ? 'photo.jpg' : 'file'), state: 'up', preview: isImg ? URL.createObjectURL(f) : undefined }
      setAtts((a) => [...a, item].slice(-10))
      ;(async () => {
        try {
          const body = isImg ? await shrinkImage(f) : f
          const r = await api.upload(body, isImg ? item.name.replace(/\.\w+$/, '') + '.jpg' : item.name)
          setAtts((a) => a.map((x) => (x.key === key ? { ...x, state: 'ok', id: r.id, chars: r.chars } : x)))
        } catch (e: any) {
          if (e instanceof AuthError) fail(e)
          setAtts((a) => a.map((x) => (x.key === key ? { ...x, state: 'err', error: String(e?.message ?? e) } : x)))
        }
      })()
    }
  }
  const dropAtt = (key: string): void =>
    setAtts((a) => {
      const x = a.find((y) => y.key === key)
      if (x?.preview) URL.revokeObjectURL(x.preview)
      return a.filter((y) => y.key !== key)
    })
  const readyAtts = atts.filter((a) => a.state === 'ok')
  const uploading = atts.some((a) => a.state === 'up')
  const canSend = (!!text.trim() || readyAtts.length > 0) && !uploading

  /** 语音输入：点一下开始录，再点一下停止并识别，结果接在输入框后面 */
  const toggleRec = async (): Promise<void> => {
    if (rec === 'rec') {
      recorder.current?.stop()
      return
    }
    if (rec === 'busy') return
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setErr('语音输入要用 https 地址打开（https://venus.example.org/m/），局域网的 http 地址浏览器不给用麦克风')
      return
    }
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m)) || ''
      const mr = new MediaRecorder(st, mime ? { mimeType: mime } : undefined)
      const chunks: Blob[] = []
      mr.ondataavailable = (e) => e.data.size && chunks.push(e.data)
      mr.onstop = async () => {
        st.getTracks().forEach((t) => t.stop())
        setRec('busy')
        try {
          const t = await api.stt(new Blob(chunks, { type: (mr.mimeType || mime || 'audio/webm').split(';')[0] }))
          if (t) setText((x) => (x ? x + ' ' : '') + t)
          else setErr('没听清，再说一次试试')
        } catch (e) {
          fail(e)
        }
        setRec('idle')
        setTimeout(() => {
          const el = ta.current
          if (el) {
            el.style.height = 'auto'
            el.style.height = Math.min(el.scrollHeight, 144) + 'px'
          }
        }, 0)
      }
      recorder.current = mr
      mr.start()
      setRec('rec')
    } catch (e: any) {
      setErr(e?.name === 'NotAllowedError' ? '没有麦克风权限：在浏览器设置里允许这个网站使用麦克风' : '打不开麦克风：' + String(e?.message ?? e))
    }
  }
  const [err, setErr] = useState('')
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const abort = useRef<AbortController | null>(null)
  const curId = useRef<string | null>(null)

  const fail = useCallback((e: any) => {
    if (e instanceof AuthError) {
      setToken('')
      setAuthed(false)
    } else if (e?.name !== 'AbortError') setErr(String(e?.message ?? e))
  }, [])

  const refreshList = useCallback(() => api.sessions().then(setItems).catch(fail), [fail])

  /** 把一个事件合进当前会话 */
  const apply = useCallback((ev: StreamEvent) => {
    if (ev.type === 'captcha') setCaptcha(ev.text)
    else if (ev.type === 'tool_done' || ev.type === 'done' || ev.type === 'error') setCaptcha(null)
    setCur((s) => {
      if (!s) return s
      let msgs = s.messages
      const upd = (id: string, f: (m: Msg) => Msg): Msg[] => msgs.map((m) => (m.id === id ? f(m) : m))
      switch (ev.type) {
        case 'user': {
          // 重新接上时会从这一轮的开头重放：先把这一轮已有的部分截掉
          const i = msgs.findIndex((m) => m.id === ev.message.id || m.id === 'pending')
          msgs = [...(i >= 0 ? msgs.slice(0, i) : msgs), ev.message]
          // 第一条问题就是会话标题（服务器也是这么取的），不用等答完
          if (!msgs.slice(0, -1).some((m) => m.role === 'user')) return { ...s, title: ev.message.content.replace(/\s+/g, ' ').slice(0, 30), messages: msgs }
          break
        }
        case 'message':
          msgs = msgs.some((m) => m.id === ev.message.id) ? msgs : [...msgs, { ...ev.message, toolCalls: [] }]
          break
        case 'drop':
          // 模型这一步什么都没回（后台会提醒它重来），把空的那条去掉
          msgs = msgs.filter((m) => m.id !== ev.id)
          break
        case 'delta':
          msgs = upd(ev.id, (m) => ({ ...m, content: (m.content || '') + ev.delta }))
          break
        case 'reasoning':
          msgs = upd(ev.id, (m) => ({ ...m, reasoning: (m.reasoning || '') + ev.delta }))
          break
        case 'tool_start':
          msgs = upd(ev.id, (m) => ({ ...m, toolCalls: [...(m.toolCalls || []).filter((c) => c.id !== ev.call.id), ev.call] }))
          break
        case 'tool_status':
          msgs = upd(ev.id, (m) => ({ ...m, toolCalls: (m.toolCalls || []).map((c) => (c.id === ev.callId ? { ...c, statusLines: [...c.statusLines, ev.line] } : c)) }))
          break
        case 'tool_done':
          msgs = upd(ev.id, (m) => ({ ...m, toolCalls: (m.toolCalls || []).map((c) => (c.id === ev.call.id ? ev.call : c)) }))
          break
        case 'error': {
          const last = [...msgs].reverse().find((m) => m.role === 'assistant')
          if (last) msgs = upd(last.id, (m) => ({ ...m, error: ev.error }))
          break
        }
      }
      return { ...s, messages: msgs }
    })
  }, [])

  /** 跟着一个正在生成的会话（发消息，或重新接上） */
  const follow = useCallback(
    async (path: string, init: RequestInit) => {
      abort.current?.abort()
      const ac = new AbortController()
      abort.current = ac
      setRunning(true)
      try {
        await stream(path, init, apply, ac.signal)
      } catch (e) {
        fail(e)
      }
      if (abort.current === ac) {
        setRunning(false)
        // 流断了（息屏、换网）时以服务器存的为准
        if (curId.current) api.get(curId.current).then((s) => {
          if (s.id === curId.current) {
            setCur(s)
            if (s.running && document.visibilityState === 'visible') follow(`/m/api/sessions/${s.id}/stream`, { method: 'GET' })
          }
        }).catch(() => undefined)
        refreshList()
      }
    },
    [apply, fail, refreshList]
  )

  const open = useCallback(
    async (id: string) => {
      abort.current?.abort()
      setDrawer(false)
      setErr('')
      try {
        const s = await api.get(id)
        curId.current = s.id
        stick.current = true
        setCur(s)
        setRunning(!!s.running)
        if (s.running) follow(`/m/api/sessions/${id}/stream`, { method: 'GET' })
      } catch (e) {
        fail(e)
      }
    },
    [fail, follow]
  )

  const newChat = useCallback(async () => {
    abort.current?.abort()
    setDrawer(false)
    try {
      const s = await api.create()
      curId.current = s.id
      setCur(s)
      setRunning(false)
      refreshList()
    } catch (e) {
      fail(e)
    }
  }, [fail, refreshList])

  // 登录后：取状态、会话列表，打开最近一个（没有就新建）
  useEffect(() => {
    if (!authed) return
    api.status().then(setStatus).catch(fail)
    // 服务状态每分钟刷新一次（顶部的异常提示要跟着变）
    const t = setInterval(() => api.status().then(setStatus).catch(() => undefined), 60_000)
    api
      .sessions()
      .then((list) => {
        setItems(list)
        if (list.length) open(list[0].id)
        else newChat()
      })
      .catch(fail)
    return () => clearInterval(t)
  }, [authed]) // eslint-disable-line react-hooks/exhaustive-deps

  // 回到前台：正在生成的会话重新接上（手机息屏时连接会断）
  useEffect(() => {
    const onVis = (): void => {
      if (document.visibilityState === 'visible' && curId.current) open(curId.current)
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [open])

  // 生成时自动滚到底（用户往上翻了就不跟）
  useEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [cur])

  const send = async (): Promise<void> => {
    const t = text.trim()
    if (!canSend || running || !cur) return
    const ready = readyAtts
    setText('')
    setErr('')
    setAtts((a) => {
      a.forEach((x) => x.preview && URL.revokeObjectURL(x.preview))
      return []
    })
    stick.current = true
    const images = ready.filter((a) => a.kind === 'image').map((a) => ({ id: a.id!, name: a.name }))
    const files = ready.filter((a) => a.kind === 'file').map((a) => ({ id: a.id!, name: a.name, chars: a.chars || 0 }))
    const pending: Msg = {
      id: 'pending',
      role: 'user',
      content: t || (images.length && !files.length ? '请看图片。' : '请看附件。'),
      createdAt: Date.now(),
      searchMode: mode === 'off' ? undefined : mode,
      images: images.length ? images : undefined,
      files: files.length ? files : undefined
    }
    setCur({ ...cur, messages: [...cur.messages, pending] })
    await follow(`/m/api/sessions/${cur.id}/send`, {
      method: 'POST',
      body: JSON.stringify({ text: t, searchMode: mode, thinking, attachments: ready.map((a) => a.id) })
    })
  }

  if (!authed) return <Login onDone={() => setAuthed(true)} />

  const lastAsst = cur ? [...cur.messages].reverse().find((m) => m.role === 'assistant') : undefined
  return (
    <div className="flex h-full flex-col">
      {/* 顶栏 */}
      <div className="safe-top border-b border-line bg-page">
        <div className="flex h-12 items-center gap-1 px-2">
          <button className="rounded-lg p-2 text-ink-2" onClick={() => (refreshList(), setDrawer(true))}>
            <Menu size={20} />
          </button>
          <div className="min-w-0 flex-1 text-center">
            <div className="truncate text-[15px] font-medium">{cur?.title || 'Venus'}</div>
            <div className="truncate text-[10.5px] text-ink-3">{status?.model || ''}</div>
          </div>
          <button className="rounded-lg p-2 text-ink-2" onClick={newChat}>
            <Plus size={20} />
          </button>
        </div>
      </div>

      {/* Spark 上有服务异常时的提示（服务守护每 2 分钟检查一次） */}
      {status?.health && Object.entries(status.health.items).some(([, v]) => !v.ok) && (
        <div className="flex items-start gap-2 bg-amber-500/15 px-4 py-2 text-[12.5px] text-amber-700">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          <span>
            Spark 服务异常：
            {Object.entries(status.health.items)
              .filter(([, v]) => !v.ok)
              .map(([k, v]) => `${k}${v.note ? `（${v.note}）` : ''}`)
              .join('；')}
          </span>
        </div>
      )}

      {/* 对话 */}
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto px-4 pb-4"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
      >
        {cur && cur.messages.length === 0 && (
          <div className="mt-24 text-center">
            <img src="/m/icon-512.png" className="mx-auto mb-3 h-12 w-12 rounded-xl opacity-90" alt="" />
            <div className="font-serif text-[20px]">有什么可以帮你？</div>
            <div className="mt-2 text-[12.5px] text-ink-3">可以联网查资料、读网页和 YouTube 视频、找图片</div>
          </div>
        )}
        {cur?.messages.map((m) => (
          <MessageView key={m.id} m={m} live={running && m === lastAsst} />
        ))}
        {err && <div className="my-2 rounded-lg bg-red-500/10 px-3 py-2 text-[13px] text-red-500">{err}</div>}
      </div>

      {/* 输入区 */}
      <div className="safe-bottom border-t border-line bg-page px-3 pt-2">
        <div className="mb-1.5 flex items-center gap-1.5 text-[12.5px]">
          <div className="relative">
            <button className={`flex items-center gap-1 rounded-full border px-2.5 py-1 ${mode !== 'off' ? 'border-accent text-accent' : 'border-line text-ink-2'}`} onClick={() => setMenu(!menu)}>
              <Globe size={13} /> {mode === 'off' ? '联网：自动' : MODES.find((x) => x.key === mode)?.label}
            </button>
            {menu && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setMenu(false)} />
                <div className="absolute bottom-9 left-0 z-20 w-60 overflow-hidden rounded-xl border border-line bg-card shadow-lg">
                  {MODES.map((x) => (
                    <button
                      key={x.key}
                      className={`block w-full px-3 py-2 text-left ${x.key === mode ? 'bg-card-2' : ''}`}
                      onClick={() => {
                        setMode(x.key)
                        savePref('venus.m.search', x.key)
                        setMenu(false)
                      }}
                    >
                      <div className="text-[14px] text-ink">{x.label}</div>
                      <div className="text-[11.5px] text-ink-3">{x.desc}</div>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          <button
            className={`flex items-center gap-1 rounded-full border px-2.5 py-1 ${thinking ? 'border-accent text-accent' : 'border-line text-ink-2'}`}
            onClick={() => {
              setThinking(!thinking)
              savePref('venus.m.thinking', thinking ? 'off' : 'on')
            }}
          >
            <Brain size={13} /> 思考{thinking ? '开' : '关'}
          </button>
        </div>
        {captcha && (
          <div className="mb-1.5 flex items-center gap-2 rounded-xl bg-amber-500/15 px-3 py-2 text-[13px] text-amber-800">
            <AlertTriangle size={15} className="shrink-0" />
            <span className="min-w-0 flex-1">{captcha}</span>
            <button
              className="shrink-0 rounded-full bg-accent px-3 py-1 text-white"
              onClick={() => {
                api.browserControl(true).catch(() => undefined)
                setVnc(true)
              }}
            >
              打开验证画面
            </button>
          </div>
        )}
        {atts.length > 0 && (
          <div className="mb-1.5 flex gap-2 overflow-x-auto pb-1">
            {atts.map((a) => (
              <div key={a.key} className="relative shrink-0">
                {a.kind === 'image' ? (
                  <img src={a.preview} alt="" className={`h-16 w-16 rounded-xl border border-line object-cover ${a.state === 'up' ? 'opacity-50' : ''}`} />
                ) : (
                  <div className={`flex h-16 w-36 flex-col justify-center rounded-xl border border-line bg-card px-2 text-[12px] ${a.state === 'up' ? 'opacity-60' : ''}`}>
                    <div className="flex items-center gap-1">
                      <FileText size={13} className="shrink-0 text-accent" />
                      <span className="truncate">{a.name}</span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-ink-3">{a.state === 'up' ? '读取中…' : a.state === 'ok' ? `已读取 ${fmtChars(a.chars || 0)}` : ''}</div>
                  </div>
                )}
                {a.state === 'up' && <Loader2 size={18} className="spin absolute left-1/2 top-1/2 -ml-[9px] -mt-[9px] text-ink-2" />}
                {a.state === 'err' && (
                  <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-red-500/80 p-1 text-center text-[10.5px] leading-tight text-white" onClick={() => setErr(a.error || '上传失败')}>
                    失败，点看原因
                  </div>
                )}
                <button className="absolute -right-1.5 -top-1.5 rounded-full bg-ink p-0.5 text-page" onClick={() => dropAtt(a.key)}>
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        <input ref={camIn} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => (addFiles(e.target.files), (e.target.value = ''))} />
        <input ref={picIn} type="file" accept="image/*" multiple className="hidden" onChange={(e) => (addFiles(e.target.files), (e.target.value = ''))} />
        <input ref={fileIn} type="file" accept={FILE_ACCEPT} multiple className="hidden" onChange={(e) => (addFiles(e.target.files), (e.target.value = ''))} />
        <div className="flex items-end gap-2 rounded-2xl border border-line bg-card px-3 py-1.5">
          <div className="relative">
            <button className="mb-0.5 -ml-1 rounded-full p-2 text-ink-2" title="图片 / 文件" onClick={() => setPlus(!plus)}>
              <Plus size={19} />
            </button>
            {plus && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setPlus(false)} />
                <div className="absolute bottom-11 left-0 z-20 w-40 overflow-hidden rounded-xl border border-line bg-card shadow-lg">
                  <button className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-[14px]" onClick={() => camIn.current?.click()}>
                    <Camera size={16} /> 拍照
                  </button>
                  <button className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-[14px]" onClick={() => picIn.current?.click()}>
                    <ImageIcon size={16} /> 相册图片
                  </button>
                  <button className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-[14px]" onClick={() => fileIn.current?.click()}>
                    <FileText size={16} /> 文件
                    <span className="text-[11px] text-ink-3">PDF/Word/Excel…</span>
                  </button>
                </div>
              </>
            )}
          </div>
          <textarea
            ref={ta}
            rows={1}
            value={text}
            placeholder={running ? '正在回答…' : '问点什么'}
            className="max-h-36 min-h-[28px] flex-1 resize-none bg-transparent py-1 leading-6"
            onChange={(e) => {
              setText(e.target.value)
              e.target.style.height = 'auto'
              e.target.style.height = Math.min(e.target.scrollHeight, 144) + 'px'
            }}
          />
          {!running && !text.trim() && !readyAtts.length && (
            <button
              className={`mb-0.5 rounded-full p-2 ${rec === 'rec' ? 'bg-red-500 text-white' : 'text-ink-2'}`}
              title="语音输入"
              disabled={rec === 'busy'}
              onClick={toggleRec}
            >
              {rec === 'busy' ? <Loader2 size={16} className="spin" /> : rec === 'rec' ? <Square size={14} /> : <Mic size={18} />}
            </button>
          )}
          {running ? (
            <button className="mb-0.5 rounded-full bg-ink p-2 text-page" onClick={() => cur && api.stop(cur.id)}>
              <Square size={14} />
            </button>
          ) : (
            <button className="mb-0.5 rounded-full bg-accent p-2 text-white disabled:opacity-40" disabled={!canSend} onClick={send}>
              <ArrowUp size={16} strokeWidth={2.5} />
            </button>
          )}
        </div>
      </div>

      {/* 以图搜图要人机验证：全屏显示 Spark 浏览器的实时画面，用户自己点 */}
      {vnc && (
        <div className="fixed inset-0 z-40 flex flex-col bg-black">
          <div className="safe-top flex items-center gap-2 bg-ink px-3 py-2 text-[13px] text-page">
            <span className="flex-1">在下面的画面里完成 Google 验证（可以双指放大），完成后会自动继续搜</span>
            <button
              className="rounded-full bg-page px-3 py-1 text-ink"
              onClick={() => {
                setVnc(false)
                api.browserControl(false).catch(() => undefined)
              }}
            >
              关闭
            </button>
          </div>
          {vncUrl() ? (
            <iframe src={vncUrl()!} className="w-full flex-1 border-0" title="Spark 浏览器" />
          ) : (
            <div className="flex-1 p-5 text-[14px] leading-7 text-page">
              公网入口（venus.example.org）现在还不能打开 Spark 浏览器的画面。连上家里的 Wi-Fi 或 ZeroTier，用
              <span className="mx-1 font-mono">http://10.0.0.11:8800/m/</span>
              打开 Venus 再点「打开验证画面」；或者先关掉，让 Venus 改用关键词搜。
            </div>
          )}
        </div>
      )}

      {/* 会话抽屉 */}
      {drawer && (
        <div className="fixed inset-0 z-30 flex">
          <div className="safe-top safe-bottom flex w-[82%] max-w-sm flex-col bg-side">
            <div className="flex items-center gap-2 px-4 py-3">
              <img src="/m/icon-512.png" className="h-7 w-7 rounded-lg" alt="" />
              <span className="flex-1 font-serif text-[18px] font-semibold">Venus</span>
              <button className="p-1 text-ink-2" onClick={() => setDrawer(false)}>
                <X size={20} />
              </button>
            </div>
            <button className="mx-3 mb-2 flex items-center gap-2 rounded-xl border border-line px-3 py-2 text-[14px]" onClick={newChat}>
              <Plus size={16} /> 新对话
            </button>
            <div className="min-h-0 flex-1 overflow-y-auto px-2">
              {items.map((it) => (
                <div key={it.id} className={`flex items-center rounded-lg ${cur?.id === it.id ? 'bg-bubble' : ''}`}>
                  <button className="min-w-0 flex-1 truncate px-3 py-2.5 text-left text-[14px]" onClick={() => open(it.id)}>
                    {it.running && <span className="mr-1 text-accent">●</span>}
                    {it.title}
                  </button>
                  <button
                    className="p-2 text-ink-3"
                    onClick={async () => {
                      if (!confirm(`删除「${it.title}」？`)) return
                      await api.remove(it.id).catch(fail)
                      if (cur?.id === it.id) setCur(null)
                      refreshList()
                    }}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
            </div>
            <div className="border-t border-line px-4 py-3 text-[12px] text-ink-3">
              {status?.credit?.balance != null && <div>Google 搜索额度：{status.credit.balance.toLocaleString()} 次{status.credit.expires ? `（${status.credit.expires} 到期）` : ''}</div>}
              {status?.credit?.warn && <div className="text-amber-600">⚠ {status.credit.warn}</div>}
              {status?.health && (
                <details className="mt-1.5">
                  <summary className="cursor-pointer">
                    Spark 服务：{Object.values(status.health.items).every((v) => v.ok) ? '全部正常' : '有异常'}（{status.health.checked.slice(11, 16)} 检查）
                  </summary>
                  <div className="mt-1 space-y-0.5">
                    {Object.entries(status.health.items).map(([k, v]) => (
                      <div key={k}>
                        <span className={v.ok ? 'text-emerald-600' : 'text-amber-600'}>{v.ok ? '●' : '▲'}</span> {k}
                        {v.note ? `：${v.note}` : ''}
                      </div>
                    ))}
                    {status.health.events.length > 0 && <div className="pt-1 text-ink-2">最近的事件：</div>}
                    {status.health.events.slice(0, 6).map((e, i) => (
                      <div key={i}>
                        {e.t.slice(5, 16)} {e.what}
                      </div>
                    ))}
                  </div>
                </details>
              )}
              <button
                className="mt-2 flex items-center gap-1.5 text-ink-2"
                onClick={() => {
                  setToken('')
                  setAuthed(false)
                  setDrawer(false)
                }}
              >
                <LogOut size={14} /> 退出登录（{status?.user ?? ''}）
              </button>
            </div>
          </div>
          <div className="flex-1 bg-black/30" onClick={() => setDrawer(false)} />
        </div>
      )}
    </div>
  )
}
