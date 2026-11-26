import { useEffect, useRef, useState } from 'react'
import { Archive, ArrowUp, Check, ChevronDown, FileText, Globe, ImagePlus, Mic, MicOff, Paperclip, Plus, Sparkles, Square, X } from 'lucide-react'
import type { Attachment, PermissionMode } from '@shared/types'
import { useStore, type SearchMode } from '../store'

const SEARCH_MODES: { key: SearchMode; short: string; label: string; desc: string }[] = [
  { key: 'off', short: '联网：自动', label: '自动', desc: '模型觉得需要时自己搜（问最新消息、查资料时一般会搜）' },
  { key: 'on', short: '联网', label: '联网', desc: '每次先搜再答：2～4 组关键词，不够就换词再搜，附来源链接' },
  { key: 'deep', short: '深度搜索', label: '深度搜索', desc: '至少搜 3 轮，再读 3～6 个原始来源核对；慢一些（约 1～3 分钟），适合调研' }
]

interface Img {
  dataUrl: string
  mime: string
}

/** 短视频：GLM 能看，但每秒抽 2 帧，太长的看不清还拖慢请求。webm（尤其录屏、浏览器录的）常不带时长，Spark 上只解得出一两帧，所以不收 */
const VIDEO_MIMES = ['video/mp4', 'video/quicktime']
const VIDEO_MAX_MB = 20
const VIDEO_MAX_SECONDS = 20

function videoSeconds(dataUrl: string): Promise<number> {
  return new Promise((resolve) => {
    const v = document.createElement('video')
    v.preload = 'metadata'
    v.onloadedmetadata = () => resolve(v.duration)
    v.onerror = () => resolve(NaN)
    v.src = dataUrl
  })
}

export const MODES: { key: PermissionMode; label: string; desc: string }[] = [
  { key: 'auto', label: '自动', desc: '工具直接执行，只有沙箱里的危险代码会问你' },
  { key: 'manual', label: '手动', desc: '每一次工具调用都先问你' },
  { key: 'safe', label: '只问危险操作', desc: '读取类直接执行；点击网页、运行代码、生图等会改变外界的操作先问你' },
  { key: 'plan', label: '计划', desc: '先给出分步计划，不执行任何工具；确认后切回其它模式再开始' },
  { key: 'bypass', label: '跳过确认', desc: '所有确认都自动允许，包括沙箱危险代码' }
]

const EFFORTS: { key: 'off' | 'low' | 'medium' | 'high'; label: string }[] = [
  { key: 'low', label: '思考模式 开' },
  { key: 'off', label: '思考模式 关' }
]

/** 用量圆环 */
export function UsageRing({ pct, size = 18 }: { pct: number; size?: number }): JSX.Element {
  const r = size / 2 - 2
  const c = 2 * Math.PI * r
  const color = pct >= 85 ? '#ef4444' : pct >= 70 ? '#d97757' : '#3b82f6'
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="shrink-0">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--c-line)" strokeWidth="2.5" />
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth="2.5" strokeDasharray={`${(c * pct) / 100} ${c}`} strokeLinecap="round" transform={`rotate(-90 ${size / 2} ${size / 2})`} />
    </svg>
  )
}

function Menu({ open, onClose, children, align = 'left', width = 320 }: { open: boolean; onClose: () => void; children: React.ReactNode; align?: 'left' | 'right'; width?: number }): JSX.Element | null {
  if (!open) return null
  return (
    <>
      <div className="fixed inset-0 z-30" onClick={onClose} />
      <div className={`absolute bottom-8 z-40 rounded-xl border border-line bg-card py-1 text-[13px] shadow-xl ${align === 'left' ? 'left-0' : 'right-0'}`} style={{ width }}>
        {children}
      </div>
    </>
  )
}

