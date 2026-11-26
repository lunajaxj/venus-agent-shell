/**
 * 查找条（Ctrl+F）/ 替换（Ctrl+H，只在文稿编辑模式）。
 * - 聊天和文稿预览：在一块 DOM 里找文字，用 CSS Custom Highlight API 高亮（不改 React 渲染出来的 DOM），当前那处滚到中间。
 * - 文稿编辑（textarea）：在正文字符串里找，选中当前那处并把 textarea 滚过去；替换直接改正文。
 * 快捷键：Enter 下一处，Shift+Enter 上一处，Esc 关闭。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Replace, X } from 'lucide-react'

export type FindScope = 'chat' | 'doc'

/** App 发出的打开查找事件：venus:find {scope, replace} */
export interface FindRequest {
  scope: FindScope
  replace?: boolean
}

const HL = 'venus-find'
const HL_CUR = 'venus-find-cur'

function highlights(): any {
  return (CSS as any).highlights as Map<string, unknown> | undefined
}

export function clearHighlights(): void {
  highlights()?.delete(HL)
  highlights()?.delete(HL_CUR)
}

/** 在 root 里按文字找（不分大小写），跳过查找条自己（data-find-skip） */
export function findRanges(root: HTMLElement, q: string): Range[] {
  if (!q) return []
  const needle = q.toLowerCase()
  const out: Range[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => ((n.parentElement?.closest('[data-find-skip]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT))
  })
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = (n.nodeValue ?? '').toLowerCase()
    for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) {
      const r = document.createRange()
      r.setStart(n, i)
      r.setEnd(n, i + needle.length)
      out.push(r)
    }
  }
  return out
}

export function paintRanges(ranges: Range[], cur: number): void {
  const H = (window as any).Highlight
  const hs = highlights()
  if (!H || !hs) return
  hs.set(HL, new H(...ranges))
  if (ranges[cur]) hs.set(HL_CUR, new H(ranges[cur]))
  else hs.delete(HL_CUR)
}

