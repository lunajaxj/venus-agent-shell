import { useEffect, useRef, useState } from 'react'
import { Brain, Check, ChevronDown, ChevronRight, Copy, FileText, RefreshCw, Trash2, Volume2, VolumeX } from 'lucide-react'
import type { ChatMessage } from '@shared/types'
import { useStore } from '../store'
import Markdown from './Markdown'
import ToolCard from './ToolCard'
import MessageMenu, { openMessageMenu, type MenuState } from './MessageMenu'
import FindBar, { useDomFind, type FindRequest } from './FindBar'

/** 回复开头的"执行中"指示：跳动小点 + 当前在做什么 + 计时（替代竖杠光标） */
function ThinkingDots({ m }: { m: ChatMessage }): JSX.Element {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 500)
    return () => clearInterval(t)
  }, [])
  const el = Math.max(0, Math.floor((Date.now() - (m.createdAt || Date.now())) / 1000))
  const run = m.toolCalls?.find((t) => t.status === 'running' || t.status === 'pending') ?? m.toolCalls?.[(m.toolCalls?.length ?? 0) - 1]
  const doing = run ? run.statusLines?.[run.statusLines.length - 1]?.slice(0, 40) || `调用 ${run.name}` : '思考中'
  const mm = String(Math.floor(el / 60)).padStart(2, '0')
  const ss = String(el % 60).padStart(2, '0')
  return (
    <span className="inline-flex items-center gap-2 text-[12.5px] text-ink-3">
      <style>{`@keyframes td-b{0%,80%,100%{transform:translateY(0);opacity:.4}40%{transform:translateY(-3px);opacity:1}}`}</style>
      <span className="flex items-center gap-[3px]">
        {[0, 1, 2].map((i) => (
          <span key={i} className="inline-block h-[5px] w-[5px] rounded-full bg-accent" style={{ animation: `td-b 1s ease-in-out ${i * 0.16}s infinite` }} />
        ))}
      </span>
      <span>{doing}</span>
      <span className="tabular-nums">
        {mm}:{ss}
      </span>
    </span>
  )
}

function Thinking({ text, streaming }: { text: string; streaming?: boolean }): JSX.Element {
  const [open, setOpen] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (streaming) setOpen(true)
  }, [streaming])
  // 流式输出时自动滚到底，始终能看到最新思考
  useEffect(() => {
    if (open && streaming && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight
  }, [text, open, streaming])
  return (
    <div className="mb-2 rounded-xl text-[13px]" style={{ background: 'var(--c-think)' }}>
      <button className="flex w-full items-center gap-2 px-3 py-2 text-left text-ink-2 hover:text-ink" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <Brain size={14} className="text-accent" />
        <span className="font-medium">{streaming ? '正在思考…' : '思考过程'}</span>
        <span className="text-ink-3">{text.length} 字</span>
        {open && <span className="ml-auto text-[11px] text-ink-3">↕ 拖右下角可调高度</span>}
      </button>
      {open && (
        <div ref={bodyRef} className="resize-y overflow-auto whitespace-pre-wrap px-4 pb-3 leading-6 text-ink-2" style={{ height: 180, minHeight: 48, maxHeight: '75vh' }}>
          {text}
        </div>
      )}
    </div>
  )
}

/** 粗略估算 token：中日韩字符约 1 token/字，其余约 4 字符/token */
function estTokens(s: string): number {
  const cjk = (s.match(/[一-鿿぀-ヿ가-힣]/g) || []).length
  return Math.round(cjk + (s.length - cjk) / 4)
}