/** 当前会话的上下文用量（上一轮真实值；压缩后按字数估算） */
export function useContextUsage(): { used: number; limit: number; threshold: number; pct: number; isEstimate: boolean } {
  const current = useStore((s) => s.current)
  const settings = useStore((s) => s.settings)
  const budget = useStore((s) => s.budget)
  const msgs = current?.messages ?? []
  let lastIdx = -1
  for (let i = msgs.length - 1; i >= 0; i--)
    if (msgs[i].role === 'assistant' && msgs[i].usage?.prompt_tokens) {
      lastIdx = i
      break
    }
  const compactedAfter = msgs.slice(lastIdx + 1).some((m) => m.compacted)
  const estimate = Math.round(msgs.reduce((n, m) => n + (m.content?.length ?? 0) + (m.attachments ?? []).reduce((k, a) => k + Math.min(a.chars, 60000), 0), 0) * 0.75) + 6000
  const isEstimate = !(lastIdx >= 0 && !compactedAfter)
  const used = !isEstimate ? msgs[lastIdx].usage!.prompt_tokens! : msgs.length ? estimate : 0
  const limit = budget?.limit ?? 131072
  const threshold = budget?.threshold ?? settings.compactThreshold
  return { used, limit, threshold, pct: Math.min(100, Math.round((used / limit) * 100)), isEstimate }
}

