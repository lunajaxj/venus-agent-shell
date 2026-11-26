import { useEffect, useMemo, useRef, useState } from 'react'
import { Copy, Download, Eye, FilePlus, FileText, FolderOpen, History, Library, PenLine, Trash2, X } from 'lucide-react'
import type { DocMeta } from '@shared/types'
import { useStore } from '../store'
import { ChromeButtons, type PanelChrome } from './Panels'
import Markdown from './Markdown'
import FindBar, { findInText, scrollTextareaTo, useDomFind, type FindRequest } from './FindBar'

/** 文稿（画布）：模型用 doc_* 工具写 / 改，用户可直接编辑；内容不占对话上下文 */
export default function DocPanel(chrome: PanelChrome): JSX.Element {
  const current = useStore((s) => s.current)
  const doc = current?.doc
  const [title, setTitle] = useState(doc?.title ?? '')
  const [content, setContent] = useState(doc?.content ?? '')
  const [mode, setMode] = useState<'edit' | 'preview'>('preview')
  const [dirty, setDirty] = useState(false)
  const [sel, setSel] = useState('')
  const [histOpen, setHistOpen] = useState(false)
  const [libOpen, setLibOpen] = useState(false)
  const [lib, setLib] = useState<DocMeta[]>([])
  const [info, setInfo] = useState<{ path: string | null; dir: string }>({ path: null, dir: '' })
  const ta = useRef<HTMLTextAreaElement>(null)
  const preview = useRef<HTMLDivElement>(null)
  const saveTimer = useRef<NodeJS.Timeout | null>(null)
  const pending = useRef<{ t: string; c: string } | null>(null)
  const [savedFlash, setSavedFlash] = useState(false)
  // 选中一段后的右键菜单：记下选中的文字和它在正文里的位置
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; text: string; start: number } | null>(null)
  const [notice, setNotice] = useState('')
  const onContextMenu = (e: React.MouseEvent): void => {
    const el = ta.current
    let text = ''
    let start = -1
    if (mode === 'edit' && el && el.selectionEnd > el.selectionStart) {
      text = el.value.slice(el.selectionStart, el.selectionEnd)
      start = el.selectionStart
    } else {
      text = String(window.getSelection() ?? '')
      start = text.trim() ? content.indexOf(text.trim()) : -1
      text = text.trim()
    }
    if (!text.trim()) return // 没选中就用系统的右键菜单
    e.preventDefault()
    setCtxMenu({ x: e.clientX, y: e.clientY, text, start })
  }
  // 会话 / 模型改动同步进来（用户正在编辑且未保存时不覆盖）
  useEffect(() => {
    if (dirty) return
    setTitle(doc?.title ?? '')
    // textarea 会把 \r\n 变成 \n：正文也统一成 \n，选中、查找、替换的位置才对得上
    setContent((doc?.content ?? '').replace(/\r\n?/g, '\n'))
  }, [doc?.updatedAt, doc?.title, current?.id, dirty])

  // 保存路径（标题改了文件会跟着改名）
  useEffect(() => {
    if (current) window.luna.doc.info(current.id).then(setInfo).catch(() => undefined)
  }, [current?.id, doc?.updatedAt, doc?.title])
  const loadLib = (): void => {
    window.luna.doc.list().then(setLib).catch(() => setLib([]))
  }
  useEffect(() => {
    if (libOpen || !doc) loadLib()
  }, [libOpen, current?.id, !!doc])

  const openDoc = async (id: string): Promise<void> => {
    if (!current) return
    const s = await window.luna.doc.open(current.id, id)
    if (s) {
      setDirty(false)
      useStore.setState({ current: s })
      setLibOpen(false)
      setMode('preview')
    }
  }
  const newDoc = async (): Promise<void> => {
    if (!current) return
    const s = await window.luna.doc.detach(current.id)
    if (s) useStore.setState({ current: s })
    setTitle('')
    setContent('')
    setDirty(false)
    setLibOpen(false)
    setMode('edit')
  }
  const fmtTime = (t: number): string => new Date(t).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

  const flush = async (): Promise<void> => {
    if (!current || !pending.current) return
    if (saveTimer.current) clearTimeout(saveTimer.current)
    const { t, c } = pending.current
    pending.current = null
    const d = await window.luna.doc.set(current.id, { title: t, content: c })
    setDirty(false)
    useStore.setState({ current: { ...useStore.getState().current!, doc: d as any } })
  }
  const save = (t: string, c: string): void => {
    if (!current) return
    pending.current = { t, c }
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(flush, 600)
  }
  // Ctrl+S：马上保存（平时改完 0.6 秒自动保存）
  useEffect(() => {
    const on = (): void => {
      flush().then(() => {
        setSavedFlash(true)
        setTimeout(() => setSavedFlash(false), 1200)
      })
    }
    window.addEventListener('venus:save-doc', on)
    return () => window.removeEventListener('venus:save-doc', on)
  })

  // ---- 查找 / 替换（Ctrl+F / Ctrl+H）：编辑模式在正文里找，预览模式在渲染出来的页面里找 ----
  const [find, setFind] = useState<{ key: number; replace?: boolean; initial?: string } | null>(null)
  const [fq, setFq] = useState('')
  const [fcur, setFcur] = useState(0)
  const hits = useMemo(() => (find && mode === 'edit' ? findInText(content, fq) : []), [find, mode, content, fq])
  const dom = useDomFind(preview, `${mode}|${content.length}|${title}`)
  const gotoHit = (i: number, list = hits): void => {
    const el = ta.current
    if (!el || !list.length) return
    const s0 = list[Math.max(0, Math.min(i, list.length - 1))]
    el.setSelectionRange(s0, s0 + fq.length)
    scrollTextareaTo(el, s0)
  }
  useEffect(() => {
    if (fcur >= hits.length && hits.length) setFcur(hits.length - 1)
  }, [hits.length])
  useEffect(() => {
    const on = (e: Event): void => {
      const r = (e as CustomEvent<FindRequest>).detail
      if (r.scope !== 'doc') {
        closeFind()
        return
      }
      if (r.replace) setMode('edit')
      const el = ta.current
      const picked = (el && mode === 'edit' ? el.value.slice(el.selectionStart, el.selectionEnd) : String(window.getSelection() ?? '')).trim()
      setFind({ key: Date.now(), replace: r.replace, initial: picked && picked.length < 80 && !picked.includes('\n') ? picked : undefined })
    }
    window.addEventListener('venus:find', on)
    return () => window.removeEventListener('venus:find', on)
  })
  const closeFind = (): void => {
    dom.clear()
    setFind(null)
    setFq('')
  }
  useEffect(() => closeFind(), [current?.id])
  // 预览和编辑共用一个查找词：Ctrl+F 在预览里输入后按 Ctrl+H 切到编辑，接着用同一个词
  const onQuery = (q: string): void => {
    setFq(q)
    setFcur(0)
    if (mode !== 'edit') return dom.onQuery(q)
    const list = findInText(content, q)
    if (list.length) setTimeout(() => gotoHit(0, list))
  }
  useEffect(() => {
    if (!find || !fq) return
    if (mode === 'edit') {
      dom.clear()
      const list = findInText(content, fq)
      if (list.length) setTimeout(() => gotoHit(0, list), 50)
    } else setTimeout(() => dom.onQuery(fq), 50)
  }, [mode])
  const onMove = (d: 1 | -1): void => {
    if (mode !== 'edit') return dom.onMove(d)
    if (!hits.length) return
    const i = (fcur + d + hits.length) % hits.length
    setFcur(i)
    gotoHit(i)
  }
  const onReplace = (rep: string, all: boolean): void => {
    if (mode !== 'edit' || !fq || !hits.length) return
    if (all) {
      const re = new RegExp(fq.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
      onEdit(title, content.replace(re, () => rep))
      setFcur(0)
      return
    }
    const s0 = hits[fcur]
    const next = content.slice(0, s0) + rep + content.slice(s0 + fq.length)
    onEdit(title, next)
    // 替换完停在下一处（下一处的位置要按新正文重新算）
    const list = findInText(next, fq)
    const i = list.findIndex((x) => x >= s0 + rep.length)
    const ni = i >= 0 ? i : 0
    setFcur(ni)
    if (list.length) setTimeout(() => gotoHit(ni, list))
  }

  const onEdit = (t: string, c: string): void => {
    setTitle(t)
    setContent(c)
    setDirty(true)
    save(t, c)
  }

  const askRewrite = (picked?: string): void => {
    const text = (picked ?? sel).trim()
    if (!text) return
    const prompt = `请用 doc_replace 修改文稿里下面这段（原文原样匹配）：\n\n"""\n${text}\n"""\n\n修改要求：`
    useStore.setState({ panelOpen: true })
    const ev = new CustomEvent('venus:compose', { detail: prompt })
    window.dispatchEvent(ev)
  }

  if (!current) return <div className="p-4 text-ink-3">没有会话</div>

  return (
    <div data-find-scope="doc" className="relative flex h-full flex-col" onContextMenu={onContextMenu}>
      {ctxMenu && (
        <>
          <div className="fixed inset-0 z-40" onMouseDown={() => setCtxMenu(null)} onContextMenu={(e) => (e.preventDefault(), setCtxMenu(null))} />
          <div className="fixed z-50 w-48 overflow-hidden rounded-lg border border-line bg-card py-1 text-[13px] shadow-xl" style={{ left: ctxMenu.x, top: ctxMenu.y }}>
            <button
              className="block w-full px-3 py-1.5 text-left hover:bg-bubble"
              onClick={() => {
                navigator.clipboard.writeText(ctxMenu.text)
                setCtxMenu(null)
              }}
            >
              复制
            </button>
            <button
              className="block w-full px-3 py-1.5 text-left hover:bg-bubble"
              onClick={() => {
                setCtxMenu(null)
                askRewrite(ctxMenu.text)
              }}
            >
              交给对话里的模型改
            </button>
          </div>
        </>
      )}
      <div className="flex items-center gap-1 border-b border-line bg-side px-2 py-1.5">
        <FileText size={15} className="text-ink-2" />
        <input className="min-w-0 flex-1 bg-transparent text-[13.5px] font-medium text-ink" placeholder="文稿标题" value={title} onChange={(e) => onEdit(e.target.value, content)} />
        <span className="shrink-0 text-[11.5px] text-ink-3">{content.length.toLocaleString()} 字{dirty ? ' · 保存中' : savedFlash ? ' · 已保存' : ''}</span>
        <button className={`rounded-md p-1 ${mode === 'preview' ? 'bg-bubble text-ink' : 'text-ink-3 hover:text-ink'}`} title="预览" onClick={() => setMode('preview')}>
          <Eye size={14} />
        </button>
        <button className={`rounded-md p-1 ${mode === 'edit' ? 'bg-bubble text-ink' : 'text-ink-3 hover:text-ink'}`} title="编辑" onClick={() => setMode('edit')}>
          <PenLine size={14} />
        </button>
        <button className="rounded-md p-1 text-ink-3 hover:text-ink" title="复制全文" onClick={() => navigator.clipboard.writeText(content)}>
          <Copy size={14} />
        </button>
        <button className="rounded-md p-1 text-ink-3 hover:text-ink" title="导出 Markdown / 文本" onClick={() => window.luna.doc.export(current.id)}>
          <Download size={14} />
        </button>
        <button className={`rounded-md p-1 ${libOpen ? 'bg-bubble text-ink' : 'text-ink-3 hover:text-ink'}`} title="文稿库：打开以前写的文稿" onClick={() => setLibOpen(!libOpen)}>
          <Library size={14} />
        </button>
        <button className="rounded-md p-1 text-ink-3 hover:text-ink" title="新建一篇（当前这篇保留在文稿库）" onClick={newDoc}>
          <FilePlus size={14} />
        </button>
        <button className={`rounded-md p-1 ${histOpen ? 'bg-bubble text-ink' : 'text-ink-3 hover:text-ink'}`} title="历史版本" onClick={() => setHistOpen(!histOpen)}>
          <History size={14} />
        </button>
        <button
          className="rounded-md p-1 text-ink-3 hover:text-red-500"
          title="从这个会话移除（文件仍保存在文稿库）"
          onClick={async () => {
            if (!confirm('把这篇文稿从当前会话移除？文件仍保存在文稿库里，随时可以再打开。')) return
            const s = await window.luna.doc.detach(current.id)
            setTitle('')
            setContent('')
            setDirty(false)
            if (s) useStore.setState({ current: s })
          }}
        >
          <Trash2 size={14} />
        </button>
        <ChromeButtons {...chrome} />
      </div>
      {info.path && doc ? (
        <div className="flex items-center gap-1.5 border-b border-line bg-side px-3 py-1 text-[11.5px] text-ink-3">
          <span className="shrink-0">已保存到</span>
          <button className="min-w-0 truncate text-left hover:text-accent hover:underline" title="在文件夹中显示" onClick={() => window.luna.doc.reveal(info.path!)}>
            {info.path}
          </button>
          <button className="shrink-0 rounded p-0.5 hover:text-ink" title="在文件夹中显示" onClick={() => window.luna.doc.reveal(info.path!)}>
            <FolderOpen size={12} />
          </button>
        </div>
      ) : null}
      {libOpen ? (
        <div className="max-h-[45%] overflow-auto border-b border-line bg-card-2 px-3 py-2 text-[12.5px]">
          <div className="mb-1 flex items-center gap-1 text-ink-3">
            <span>文稿库（{lib.length} 篇，点击在当前会话打开）</span>
            <div className="flex-1" />
            <button className="flex items-center gap-1 rounded px-1 hover:text-ink" title={info.dir} onClick={() => window.luna.doc.reveal('')}>
              <FolderOpen size={12} /> 打开文件夹
            </button>
            <button className="rounded p-0.5 hover:text-ink" onClick={() => setLibOpen(false)}>
              <X size={12} />
            </button>
          </div>
          {lib.length === 0 ? <div className="py-2 text-ink-3">还没有文稿</div> : null}
          {lib.map((m) => (
            <div key={m.id} className={`group flex items-center gap-2 rounded px-1.5 py-1 ${m.id === current.docId ? 'bg-bubble' : 'hover:bg-bubble'}`}>
              <button className="min-w-0 flex-1 truncate text-left text-ink-2" title={m.path} onClick={() => openDoc(m.id)}>
                《{m.title}》<span className="text-ink-3"> {m.chars.toLocaleString()} 字 · {fmtTime(m.updatedAt)}{m.id === current.docId ? ' · 当前' : ''}</span>
              </button>
              <button
                className="shrink-0 rounded p-0.5 text-ink-3 opacity-0 hover:text-red-500 group-hover:opacity-100"
                title="删除（移到回收站）"
                onClick={async () => {
                  if (!confirm(`把《${m.title}》移到回收站？`)) return
                  await window.luna.doc.remove(m.id)
                  if (m.id === current.docId) {
                    const s = await window.luna.sessions.get(current.id)
                    if (s) useStore.setState({ current: { ...s, doc: undefined, docId: undefined } })
                  }
                  loadLib()
                }}
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {histOpen && doc?.history?.length ? (
        <div className="max-h-40 overflow-auto border-b border-line bg-card-2 px-3 py-2 text-[12px]">
          <div className="mb-1 text-ink-3">历史版本（点击恢复）</div>
          {[...doc.history].reverse().map((h, i) => (
            <button key={i} className="block w-full truncate rounded px-1 py-0.5 text-left text-ink-2 hover:bg-bubble" onClick={() => onEdit(title, h.content)}>
              {new Date(h.at).toLocaleString('zh-CN', { hour12: false })} · {h.by === 'model' ? '模型' : '我'} · {h.content.length} 字 · {h.content.slice(0, 40).replace(/\s+/g, ' ')}
            </button>
          ))}
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1 bg-page">
        {find && (
          <FindBar
            openKey={find.key}
            initial={find.initial}
            replace={find.replace}
            canReplace={mode === 'edit'}
            count={mode === 'edit' ? hits.length : dom.count}
            cur={mode === 'edit' ? fcur : dom.cur}
            onQuery={onQuery}
            onMove={onMove}
            onReplace={onReplace}
            onClose={closeFind}
          />
        )}
        <div className="h-full overflow-auto">
        {!doc && !content ? (
          <div className="flex h-full flex-col items-center justify-center px-8 text-center text-ink-3">
            <FileText size={28} />
            <div className="mt-2 text-[14px] font-medium text-ink-2">文稿（画布）</div>
            <div className="mt-2 max-w-[380px] text-[12.5px] leading-5">
              让模型"写一篇 / 写第一章"，它会把全文写到这里而不是贴在对话里，之后说"把第二段改成……"它只改那一段。你也可以点编辑直接改，改完模型会读到你的版本。文章本身不占对话上下文。
            </div>
            <div className="mt-3 flex gap-2">
              <button className="rounded-lg border border-line px-3 py-1.5 text-[13px] hover:border-accent hover:text-accent" onClick={() => setMode('edit')}>
                自己新建一篇
              </button>
              <button className="rounded-lg border border-line px-3 py-1.5 text-[13px] hover:border-accent hover:text-accent" onClick={() => setLibOpen(true)}>
                打开已有文稿
              </button>
            </div>
            {lib.length ? (
              <div className="mt-4 w-full max-w-[380px] text-left text-[12.5px]">
                <div className="mb-1 text-ink-3">最近的文稿</div>
                {lib.slice(0, 6).map((m) => (
                  <button key={m.id} className="block w-full truncate rounded px-2 py-1 text-left text-ink-2 hover:bg-bubble" title={m.path} onClick={() => openDoc(m.id)}>
                    《{m.title}》<span className="text-ink-3"> {m.chars.toLocaleString()} 字 · {fmtTime(m.updatedAt)}</span>
                  </button>
                ))}
              </div>
            ) : null}
            {info.dir ? <div className="mt-3 text-[11.5px] text-ink-3">文稿保存在 {info.dir}</div> : null}
          </div>
        ) : mode === 'edit' ? (
          <textarea
            ref={ta}
            className="h-full w-full resize-none bg-transparent px-6 py-4 font-sans text-[15px] leading-8 text-ink"
            value={content}
            placeholder="在这里写或粘贴正文（Markdown）"
            onChange={(e) => onEdit(title, e.target.value)}
            onSelect={(e) => {
              const el = e.target as HTMLTextAreaElement
              setSel(el.value.slice(el.selectionStart, el.selectionEnd))
            }}
          />
        ) : (
          <div ref={preview} className="px-8 py-6 text-[15.5px] leading-8" onMouseUp={() => setSel(String(window.getSelection() ?? ''))}>
            {title && <h1 className="mb-4 font-serif text-[24px] font-semibold">{title}</h1>}
            {/* 正文自己第一行就是同名的 # 标题（模型常这么写）：预览里不再重复显示一遍 */}
            <Markdown text={title ? content.replace(/^\s*#\s+(.+?)\s*(\n|$)/, (m, h: string) => (h.trim() === title.trim() ? '' : m)) : content} />
          </div>
        )}
        </div>
      </div>
      {notice && (
        <div className="flex items-start gap-2 border-t border-amber-400/50 bg-amber-500/10 px-3 py-1.5 text-[12.5px] text-ink">
          <span className="min-w-0 flex-1">{notice}</span>
          <button className="shrink-0 text-ink-3 hover:text-ink" onClick={() => setNotice('')}>
            <X size={12} />
          </button>
        </div>
      )}
      {sel.trim() && (
        <div className="flex items-center gap-2 border-t border-line bg-side px-3 py-1.5 text-[12.5px]">
          <span className="truncate text-ink-3">已选中 {sel.trim().length} 字</span>
          <div className="flex-1" />
          <button className="rounded-lg border border-line px-2.5 py-1 hover:border-accent hover:text-accent" onClick={() => askRewrite()}>
            让模型改这段
          </button>
          <button className="rounded-lg px-2 py-1 text-ink-3 hover:text-ink" onClick={() => setSel('')}>
            取消
          </button>
        </div>
      )}
    </div>
  )
}
