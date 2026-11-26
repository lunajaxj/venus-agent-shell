import { useEffect, useRef, useState } from 'react'
import { Clock, Download, FolderInput, FolderPlus, LayoutTemplate, PanelLeftClose, PanelLeftOpen, Plus, Search, Settings, Star, Trash2, X } from 'lucide-react'
import { useStore } from '../store'

function groupLabel(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const day = 86400000
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (ts >= startToday) return '今天'
  if (ts >= startToday - day) return '昨天'
  if (ts >= startToday - 7 * day) return '最近 7 天'
  if (ts >= startToday - 30 * day) return '最近 30 天'
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`
}

/** 头像：设置里选的图片，没有就用应用图标 */
export function Avatar({ size }: { size?: number }): JSX.Element {
  const settings = useStore((s) => s.settings)
  const px = size ?? settings.avatarSize ?? 28
  const src = settings.avatar ? `luna-media://media/${settings.avatar.file}` : './icon.png'
  return <img src={src} alt="" className="shrink-0 rounded-full object-cover" style={{ width: px, height: px }} />
}

export default function Sidebar(): JSX.Element {
  const sessions = useStore((s) => s.sessions)
  const current = useStore((s) => s.current)
  const collapsed = useStore((s) => s.sidebarCollapsed)
  const toggle = useStore((s) => s.toggleSidebar)
  const openSession = useStore((s) => s.openSession)
  const newSession = useStore((s) => s.newSession)
  const deleteSession = useStore((s) => s.deleteSession)
  const openSettings = useStore((s) => s.openSettings)
  const settings = useStore((s) => s.settings)
  const mcp = useStore((s) => s.mcp)
  const authUser = useStore((s) => s.auth?.user ?? null)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [editId, setEditId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [projMenu, setProjMenu] = useState<string | null>(null)
  const [newProj, setNewProj] = useState<string | null>(null)
  const renameSession = useStore((s) => s.renameSession)
  const exportSession = useStore((s) => s.exportSession)
  const setSettings = useStore((s) => s.setSettings)
  const [query, setQuery] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  // Ctrl+K / Ctrl+Shift+F：聚焦搜索框（侧栏收起时先展开）
  useEffect(() => {
    const on = (): void => {
      if (useStore.getState().sidebarCollapsed) useStore.getState().toggleSidebar()
      setTimeout(() => {
        searchInput.current?.focus()
        searchInput.current?.select()
      }, 60)
    }
    window.addEventListener('venus:search-sessions', on)
    return () => window.removeEventListener('venus:search-sessions', on)
  }, [])
  const [hits, setHits] = useState<{ id: string; title: string; snippet: string }[] | null>(null)
  useEffect(() => {
    if (!query.trim()) {
      setHits(null)
      return
    }
    const t = setTimeout(() => window.luna.sessions.search(query).then(setHits), 250)
    return () => clearTimeout(t)
  }, [query])

  const pinnedIds = new Set(settings.pinnedSessions || [])
  const togglePin = (id: string): void => {
    const cur = settings.pinnedSessions || []
    setSettings({ pinnedSessions: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id] })
  }
  const projects = settings.projects || []
  const sessionProject = settings.sessionProject || {}
  const assignProject = (id: string, p: string | null): void => {
    const map = { ...sessionProject }
    if (p) map[id] = p
    else delete map[id]
    setSettings({ sessionProject: map })
    setProjMenu(null)
  }
  const addProject = (name: string): void => {
    const n = name.trim()
    if (n && !projects.includes(n)) setSettings({ projects: [...projects, n] })
    setNewProj(null)
  }
  const delProject = (name: string): void => {
    const map = { ...sessionProject }
    for (const k of Object.keys(map)) if (map[k] === name) delete map[k]
    setSettings({ projects: projects.filter((p) => p !== name), sessionProject: map })
  }
  type Grp = { label: string; items: typeof sessions; kind: 'pin' | 'project' | 'date' }
  const groups: Grp[] = []
  const pins = sessions.filter((s) => pinnedIds.has(s.id))
  if (pins.length) groups.push({ label: '置顶', items: pins, kind: 'pin' })
  for (const p of projects) groups.push({ label: p, items: sessions.filter((s) => !pinnedIds.has(s.id) && sessionProject[s.id] === p), kind: 'project' })
  for (const s of sessions) {
    if (pinnedIds.has(s.id)) continue
    if (sessionProject[s.id] && projects.includes(sessionProject[s.id])) continue
    const label = groupLabel(s.updatedAt)
    const last = groups[groups.length - 1]
    if (last && last.kind === 'date' && last.label === label) last.items.push(s)
    else groups.push({ label, items: [s], kind: 'date' })
  }
  const online = mcp.filter((m) => m.connected).length

  if (collapsed) {
    return (
      <aside className="flex w-[52px] flex-col items-center border-r border-line bg-side pt-2">
        <button className="rounded-lg p-2 text-ink-2 hover:bg-bubble" title="展开侧栏" onClick={toggle}>
          <PanelLeftOpen size={18} />
        </button>
        <button className="mt-1 rounded-lg p-2 text-ink-2 hover:bg-bubble" title="新建会话" onClick={newSession}>
          <Plus size={18} />
        </button>
        <div className="flex-1" />
        <button className="mb-3 rounded-full hover:ring-2 hover:ring-accent/50" title="设置" onClick={() => openSettings('appearance')}>
          <Avatar size={28} />
        </button>
      </aside>
    )
  }

  return (
    <aside className="flex w-[248px] shrink-0 flex-col border-r border-line bg-side">
      <div className="flex h-[38px] items-center justify-between px-3">
        <button className="flex items-center gap-2 rounded-lg pl-1 pr-2 hover:bg-bubble" title="外观与头像设置" onClick={() => openSettings('appearance')}>
          <img src="./icon.png" alt="" className="h-5 w-5 rounded-full" />
          <span className="font-serif text-[15px] font-semibold tracking-wide">Venus</span>
        </button>
        <button className="rounded-md p-1 text-ink-3 hover:bg-bubble hover:text-ink" title="收起侧栏" onClick={toggle}>
          <PanelLeftClose size={16} />
        </button>
      </div>
      <div className="px-3 pt-2">
        <div className="flex items-center gap-1 rounded-lg border border-line bg-card px-2 py-1">
          <Search size={13} className="shrink-0 text-ink-3" />
          <input
            ref={searchInput}
            className="min-w-0 flex-1 bg-transparent text-[12.5px]"
            placeholder="搜索会话内容（Ctrl+K）"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.preventDefault()
                setQuery('')
              }
            }}
          />
          {query && (
            <button className="text-ink-3 hover:text-ink" onClick={() => setQuery('')}>
              <X size={12} />
            </button>
          )}
        </div>
      </div>
      <div className="mt-1 px-3 text-[13px]">
        <button className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-ink hover:bg-bubble" title="新建会话" onClick={newSession}>
          <Plus size={15} className="text-accent" /> New
        </button>
        <button className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-ink-2 hover:bg-bubble hover:text-ink" title="新建项目分组" onClick={() => setNewProj('')}>
          <FolderPlus size={15} className="text-ink-3" /> Projects
        </button>
        <button className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-ink-2 hover:bg-bubble hover:text-ink" title="所有生成 / 保存的图片" onClick={() => useStore.setState({ galleryOpen: true })}>
          <LayoutTemplate size={15} className="text-ink-3" /> Artifacts
        </button>
        <button className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-ink-2 hover:bg-bubble hover:text-ink" title="外观 / 模型 / 工具等设置" onClick={() => openSettings('appearance')}>
          <Settings size={15} className="text-ink-3" /> Customize
        </button>
        <button className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-ink-2 hover:bg-bubble hover:text-ink" title="定时自动发送提示词" onClick={() => openSettings('automation')}>
          <Clock size={15} className="text-ink-3" /> Scheduled
        </button>
      </div>
      <nav className="mt-2 flex-1 overflow-y-auto px-2 pb-2">
        {hits && (
          <div className="mb-2">
            <div className="px-2 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wider text-ink-3">搜索结果 {hits.length}</div>
            {hits.map((h) => (
              <div key={h.id} className={`cursor-pointer rounded-lg px-2 py-[6px] text-[13px] ${h.id === current?.id ? 'bg-bubble text-ink' : 'text-ink-2 hover:bg-bubble/60 hover:text-ink'}`} onClick={() => openSession(h.id)}>
                <div className="truncate">{h.title}</div>
                {h.snippet && <div className="truncate text-[11.5px] text-ink-3">…{h.snippet}…</div>}
              </div>
            ))}
            {hits.length === 0 && <div className="px-2 py-1 text-[12px] text-ink-3">没有匹配的会话</div>}
          </div>
        )}
        {!hits && (
          <div className="mb-1 flex items-center justify-between px-2 pt-1">
            <span className="text-[11px] font-medium uppercase tracking-wider text-ink-3">项目</span>
            <button className="rounded p-0.5 text-ink-3 hover:text-accent" title="新建项目" onClick={() => setNewProj('')}>
              <Plus size={13} />
            </button>
          </div>
        )}
        {!hits && newProj !== null && (
          <input
            autoFocus
            className="mb-1 w-full rounded-lg border border-accent bg-card px-2 py-1 text-[12.5px]"
            placeholder="项目名，回车新建"
            value={newProj}
            onChange={(e) => setNewProj(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') addProject(newProj)
              if (e.key === 'Escape') setNewProj(null)
            }}
            onBlur={() => newProj && addProject(newProj)}
          />
        )}
        {!hits && groups.map((g) => (
          <div key={g.kind + g.label} className="mb-2">
            <div className="group/h flex items-center justify-between px-2 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wider text-ink-3">
              <span className="truncate">{g.label}</span>
              {g.kind === 'project' && (
                <button className="invisible rounded p-0.5 hover:text-red-500 group-hover/h:visible" title="删除项目（会话移回按日期分组）" onClick={() => delProject(g.label)}>
                  <X size={12} />
                </button>
              )}
            </div>
            {g.kind === 'project' && g.items.length === 0 && <div className="px-2 pb-1 text-[11.5px] text-ink-3">（空，把会话"移到项目"到这里）</div>}
            {g.items.map((s) => {
              const active = s.id === current?.id
              return (
                <div
                  key={s.id}
                  className={`group flex cursor-pointer items-center rounded-lg px-2 py-[7px] text-[13.5px] ${active ? 'bg-bubble text-ink' : 'text-ink-2 hover:bg-bubble/60 hover:text-ink'}`}
                  onClick={() => openSession(s.id)}
                  onDoubleClick={() => {
                    setEditId(s.id)
                    setEditTitle(s.title)
                  }}
                  title="双击重命名"
                >
                  {editId === s.id ? (
                    <input
                      autoFocus
                      className="min-w-0 flex-1 rounded border border-accent bg-card px-1 text-[13px]"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onBlur={() => {
                        if (editTitle.trim()) renameSession(s.id, editTitle.trim())
                        setEditId(null)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                        if (e.key === 'Escape') setEditId(null)
                      }}
                    />
                  ) : (
                    <span className="min-w-0 flex-1 truncate">{s.title || '新会话'}</span>
                  )}
                  {confirmId === s.id ? (
                    <span className="flex items-center gap-1 text-[11px]">
                      <button
                        className="rounded bg-accent px-1.5 py-0.5 text-white"
                        onClick={(e) => {
                          e.stopPropagation()
                          deleteSession(s.id)
                          setConfirmId(null)
                        }}
                      >
                        删除
                      </button>
                      <button
                        className="rounded px-1.5 py-0.5 hover:bg-card"
                        onClick={(e) => {
                          e.stopPropagation()
                          setConfirmId(null)
                        }}
                      >
                        取消
                      </button>
                    </span>
                  ) : (
                    <span className="flex items-center">
                      <button
                        className={`rounded p-1 hover:text-accent ${pinnedIds.has(s.id) ? 'text-accent' : 'invisible text-ink-3 group-hover:visible'}`}
                        title={pinnedIds.has(s.id) ? '取消置顶' : '置顶'}
                        onClick={(e) => {
                          e.stopPropagation()
                          togglePin(s.id)
                        }}
                      >
                        <Star size={13} fill={pinnedIds.has(s.id) ? 'currentColor' : 'none'} />
                      </button>
                      <span className="invisible flex items-center group-hover:visible">
                      <span className="relative">
                        <button
                          className="rounded p-1 text-ink-3 hover:text-accent"
                          title="移到项目"
                          onClick={(e) => {
                            e.stopPropagation()
                            setProjMenu(projMenu === s.id ? null : s.id)
                          }}
                        >
                          <FolderInput size={13} />
                        </button>
                        {projMenu === s.id && (
                          <>
                            <div className="fixed inset-0 z-30" onClick={(e) => { e.stopPropagation(); setProjMenu(null) }} />
                            <div className="absolute right-0 top-6 z-40 w-40 overflow-hidden rounded-lg border border-line bg-card py-1 text-[12.5px] shadow-xl">
                              {projects.length === 0 && <div className="px-3 py-1 text-ink-3">先用上面的 + 新建项目</div>}
                              {projects.map((p) => (
                                <button key={p} className="flex w-full items-center justify-between px-3 py-1 text-left text-ink-2 hover:bg-bubble hover:text-ink" onClick={(e) => { e.stopPropagation(); assignProject(s.id, p) }}>
                                  <span className="truncate">{p}</span>
                                  {sessionProject[s.id] === p && <span className="text-accent">✓</span>}
                                </button>
                              ))}
                              {sessionProject[s.id] && <button className="w-full px-3 py-1 text-left text-ink-3 hover:bg-bubble hover:text-ink" onClick={(e) => { e.stopPropagation(); assignProject(s.id, null) }}>移出项目</button>}
                            </div>
                          </>
                        )}
                      </span>
                      <button
                        className="rounded p-1 text-ink-3 hover:text-accent"
                        title="导出为 Markdown"
                        onClick={(e) => {
                          e.stopPropagation()
                          exportSession(s.id)
                        }}
                      >
                        <Download size={13} />
                      </button>
                      <button
                        className="rounded p-1 text-ink-3 hover:text-accent"
                        title="删除会话"
                        onClick={(e) => {
                          e.stopPropagation()
                          setConfirmId(s.id)
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                      </span>
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        ))}
      </nav>
      {/* 左下角：用户框（头像 + 名字），点击进设置 */}
      <div className="border-t border-line p-2">
        <button className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left hover:bg-bubble" onClick={() => openSettings('appearance')} title="设置">
          <Avatar />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13.5px] font-medium text-ink">
              {settings.userName || '我'}
              {authUser ? <span className="ml-1 rounded bg-card-2 px-1 text-[10.5px] font-normal text-ink-3">{authUser.role === 'superadmin' ? '超级管理员' : authUser.role === 'admin' ? '管理员' : '用户'}</span> : null}
            </div>
            <div className="flex items-center gap-1 text-[11px] text-ink-3">
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${online ? 'bg-emerald-500' : 'bg-red-400'}`} />
              MCP {online}/{mcp.length} · {settings.model || '未选模型'}
            </div>
          </div>
        </button>
      </div>
    </aside>
  )
}