function Actions({ m, isLast }: { m: ChatMessage; isLast: boolean }): JSX.Element {
  const [copied, setCopied] = useState(false)
  const running = useStore((s) => s.running)
  const regenerate = useStore((s) => s.regenerate)
  const deleteMessage = useStore((s) => s.deleteMessage)
  const speak = useStore((s) => s.speak)
  const stopSpeak = useStore((s) => s.stopSpeak)
  const speaking = useStore((s) => s.speaking)
  const btn = 'rounded p-1 text-ink-3 hover:bg-bubble hover:text-ink disabled:opacity-30'
  return (
    <div className="mt-1 flex items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
      {m.role === 'assistant' && (
        <button className={btn} title={speaking ? '停止朗读' : '朗读'} onClick={() => (speaking ? stopSpeak() : speak(m.content))}>
          {speaking ? <VolumeX size={13} /> : <Volume2 size={13} />}
        </button>
      )}
      <button
        className={btn}
        title="复制"
        onClick={() => {
          navigator.clipboard.writeText(m.content)
          setCopied(true)
          setTimeout(() => setCopied(false), 1200)
        }}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      {m.role === 'assistant' && isLast && (
        <button className={btn} title="重新生成" disabled={running} onClick={regenerate}>
          <RefreshCw size={13} />
        </button>
      )}
      <button className={btn} title={m.role === 'user' ? '删除这条消息及其回复' : '删除这条回复'} disabled={running} onClick={() => deleteMessage(m.id)}>
        <Trash2 size={13} />
      </button>
      {m.usage?.prompt_tokens != null ? (
        <span className="ml-1 text-[11px] text-ink-3" title="本次请求的上下文 token / 本条生成的 token">
          ↑{m.usage.prompt_tokens} ↓{m.usage.completion_tokens ?? 0}
        </span>
      ) : m.content ? (
        <span className="ml-1 text-[11px] text-ink-3" title="估算的 token 数（无服务端用量数据时）">
          ≈{estTokens(m.content)} tok
        </span>
      ) : null}
    </div>
  )
}

