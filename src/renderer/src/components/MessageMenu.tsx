import { useEffect, useRef } from 'react'
import type { ChatMessage } from '@shared/types'
import { useStore } from '../store'

/** 消息右键菜单的位置和目标 */
export interface MenuState {
  x: number
  y: number
  m: ChatMessage
  /** 消息正文渲染后的纯文本 */
  plain: string
  /** 右键时在这条消息里选中的文字 */
  selection: string
}

/** 在消息上右键：复制消息 / 以 Markdown 复制 / 引用到输入框 / 朗读 / 从这里分叉 / 删除 */
export function openMessageMenu(e: React.MouseEvent<HTMLElement>, m: ChatMessage, set: (s: MenuState) => void): void {
  e.preventDefault()
  const body = e.currentTarget.querySelector('[data-msg-body]') as HTMLElement | null
  const sel = window.getSelection()
  const selection = sel && !sel.isCollapsed && e.currentTarget.contains(sel.anchorNode) ? String(sel) : ''
  set({ x: e.clientX, y: e.clientY, m, plain: body?.innerText ?? m.content, selection })
}

export default function MessageMenu({ state, onClose }: { state: MenuState; onClose: () => void }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const current = useStore((s) => s.current)
  const running = useStore((s) => s.running)
  const speak = useStore((s) => s.speak)
  const deleteMessage = useStore((s) => s.deleteMessage)
  const openSession = useStore((s) => s.openSession)
  const refreshSessions = useStore((s) => s.refreshSessions)
  const { m } = state

  useEffect(() => {
    const close = (ev: Event): void => {
      if (ev.type === 'keydown' && (ev as KeyboardEvent).key !== 'Escape') return
      if (ev.type === 'mousedown' && ref.current?.contains(ev.target as Node)) return
      onClose()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    document.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
      document.removeEventListener('scroll', close, true)
    }
  }, [onClose])

  // 菜单别超出窗口
  const W = 250
  const H = 300
  const left = Math.min(state.x, window.innerWidth - W - 8)
  const top = Math.min(state.y, window.innerHeight - H - 8)

  const act = (fn: () => void | Promise<void>) => (): void => {
    onClose()
    void fn()
  }
  const quote = (text: string): string =>
    text
      .trim()
      .split('\n')
      .map((l) => '> ' + l)
      .join('\n') + '\n\n'

  const item = 'block w-full rounded-md px-3 py-1.5 text-left text-[13.5px] text-ink hover:bg-bubble disabled:opacity-40'
  return (
    <div ref={ref} className="fixed z-50 w-[250px] rounded-xl border border-line bg-card p-1 shadow-lg" style={{ left, top }}>
      {state.selection.trim() ? (
        <>
          <button className={item} onClick={act(() => navigator.clipboard.writeText(state.selection))}>
            复制选中内容
          </button>
          <button className={item} onClick={act(() => void window.dispatchEvent(new CustomEvent('venus:compose', { detail: { append: quote(state.selection) } })))}>
            引用选中内容
          </button>
          <div className="my-1 border-t border-line" />
        </>
      ) : null}
      <button className={item} onClick={act(() => navigator.clipboard.writeText(state.plain))}>
        复制消息
      </button>
      <button className={item} onClick={act(() => navigator.clipboard.writeText(m.content))}>
        以 Markdown 复制
      </button>
      <div className="my-1 border-t border-line" />
      <button className={item} onClick={act(() => void window.dispatchEvent(new CustomEvent('venus:compose', { detail: { append: quote(m.content) } })))}>
        引用到输入框
      </button>
      {m.role === 'user' ? (
        <button className={item} onClick={act(() => void window.dispatchEvent(new CustomEvent('venus:compose', { detail: m.content })))}>
          重发（填回输入框）
        </button>
      ) : null}
      {m.role === 'assistant' ? (
        <button className={item} onClick={act(() => speak(m.content))}>
          朗读
        </button>
      ) : null}
      {m.role === 'assistant' && m.content.trim() ? (
        <button
          className={item}
          disabled={!current || running}
          onClick={act(async () => {
            if (!current) return
            // 已有文稿时先问：旧内容会进文稿的历史版本，不会丢
            if (current.doc?.content?.trim() && !window.confirm(`把这条回复存成文稿？当前文稿「${current.doc.title}」会被替换（旧内容留在文稿历史里，可以找回）。`)) return
            const h = m.content.match(/^#{1,3}\s+(.+)$/m)?.[1]?.trim()
            // 没有标题行就取第一句（到第一个句读为止，最长 30 字），不在半句处截断
            const firstLine = m.content.replace(/[#*>`]+/g, ' ').trim().split('\n')[0]
            const sentence = firstLine.split(/[，。：！？；,.:!?;]/)[0].trim()
            const title = (h || (sentence.length >= 4 ? sentence : firstLine).slice(0, 30) || '回复').slice(0, 40)
            const doc = await window.luna.doc.set(current.id, { title, content: m.content })
            useStore.setState({ current: { ...current, doc: doc as typeof current.doc }, panelOpen: true, panelTab: 'doc' })
          })}
        >
          存成文稿
          <div className="text-[11.5px] text-ink-3">放进右侧文稿面板，可以接着改、导出</div>
        </button>
      ) : null}
      <div className="my-1 border-t border-line" />
      <button
        className={item}
        disabled={!current}
        onClick={act(async () => {
          if (!current) return
          const s = await window.luna.sessions.fork(current.id, m.id)
          if (s) {
            await refreshSessions()
            await openSession(s.id)
          }
        })}
      >
        从这里分叉
        <div className="text-[11.5px] text-ink-3">新开一个会话，保留这个</div>
      </button>
      <button className={item + ' text-red-500'} disabled={running} onClick={act(() => deleteMessage(m.id))}>
        {m.role === 'user' ? '删除这条及之后的回复' : '删除这条回复'}
      </button>
    </div>
  )
}