export function scrollToRange(r: Range | undefined): void {
  const el = r?.startContainer.parentElement
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

/** 正文字符串里所有匹配的起点（不分大小写） */
export function findInText(text: string, q: string): number[] {
  if (!q) return []
  const hay = text.toLowerCase()
  const needle = q.toLowerCase()
  const out: number[] = []
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push(i)
  return out
}

/** 把 textarea 滚到第 index 个字符所在的行（用一个同样排版的隐藏 div 量高度） */
export function scrollTextareaTo(ta: HTMLTextAreaElement, index: number): void {
  const cs = getComputedStyle(ta)
  const div = document.createElement('div')
  for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingLeft', 'paddingRight', 'paddingTop', 'borderLeftWidth', 'borderRightWidth', 'boxSizing'] as const) (div.style as any)[k] = cs[k]
  div.style.cssText += `;position:absolute;visibility:hidden;white-space:pre-wrap;word-wrap:break-word;overflow-wrap:break-word;top:0;left:-9999px;width:${ta.clientWidth}px`
  div.textContent = ta.value.slice(0, index)
  const mark = document.createElement('span')
  mark.textContent = '​'
  div.appendChild(mark)
  document.body.appendChild(div)
  const top = mark.offsetTop
  document.body.removeChild(div)
  ta.scrollTop = Math.max(0, top - ta.clientHeight / 3)
}

/**
 * 在一块 DOM 里查找（聊天消息列表、文稿预览）。contentKey 变了（新消息、流式输出）就重新找，保持当前位置。
 * 同一时刻只开一个查找条，高亮名是全局的。
 */
export function useDomFind(root: React.RefObject<HTMLElement | null>, contentKey: unknown): {
  count: number
  cur: number
  onQuery: (q: string) => void
  onMove: (d: 1 | -1) => void
  clear: () => void
} {
  const [q, setQ] = useState('')
  const [count, setCount] = useState(0)
  const [cur, setCur] = useState(0)
  const ranges = useRef<Range[]>([])
  const curRef = useRef(0)
  const run = (query: string, keep: boolean): void => {
    ranges.current = root.current ? findRanges(root.current, query) : []
    const n = ranges.current.length
    const c = keep ? Math.max(0, Math.min(curRef.current, n - 1)) : 0
    curRef.current = c
    setCount(n)
    setCur(c)
    paintRanges(ranges.current, c)
    if (!keep) scrollToRange(ranges.current[c])
  }
  useEffect(() => {
    if (q) run(q, true)
  }, [contentKey])
  return {
    count,
    cur,
    onQuery: (query) => {
      setQ(query)
      run(query, false)
    },
    onMove: (d) => {
      const n = ranges.current.length
      if (!n) return
      const c = (curRef.current + d + n) % n
      curRef.current = c
      setCur(c)
      paintRanges(ranges.current, c)
      scrollToRange(ranges.current[c])
    },
    clear: () => {
      setQ('')
      ranges.current = []
      setCount(0)
      clearHighlights()
    }
  }
}

interface Props {
  /** 查找条初始是否带替换栏 */
  replace?: boolean
  /** 能不能替换（文稿编辑模式才能） */
  canReplace?: boolean
  /** 返回总数；cur 是当前第几处（从 0 起） */
  count: number
  cur: number
  onQuery: (q: string) => void
  onMove: (delta: 1 | -1) => void
  onReplace?: (rep: string, all: boolean) => void
  onClose: () => void
  /** 重新打开时把输入框里的字全选，方便直接改 */
  openKey: number
  initial?: string
}

export default function FindBar(p: Props): JSX.Element {
  const [q, setQ] = useState(p.initial ?? '')
  const [rep, setRep] = useState('')
  const [showRep, setShowRep] = useState(!!p.replace)
  const input = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => {
    setShowRep((v) => v || !!p.replace)
    input.current?.focus()
    input.current?.select()
  }, [p.openKey])
  useEffect(() => {
    if (p.initial != null && p.initial !== q) {
      setQ(p.initial)
      p.onQuery(p.initial)
    }
  }, [p.initial, p.openKey])

  const key = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      p.onClose()
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      p.onMove(e.shiftKey ? -1 : 1)
    }
  }
  const btn = 'rounded p-1 text-ink-3 hover:bg-bubble hover:text-ink disabled:opacity-30'
  return (
    <div data-find-skip className="absolute right-4 top-2 z-20 w-[340px] rounded-xl border border-line bg-card p-1.5 text-[12.5px] shadow-lg">
      <div className="flex items-center gap-1">
        {p.canReplace && (
          <button className={btn} title="替换（Ctrl+H）" onClick={() => setShowRep(!showRep)}>
            <Replace size={13} />
          </button>
        )}
        <input
          ref={input}
          className="min-w-0 flex-1 rounded-md border border-line bg-page px-2 py-1 text-[13px]"
          placeholder="查找"
          value={q}
          onChange={(e) => {
            setQ(e.target.value)
            p.onQuery(e.target.value)
          }}
          onKeyDown={key}
        />
        <span className={`w-[64px] shrink-0 text-center ${q && !p.count ? 'text-red-500' : 'text-ink-3'}`}>{q ? (p.count ? `${p.cur + 1}/${p.count}` : '无结果') : ''}</span>
        <button className={btn} title="上一处（Shift+Enter）" disabled={!p.count} onClick={() => p.onMove(-1)}>
          <ChevronUp size={14} />
        </button>
        <button className={btn} title="下一处（Enter）" disabled={!p.count} onClick={() => p.onMove(1)}>
          <ChevronDown size={14} />
        </button>
        <button className={btn} title="关闭（Esc）" onClick={p.onClose}>
          <X size={14} />
        </button>
      </div>
      {p.canReplace && showRep && (
        <div className="mt-1 flex items-center gap-1 pl-[26px]">
          <input
            className="min-w-0 flex-1 rounded-md border border-line bg-page px-2 py-1 text-[13px]"
            placeholder="替换为"
            value={rep}
            onChange={(e) => setRep(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') key(e)
              else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                p.onReplace?.(rep, e.ctrlKey || e.metaKey)
              }
            }}
          />
          <button className="rounded-md border border-line px-2 py-1 hover:border-accent hover:text-accent disabled:opacity-40" disabled={!p.count} title="替换当前这处（Enter）" onClick={() => p.onReplace?.(rep, false)}>
            替换
          </button>
          <button className="rounded-md border border-line px-2 py-1 hover:border-accent hover:text-accent disabled:opacity-40" disabled={!p.count} title="全部替换（Ctrl+Enter）" onClick={() => p.onReplace?.(rep, true)}>
            全部
          </button>
        </div>
      )}
    </div>
  )
}