function UserBubble({ m, onMenu }: { m: ChatMessage; onMenu: (s: MenuState) => void }): JSX.Element {
  return (
    <div className="group flex flex-col items-end" onContextMenu={(e) => openMessageMenu(e, m, onMenu)}>
      <div className="max-w-[78%] rounded-2xl rounded-br-md bg-bubble px-4 py-2.5 text-[15px] leading-7">
        {m.images?.length ? (
          <div className="mb-2 flex flex-wrap gap-2">
            {m.images.map((im) =>
              im.mime.startsWith('video/') ? (
                <video key={im.sha1} src={`luna-media://media/${im.file}`} className="max-h-56 rounded-lg" controls />
              ) : (
                <img key={im.sha1} src={`luna-media://media/${im.file}`} className="max-h-56 cursor-zoom-in rounded-lg object-contain" alt="" onClick={() => useStore.setState({ preview: `luna-media://media/${im.file}` })} />
              )
            )}
          </div>
        ) : null}
        <div data-msg-body className="whitespace-pre-wrap break-words">{m.content}</div>
        {m.searchMode && <div className="mt-1 text-right text-[11.5px] text-ink-3">{m.searchMode === 'deep' ? '🌐 深度搜索' : '🌐 联网'}</div>}
        {m.attachments?.length ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {m.attachments.map((a) => (
              <span key={a.name} className="flex items-center gap-1 rounded-lg bg-card px-2 py-0.5 text-[12px] text-ink-2" title={`${a.chars} 字`}>
                <FileText size={12} /> {a.name}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <Actions m={m} isLast={false} />
    </div>
  )
}

function AssistantBlock({ m, isLast, onMenu }: { m: ChatMessage; isLast: boolean; onMenu: (s: MenuState) => void }): JSX.Element {
  return (
    <div className="group pr-6" onContextMenu={(e) => (m.streaming ? undefined : openMessageMenu(e, m, onMenu))}>
      {m.reasoning ? <Thinking text={m.reasoning} streaming={m.streaming && !m.content} /> : null}
      {m.content ? (
        <div data-msg-body>
          <Markdown text={m.content} />
        </div>
      ) : null}
      {m.streaming && !m.content && !m.reasoning ? <ThinkingDots m={m} /> : null}
      {m.streaming && m.content ? <span className="caret" /> : null}
      {m.toolCalls?.map((c) => <ToolCard key={c.id} call={c} />)}
      {m.error ? <div className="mt-2 rounded-lg border border-red-300/60 bg-red-50/40 px-3 py-2 text-[13px] text-red-600 dark:bg-red-900/20">{m.error}</div> : null}
      {!m.streaming && <Actions m={m} isLast={isLast} />}
    </div>
  )
}

export default function ChatView(): JSX.Element {
  const current = useStore((s) => s.current)
  const settings = useStore((s) => s.settings)
  const ref = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [atBottom, setAtBottom] = useState(true)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const messages = current?.messages ?? []
  // Ctrl+F：在消息列表里查找（App 按焦点所在区域发 venus:find）
  const [find, setFind] = useState<{ key: number; initial?: string } | null>(null)
  const lastMsg = messages[messages.length - 1]
  const dom = useDomFind(ref, `${current?.id}|${messages.length}|${lastMsg?.content.length ?? 0}|${lastMsg?.toolCalls?.length ?? 0}`)
  useEffect(() => {
    const on = (e: Event): void => {
      const r = (e as CustomEvent<FindRequest>).detail
      if (r.scope !== 'chat') {
        setFind(null)
        return
      }
      const picked = String(window.getSelection() ?? '').trim()
      setFind({ key: Date.now(), initial: picked && picked.length < 80 && !picked.includes('\n') ? picked : undefined })
    }
    window.addEventListener('venus:find', on)
    return () => window.removeEventListener('venus:find', on)
  }, [])
  const closeFind = (): void => {
    dom.clear()
    setFind(null)
  }
  useEffect(() => closeFind(), [current?.id])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (stick.current) el.scrollTop = el.scrollHeight
  })

  const onScroll = (): void => {
    const el = ref.current
    if (!el) return
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    stick.current = bottom
    setAtBottom(bottom)
  }
  const jumpBottom = (): void => {
    const el = ref.current
    if (el) el.scrollTop = el.scrollHeight
  }

  const visible = messages.filter((m) => m.role !== 'tool' && (!m.hidden || m.compacted))
  const modelName = current?.model || settings.model || '未选择模型'

  return (
    <div data-find-scope="chat" className="relative flex min-h-0 flex-1 flex-col">
      {find && <FindBar openKey={find.key} initial={find.initial} count={dom.count} cur={dom.cur} onQuery={dom.onQuery} onMove={dom.onMove} onClose={closeFind} />}
      {!atBottom && visible.length > 0 && (
        <button onClick={jumpBottom} title="跳到最新" className="absolute bottom-4 right-5 z-10 rounded-full border border-line bg-card p-2 text-ink-2 shadow-lg hover:text-ink">
          <ChevronDown size={18} />
        </button>
      )}
    <div ref={ref} onScroll={onScroll} className="flex-1 overflow-y-auto" style={{ zoom: settings.chatFontScale || 1 }}>
      <div className="mx-auto w-full max-w-[780px] px-6 pb-8">
        {visible.length === 0 ? (
          <div className="flex h-[60vh] flex-col items-center justify-center text-center">
            <div className="font-serif text-[30px] font-semibold tracking-wide text-ink">今天想做点什么？</div>
            <div className="mt-3 text-[14px] text-ink-3">
              当前模型 <span className="font-mono text-ink-2">{modelName}</span> · 工具经 MCP 从 Spark 调用
            </div>
            <div className="mt-6 grid grid-cols-2 gap-2 text-[13px] text-ink-2">
              {['画一张黄昏海边的插画', '打开 https://news.ycombinator.com 看看今天有什么', '用沙箱算一下斐波那契前 30 项', '列出我电脑 D 盘的文件夹'].map((t) => (
                <button key={t} className="rounded-xl border border-line bg-card px-3 py-2 text-left hover:border-accent/60 hover:text-ink" onClick={() => useStore.getState().send(t, [])}>
                  {t}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-6 pt-4">
            {visible.map((m, i) =>
              m.compacted ? (
                <div key={m.id} className="rounded-xl border border-dashed border-line px-4 py-2 text-[12.5px] text-ink-3">
                  <details>
                    <summary className="cursor-pointer">已把早前 {m.compacted} 条消息压缩成摘要（点开查看）</summary>
                    <div className="mt-2 whitespace-pre-wrap text-ink-2">{m.content}</div>
                  </details>
                </div>
              ) : m.role === 'user' ? (
                <UserBubble key={m.id} m={m} onMenu={setMenu} />
              ) : (
                <AssistantBlock key={m.id} m={m} isLast={i === visible.length - 1} onMenu={setMenu} />
              )
            )}
          </div>
        )}
      </div>
      {menu ? <MessageMenu state={menu} onClose={() => setMenu(null)} /> : null}
    </div>
    </div>
  )
}