export default function Composer(): JSX.Element {
  const [text, setText] = useState('')
  const [images, setImages] = useState<Img[]>([])
  const pendingImage = useStore((s) => s.pendingImage)
  useEffect(() => {
    if (pendingImage) {
      setImages((prev) => [...prev, pendingImage].slice(0, 6))
      useStore.setState({ pendingImage: null })
    }
  }, [pendingImage])
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [menu, setMenu] = useState<'plus' | 'mode' | 'model' | 'usage' | 'tools' | 'search' | null>(null)
  const searchMode = useStore((s) => s.searchMode)
  const setSearchMode = useStore((s) => s.setSearchMode)
  const [skillOpen, setSkillOpen] = useState(false)
  const [compactMsg, setCompactMsg] = useState('')
  const recorder = useRef<MediaRecorder | null>(null)
  const ta = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const docInput = useRef<HTMLInputElement>(null)

  const running = useStore((s) => s.running)
  const current = useStore((s) => s.current)
  const settings = useStore((s) => s.settings)
  const models = useStore((s) => s.models)
  const send = useStore((s) => s.send)
  const stop = useStore((s) => s.stop)
  const setSettings = useStore((s) => s.setSettings)
  const compact = useStore((s) => s.compact)
  const usage = useContextUsage()

  const model = current?.model || settings.model
  const thinking = current?.thinking ?? settings.thinking
  const effort: 'off' | 'low' | 'medium' | 'high' = thinking ? settings.reasoningEffort : 'off'
  const mode = MODES.find((m) => m.key === settings.permissionMode) ?? MODES[0]
  const msgs = current?.messages ?? []

  const skillQuery = text.startsWith('/') && !text.includes('\n') ? text.slice(1).trim().toLowerCase() : null
  const skills = settings.skills.filter((k) => skillQuery == null || k.name.toLowerCase().includes(skillQuery) || k.description.toLowerCase().includes(skillQuery))
  const showSkills = (skillOpen || skillQuery != null) && skills.length > 0
  const pickSkill = (prompt: string): void => {
    setText(prompt)
    setSkillOpen(false)
    setTimeout(() => ta.current?.focus(), 0)
  }

  useEffect(() => {
    const h = (e: Event): void => {
      const d = (e as CustomEvent<string | { append: string }>).detail
      if (typeof d === 'string') setText(d)
      else if (d?.append) setText((t) => (t.trim() ? t.replace(/\s*$/, '\n\n') : '') + d.append)
      setTimeout(() => {
        const el = ta.current
        if (!el) return
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
      }, 0)
    }
    window.addEventListener('venus:compose', h)
    return () => window.removeEventListener('venus:compose', h)
  }, [])

  useEffect(() => {
    const el = ta.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 220) + 'px'
  }, [text])

  const addFiles = (files: FileList | File[]): void => {
    for (const f of Array.from(files)) {
      if (f.type.startsWith('image/')) {
        const r = new FileReader()
        r.onload = () => setImages((prev) => [...prev, { dataUrl: String(r.result), mime: f.type }].slice(0, 6))
        r.readAsDataURL(f)
      } else if (f.type.startsWith('video/')) {
        if (!VIDEO_MIMES.includes(f.type)) {
          alert(`${f.name}：只支持 mp4、mov 视频（webm 请先转成 mp4）`)
          continue
        }
        if (f.size > VIDEO_MAX_MB * 1024 * 1024) {
          alert(`${f.name} 太大（${(f.size / 1024 / 1024).toFixed(1)} MB），视频最大 ${VIDEO_MAX_MB} MB`)
          continue
        }
        const r = new FileReader()
        r.onload = async () => {
          const dataUrl = String(r.result)
          const sec = await videoSeconds(dataUrl)
          if (sec > VIDEO_MAX_SECONDS) {
            alert(`${f.name} 有 ${Math.round(sec)} 秒，视频最长 ${VIDEO_MAX_SECONDS} 秒（太长的模型看不清，请先剪一段）`)
            return
          }
          setImages((prev) => [...prev, { dataUrl, mime: f.type }].slice(0, 6))
        }
        r.readAsDataURL(f)
      } else {
        if (f.size > 30 * 1024 * 1024) {
          alert(`${f.name} 太大（${(f.size / 1024 / 1024).toFixed(1)} MB），附件最大 30 MB`)
          continue
        }
        const r = new FileReader()
        r.onload = async () => {
          const b64 = String(r.result).split(',')[1] ?? ''
          const res = await window.luna.files.extract(f.name, b64)
          if (res.error) alert(`${f.name}：${res.error}`)
          else if (res.text != null) setAttachments((prev) => [...prev.filter((a) => a.name !== f.name), { name: f.name, chars: res.text!.length, text: res.text! }].slice(0, 8))
        }
        r.readAsDataURL(f)
      }
    }
  }

  const onPaste = (e: React.ClipboardEvent): void => {
    const items = e.clipboardData?.files
    if (items && items.length) {
      const imgs = Array.from(items).filter((f) => f.type.startsWith('image/') || f.type.startsWith('video/'))
      if (imgs.length) {
        e.preventDefault()
        addFiles(imgs)
      }
    }
  }

  const toggleRecord = async (): Promise<void> => {
    if (recording) {
      recorder.current?.stop()
      return
    }
    if (!settings.sttUrl) {
      alert('还没有配置语音识别接口：设置 → 语音 里填一个 OpenAI 兼容的 /v1/audio/transcriptions 地址')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const chunks: Blob[] = []
      // 识别只需 16 kHz 人声，压低码率让 ZeroTier 上传快一些
      const mr = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 24000 })
      mr.ondataavailable = (e) => e.data.size && chunks.push(e.data)
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        setRecording(false)
        setTranscribing(true)
        try {
          const blob = new Blob(chunks, { type: 'audio/webm' })
          const bytes = new Uint8Array(await blob.arrayBuffer())
          let bin = ''
          for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
          const r = await window.luna.audio.stt(btoa(bin), 'audio/webm')
          if (r.error) alert('语音识别失败：' + r.error)
          else if (r.text) setText((t) => (t ? t + ' ' : '') + r.text!.trim())
        } finally {
          setTranscribing(false)
        }
      }
      recorder.current = mr
      mr.start()
      setRecording(true)
    } catch (e: any) {
      alert('无法使用麦克风：' + (e?.message ?? e))
    }
  }

  const submit = (): void => {
    const t = text.trim()
    if ((!t && images.length === 0 && attachments.length === 0) || running || !current) return
    send(t || (attachments.length ? '请看附件。' : ''), images, attachments.length ? attachments : undefined)
    setText('')
    setImages([])
    setAttachments([])
  }

  const setModel = (m: string): void => {
    if (current) {
      window.luna.sessions.update(current.id, { model: m })
      useStore.setState({ current: { ...current, model: m } })
    }
    setSettings({ model: m })
  }
  const setEffort = (k: 'off' | 'low' | 'medium' | 'high'): void => {
    const on = k !== 'off'
    if (current) {
      window.luna.sessions.update(current.id, { thinking: on })
      useStore.setState({ current: { ...current, thinking: on } })
    }
    setSettings(on ? { thinking: true, reasoningEffort: k } : { thinking: false })
  }

  // 会话里记的模型 Spark 已经不跑了（换过模式）：显示实际会用的那个（主进程 resolveModel 也是这么换的）
  const shownModel = models.length && model && !models.includes(model) ? models[0] : model
  const modelLabel = shownModel || '未选模型'

  // 每轮结束重新取一次上下文预算
  useEffect(() => {
    if (current && !running) window.luna.agent.budget(current.model || settings.model).then((b) => useStore.setState({ budget: b })).catch(() => undefined)
  }, [current?.id, running])

  return (
    <div className="shrink-0 px-6 pb-3 pt-2">
      <div className="mx-auto w-full max-w-[780px]">
        <div
          className="rounded-[22px] border border-line bg-card shadow-[0_2px_14px_rgba(0,0,0,0.05)] transition focus-within:border-accent/50 focus-within:shadow-[0_4px_22px_rgba(217,119,87,0.12)]"
          onDrop={(e) => {
            e.preventDefault()
            addFiles(e.dataTransfer.files)
          }}
          onDragOver={(e) => e.preventDefault()}
        >
          {showSkills && (
            <div className="mx-4 mt-3 overflow-hidden rounded-xl border border-line bg-card-2 text-[13px]">
              <div className="flex items-center gap-1 px-3 py-1.5 text-[11px] uppercase tracking-wider text-ink-3">
                <Sparkles size={12} /> Skill（设置里可以增删）
              </div>
              {skills.map((k) => (
                <button key={k.name} className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-bubble" onClick={() => pickSkill(k.prompt)}>
                  <span className="font-medium text-ink">/{k.name}</span>
                  <span className="truncate text-ink-3">{k.description}</span>
                </button>
              ))}
            </div>
          )}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-4 pt-3">
              {attachments.map((a) => (
                <span key={a.name} className="flex items-center gap-1 rounded-lg border border-line bg-card-2 px-2 py-0.5 text-[12px] text-ink-2" title={`${a.chars} 字`}>
                  <FileText size={12} /> {a.name} <span className="text-ink-3">{a.chars > 1000 ? `${(a.chars / 1000).toFixed(1)}k 字` : `${a.chars} 字`}</span>
                  <button className="ml-0.5 text-ink-3 hover:text-ink" onClick={() => setAttachments(attachments.filter((x) => x.name !== a.name))}>
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2 px-4 pt-3">
              {images.map((im, i) => (
                <div key={i} className="relative">
                  {im.mime.startsWith('video/') ? (
                    <video src={im.dataUrl} className="h-16 w-24 rounded-lg border border-line bg-black object-cover" muted />
                  ) : (
                    <img src={im.dataUrl} className="h-16 w-16 rounded-lg border border-line object-cover" alt="" />
                  )}
                  <button className="absolute -right-1.5 -top-1.5 rounded-full bg-ink p-0.5 text-page" onClick={() => setImages(images.filter((_, j) => j !== i))}>
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="flex items-end gap-1 px-3 py-2">
            <div className="relative shrink-0 pb-0.5">
              <button className={`rounded-full p-1.5 ${menu === 'plus' ? 'bg-card-2 text-ink' : 'text-ink-2 hover:bg-card-2 hover:text-ink'}`} title="添加" onClick={() => setMenu(menu === 'plus' ? null : 'plus')}>
                <Plus size={18} />
              </button>
              <Menu open={menu === 'plus'} onClose={() => setMenu(null)} width={240}>
                {[
                  { icon: <ImagePlus size={14} />, label: `添加图片 / 短视频（${VIDEO_MAX_SECONDS} 秒内）`, run: () => fileInput.current?.click() },
                  { icon: <Paperclip size={14} />, label: '添加文件（txt / pdf / docx …）', run: () => docInput.current?.click() },
                  { icon: <Sparkles size={14} />, label: 'Skill 模板（或直接输入 /）', run: () => setSkillOpen(true) }
                ].map((it) => (
                  <button
                    key={it.label}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink"
                    onClick={() => {
                      setMenu(null)
                      it.run()
                    }}
                  >
                    {it.icon} {it.label}
                  </button>
                ))}
              </Menu>
              <input ref={fileInput} type="file" accept={`image/*,${VIDEO_MIMES.join(',')}`} multiple hidden onChange={(e) => e.target.files && addFiles(e.target.files)} />
              <input ref={docInput} type="file" accept=".txt,.md,.markdown,.pdf,.docx,.csv,.json,.log,.py,.ts,.js,.tsx,.cs,.java,.go,.rs,.html,.xml,.yaml,.yml,.sql,.sh" multiple hidden onChange={(e) => e.target.files && addFiles(e.target.files)} />
            </div>
            <textarea
              ref={ta}
              value={text}
              rows={1}
              placeholder={running ? '正在生成…（可以先输入，等生成结束再发送）' : transcribing ? '正在识别语音…' : 'Enter 发送，Shift+Enter 换行，可粘贴图片、拖入文件'}
              className="block min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-[15px] leading-7 text-ink placeholder:text-ink-3"
              onChange={(e) => setText(e.target.value)}
              onPaste={onPaste}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && showSkills) {
                  // 只关 Skill 列表，不要让 Esc 再去停止生成
                  e.preventDefault()
                  setSkillOpen(false)
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  if (showSkills && skillQuery != null) pickSkill(skills[0].prompt)
                  else submit()
                }
              }}
            />
            <button className={`mb-1.5 shrink-0 rounded-full p-1.5 ${recording ? 'bg-red-500/15 text-red-500' : 'text-ink-2 hover:bg-card-2 hover:text-ink'}`} title={recording ? '停止录音并识别' : '语音输入'} onClick={toggleRecord} disabled={transcribing}>
              {recording ? <MicOff size={17} /> : <Mic size={17} />}
            </button>
            {running ? (
              <button className="mb-1.5 shrink-0 rounded-full bg-ink p-1.5 text-page hover:opacity-80" title="停止" onClick={stop}>
                <Square size={15} />
              </button>
            ) : (
              <button className="mb-1.5 shrink-0 rounded-full bg-accent p-1.5 text-white transition hover:bg-accent-2 disabled:opacity-40" title="发送" disabled={!text.trim() && images.length === 0 && attachments.length === 0} onClick={submit}>
                <ArrowUp size={16} strokeWidth={2.5} />
              </button>
            )}
          </div>
        </div>

        <div className="mt-1.5 flex items-center gap-1 px-2 text-[12.5px] text-ink-2">
          <div className="relative">
            <button className={`rounded-md px-2 py-1 ${menu === 'mode' ? 'bg-bubble text-ink' : 'hover:bg-bubble hover:text-ink'}`} title={mode.desc} onClick={() => setMenu(menu === 'mode' ? null : 'mode')}>
              {mode.label}
            </button>
            <Menu open={menu === 'mode'} onClose={() => setMenu(null)} width={360}>
              <div className="px-3 py-1 text-[11px] uppercase tracking-wider text-ink-3">模式</div>
              {MODES.map((m, i) => (
                <button
                  key={m.key}
                  className="flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-bubble"
                  onClick={() => {
                    setSettings({ permissionMode: m.key })
                    setMenu(null)
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-ink">
                      {m.label}
                      {m.key === settings.permissionMode && <Check size={13} className="text-[#3b82f6]" />}
                    </div>
                    <div className="text-[12px] text-ink-3">{m.desc}</div>
                  </div>
                  <span className="pt-0.5 text-[11px] text-ink-3">{i + 1}</span>
                </button>
              ))}
            </Menu>
          </div>
          <div className="relative">
            <button
              className={`flex items-center gap-1 rounded-md px-2 py-1 ${searchMode !== 'off' ? 'bg-accent/10 text-accent' : menu === 'search' ? 'bg-bubble text-ink' : 'hover:bg-bubble hover:text-ink'}`}
              title="联网搜索：关 = 模型自己决定要不要搜；联网 = 每次先搜再答；深度 = 多轮搜索并读原文核对"
              onClick={() => setMenu(menu === 'search' ? null : 'search')}
            >
              <Globe size={13} />
              {SEARCH_MODES.find((m) => m.key === searchMode)?.short}
            </button>
            <Menu open={menu === 'search'} onClose={() => setMenu(null)} width={330}>
              <div className="px-3 py-1 text-[11px] uppercase tracking-wider text-ink-3">联网搜索</div>
              {SEARCH_MODES.map((m) => (
                <button
                  key={m.key}
                  className="flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-bubble"
                  onClick={() => {
                    setSearchMode(m.key)
                    setMenu(null)
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-ink">
                      {m.label}
                      {m.key === searchMode && <Check size={13} className="text-[#3b82f6]" />}
                    </div>
                    <div className="text-[12px] text-ink-3">{m.desc}</div>
                  </div>
                </button>
              ))}
              <div className="px-3 pb-1.5 pt-1 text-[11.5px] text-ink-3">搜索结果先用 Google（Serper），再补 Bing、DuckDuckGo、Yandex、维基等免费引擎；每条结果来自哪个引擎在对话里的搜索卡片上能看到。</div>
            </Menu>
          </div>
          <div className="flex-1" />
          <div className="relative">
            <button className={`flex items-center gap-1 rounded-md px-2 py-1 ${menu === 'model' ? 'bg-bubble text-ink' : 'hover:bg-bubble hover:text-ink'}`} title="模型与思考强度" onClick={() => setMenu(menu === 'model' ? null : 'model')}>
              <span className="text-ink">{modelLabel}</span>
              <span className="text-ink-3">{effort === 'off' ? '思考关' : '思考开'}</span>
              <ChevronDown size={12} className="text-ink-3" />
            </button>
            <Menu open={menu === 'model'} onClose={() => setMenu(null)} align="right" width={300}>
              <div className="px-3 py-1 text-[11px] uppercase tracking-wider text-ink-3">模型</div>
              {(models.length ? models : model ? [model] : []).map((m) => (
                <button key={m} className="flex w-full items-center justify-between px-3 py-1.5 text-left hover:bg-bubble" onClick={() => setModel(m)}>
                  <span className="truncate text-ink">{m}</span>
                  {m === shownModel && <Check size={13} className="text-[#3b82f6]" />}
                </button>
              ))}
              {models.length === 0 && !model && <div className="px-3 py-1.5 text-ink-3">没有连上模型接口（设置 → 模型与参数）</div>}
              <div className="mt-1 border-t border-line px-3 pb-1 pt-2 text-[11px] uppercase tracking-wider text-ink-3">思考模式</div>
              {EFFORTS.map((e) => (
                <button key={e.key} className="flex w-full items-center justify-between px-3 py-1.5 text-left hover:bg-bubble" onClick={() => setEffort(e.key)}>
                  <span className="text-ink">{e.label}</span>
                  {e.key === effort && <Check size={13} className="text-[#3b82f6]" />}
                </button>
              ))}
              <div className="px-3 pb-1.5 pt-1 text-[11.5px] text-ink-3">开 = 先想一小步再答（GLM-5.3 用这个最稳）；关 = 直接答，写长文、赶速度时用。</div>
            </Menu>
          </div>
          <div className="relative">
            <button className={`flex items-center gap-1 rounded-md px-1.5 py-1 ${menu === 'usage' ? 'bg-bubble' : 'hover:bg-bubble'}`} title={`上下文 ${usage.pct}%`} onClick={() => setMenu(menu === 'usage' ? null : 'usage')}>
              <UsageRing pct={usage.pct} />
            </button>
            <Menu open={menu === 'usage'} onClose={() => setMenu(null)} align="right" width={320}>
              <div className="p-3">
                <div className="mb-3 flex items-center justify-between">
                  <span className="cursor-help font-medium text-ink" title={`压缩 = 把早前对话总结成一条摘要（保留目标、结论、关键数据），只完整保留最近 ${settings.compactKeep} 轮。本机没有小时 / 周配额，只有上下文这一个限制。`}>
                    用量
                  </span>
                  <button
                    className="flex items-center gap-1 rounded-lg border border-line px-2.5 py-1 text-[12.5px] text-ink-2 hover:border-accent hover:text-accent disabled:opacity-40"
                    disabled={running || msgs.length < 4}
                    title="把早前对话总结成摘要，缩短上下文"
                    onClick={async () => {
                      setCompactMsg('压缩中…')
                      setCompactMsg(await compact())
                    }}
                  >
                    <Archive size={13} /> 压缩会话
                  </button>
                </div>
                <div className="flex items-center justify-between">
                  <span className="font-medium text-ink">对话上下文</span>
                  <span className="text-ink-3">
                    {usage.isEstimate ? '≈' : ''}
                    {usage.pct}% 已用
                  </span>
                </div>
                <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-bubble">
                  <div className={`h-full rounded-full transition-all ${usage.pct >= 85 ? 'bg-red-500' : usage.pct >= 70 ? 'bg-accent' : 'bg-[#3b82f6]'}`} style={{ width: `${usage.pct}%` }} />
                </div>
                <div className="mt-1 text-[12px] text-ink-3">
                  {usage.used.toLocaleString()} / {usage.limit.toLocaleString()} tokens{usage.isEstimate ? '（估算，下一轮更新）' : ''}；超过 {usage.threshold.toLocaleString()} 自动压缩
                </div>
                {compactMsg && <div className="mt-2 text-[12px] text-ink-3">{compactMsg}</div>}
              </div>
            </Menu>
          </div>
        </div>
      </div>
    </div>
  )
}
