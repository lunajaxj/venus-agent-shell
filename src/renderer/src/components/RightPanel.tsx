import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Bookmark, BookmarkPlus, Camera, Code2, Cookie, Copy, ExternalLink, FileCode2, Folder, FolderPlus, Globe, GripVertical, LayoutTemplate, Maximize2, Minimize2, Monitor, MonitorPlay, MoreVertical, MousePointer2, Plus, RotateCw, Search, Smartphone, Tablet, Trash2, X, ZoomIn, ZoomOut } from 'lucide-react'
import { useStore } from '../store'
import { FilesPanel, TerminalPanel } from './Panels'
import InfoPanel from './InfoPanel'
import DocPanel from './DocPanel'

/** 占位元素的矩形 → 主进程 WebContentsView 的位置 */
function useViewHolder(): React.RefObject<HTMLDivElement> {
  const holder = useRef<HTMLDivElement>(null)
  const modal = useStore((s) => s.settingsOpen || !!s.confirm || !!s.annotate || !!s.preview)
  // 弹窗打开时把原生视图藏起来，否则它会盖在弹窗上面
  useEffect(() => {
    window.luna.browser.setVisible(!modal)
  }, [modal])
  useLayoutEffect(() => {
    const el = holder.current
    if (!el) return
    let last = ''
    const report = (force = false): void => {
      const r = el.getBoundingClientRect()
      const key = `${r.left},${r.top},${r.width},${r.height}`
      if (!force && key === last) return
      last = key
      window.luna.browser.setBounds({ x: r.left, y: r.top, width: r.width, height: r.height })
    }
    const force = (): void => report(true)
    window.luna.browser.setMode('tabs')
    force()
    // 尺寸变了 ResizeObserver 会报；只是位置变了（侧栏折叠 / 展开、面板切换、顶栏显隐）它不报，
    // 所以再加：窗口 resize、过渡 / 动画结束、主进程的重报请求，以及一个 300ms 的轻量巡检（只在矩形真变了才发）
    const ro = new ResizeObserver(() => report())
    ro.observe(el)
    const onEnd = (): void => report()
    window.addEventListener('resize', force)
    document.addEventListener('transitionend', onEnd, true)
    document.addEventListener('animationend', onEnd, true)
    const unsub = window.luna.browser.onReportBounds(force)
    const timer = window.setInterval(() => report(), 300)
    window.luna.browser.setVisible(true)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', force)
      document.removeEventListener('transitionend', onEnd, true)
      document.removeEventListener('animationend', onEnd, true)
      unsub()
      window.clearInterval(timer)
      window.luna.browser.setVisible(false)
    }
  }, [])
  return holder
}

/** 本机标准浏览器：标签条 + 导航栏 + 页面（Electron WebContentsView） */
function BrowserPanel({ onClose, expanded, onExpand }: { onClose: () => void; expanded: boolean; onExpand: () => void }): JSX.Element {
  const browser = useStore((s) => s.browser)
  const settings = useStore((s) => s.settings)
  const holder = useViewHolder()
  const setSettings = useStore((s) => s.setSettings)
  const [url, setUrl] = useState('')
  const [menu, setMenu] = useState(false)
  const [bm, setBm] = useState(false)
  const [dragUrl, setDragUrl] = useState<string | null>(null)
  const [newFolder, setNewFolder] = useState<string | null>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [findText, setFindText] = useState('')
  const [viewport, setViewport] = useState('desktop')
  const active = browser.tabs.find((t) => t.id === browser.activeId)
  const annotate = useStore((s) => s.annotate)
  const preview = useStore((s) => s.preview)
  const bookmarks = settings.bookmarks || []
  const folders = settings.bookmarkFolders || []
  const addBookmark = (): void => {
    if (active?.url && !bookmarks.some((b) => b.url === active.url)) void setSettings({ bookmarks: [...bookmarks, { title: active.title || active.url, url: active.url }] })
  }
  const delBookmark = (u: string): void => void setSettings({ bookmarks: bookmarks.filter((b) => b.url !== u) })
  const addFolder = (name: string): void => {
    const n = name.trim()
    if (n && !folders.includes(n)) void setSettings({ bookmarkFolders: [...folders, n] })
    setNewFolder(null)
  }
  const delFolder = (name: string): void => void setSettings({ bookmarkFolders: folders.filter((f) => f !== name), bookmarks: bookmarks.map((b) => (b.folder === name ? { ...b, folder: undefined } : b)) })
  const moveToFolder = (url: string, folder?: string): void => void setSettings({ bookmarks: bookmarks.map((b) => (b.url === url ? { ...b, folder } : b)) })
  const reorder = (fromUrl: string, toUrl: string): void => {
    if (fromUrl === toUrl) return
    const arr = [...bookmarks]
    const fi = arr.findIndex((b) => b.url === fromUrl)
    const ti = arr.findIndex((b) => b.url === toUrl)
    if (fi < 0 || ti < 0) return
    const [moved] = arr.splice(fi, 1)
    moved.folder = arr[arr.findIndex((b) => b.url === toUrl)]?.folder // 落到目标所在文件夹
    arr.splice(arr.findIndex((b) => b.url === toUrl), 0, moved)
    void setSettings({ bookmarks: arr })
  }
  const bmRow = (b: { title: string; url: string; folder?: string }): JSX.Element => (
    <div
      key={b.url}
      draggable
      onDragStart={() => setDragUrl(b.url)}
      onDragEnd={() => setDragUrl(null)}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.stopPropagation()
        if (dragUrl) reorder(dragUrl, b.url)
        setDragUrl(null)
      }}
      className="group flex items-center gap-1 px-2 py-1.5 text-ink-2 hover:bg-bubble"
    >
      <GripVertical size={12} className="shrink-0 cursor-grab text-ink-3" />
      <button className="min-w-0 flex-1 truncate text-left hover:text-ink" title={b.url} onClick={() => { window.luna.browser.newTab(b.url); setBm(false) }}>
        {b.title}
      </button>
      {folders.length > 0 && (
        <select className="invisible max-w-[70px] bg-transparent text-[11px] text-ink-3 outline-none group-hover:visible" value={b.folder || ''} onClick={(e) => e.stopPropagation()} onChange={(e) => moveToFolder(b.url, e.target.value || undefined)}>
          <option value="">顶层</option>
          {folders.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      )}
      <button className="invisible rounded p-0.5 text-ink-3 hover:text-red-500 group-hover:visible" onClick={() => delBookmark(b.url)}>
        <X size={12} />
      </button>
    </div>
  )
  // 原生浏览器视图总画在最上层，会盖住下拉菜单 / 标注画布 / 图片预览；它们开着时先把视图藏起来
  useEffect(() => {
    window.luna.browser.setVisible(!(menu || bm || annotate || preview))
  }, [menu, bm, annotate, preview])

  useEffect(() => {
    setUrl(active?.url ?? '')
  }, [active?.url, active?.id])

  const go = (): void => {
    const u = url.trim()
    if (!u) return
    if (active) window.luna.browser.navigate(active.id, u)
    else window.luna.browser.newTab(u)
  }

  return (
    <div className="flex h-full flex-col">
      {/* 标签条：左边标签 + 新建，右边 ⋮ ⤢ × */}
      <div className="flex items-center gap-0.5 border-b border-line bg-side px-1 pt-1">
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {browser.tabs.map((t) => (
            <div
              key={t.id}
              className={`group flex max-w-[170px] shrink-0 cursor-pointer items-center gap-1 rounded-t-lg px-2.5 py-1.5 text-[12.5px] ${t.id === browser.activeId ? 'bg-page text-ink' : 'text-ink-3 hover:bg-card-2'}`}
              onClick={() => window.luna.browser.activate(t.id)}
              title={t.url}
            >
              {t.loading ? <RotateCw size={12} className="spin shrink-0" /> : <Globe size={12} className="shrink-0" />}
              <span className="truncate">{t.title || '新标签页'}</span>
              <button
                className="ml-1 rounded p-0.5 text-ink-3 hover:bg-bubble hover:text-ink"
                onClick={(e) => {
                  e.stopPropagation()
                  window.luna.browser.close(t.id)
                }}
                title="关闭标签"
              >
                <X size={12} />
              </button>
            </div>
          ))}
          <button className="shrink-0 rounded-md p-1.5 text-ink-3 hover:bg-card-2 hover:text-ink" title="新标签页" onClick={() => window.luna.browser.newTab()}>
            <Plus size={14} />
          </button>
        </div>
        <div className="relative flex shrink-0 items-center gap-0.5 pb-1">
          <button className="rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink" title="页内查找" onClick={() => { setFindOpen((v) => !v); if (findOpen) window.luna.browser.stopFind() }}>
            <Search size={15} />
          </button>
          <div className="relative">
            <button className="rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink" title="书签 / 常用站点" onClick={() => setBm(!bm)}>
              <Bookmark size={15} />
            </button>
            {bm && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setBm(false)} />
                <div className="absolute right-0 top-8 z-40 w-64 overflow-hidden rounded-xl border border-line bg-card py-1 text-[13px] shadow-xl">
                  <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink disabled:opacity-40" disabled={!active?.url} onClick={() => { addBookmark(); setBm(false) }}>
                    <BookmarkPlus size={14} /> 收藏当前页
                  </button>
                  <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-3 hover:bg-bubble hover:text-ink" onClick={() => setNewFolder('')}>
                    <FolderPlus size={14} /> 新建文件夹
                  </button>
                  {newFolder !== null && (
                    <input
                      autoFocus
                      className="mx-3 my-1 w-[calc(100%-24px)] rounded border border-accent bg-page px-2 py-1 text-[12.5px]"
                      placeholder="文件夹名，回车"
                      value={newFolder}
                      onChange={(e) => setNewFolder(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') addFolder(newFolder)
                        if (e.key === 'Escape') setNewFolder(null)
                      }}
                      onBlur={() => newFolder && addFolder(newFolder)}
                    />
                  )}
                  <div className="my-1 border-t border-line" />
                  <div className="max-h-72 overflow-auto pb-1">
                    {folders.map((f) => (
                      <div key={f} onDragOver={(e) => e.preventDefault()} onDrop={() => { if (dragUrl) moveToFolder(dragUrl, f); setDragUrl(null) }}>
                        <div className="group/f flex items-center gap-1 px-3 pb-0.5 pt-1.5 text-[11px] font-medium uppercase tracking-wider text-ink-3">
                          <Folder size={11} /> <span className="truncate">{f}</span>
                          <button className="invisible ml-auto rounded p-0.5 hover:text-red-500 group-hover/f:visible" title="删除文件夹" onClick={() => delFolder(f)}>
                            <X size={11} />
                          </button>
                        </div>
                        {bookmarks.filter((b) => b.folder === f).map(bmRow)}
                        {bookmarks.filter((b) => b.folder === f).length === 0 && <div className="px-5 py-1 text-[11px] text-ink-3">（空，拖书签进来）</div>}
                      </div>
                    ))}
                    <div onDragOver={(e) => e.preventDefault()} onDrop={() => { if (dragUrl) moveToFolder(dragUrl, undefined); setDragUrl(null) }}>
                      {folders.length > 0 && bookmarks.some((b) => !b.folder) && <div className="px-3 pb-0.5 pt-1.5 text-[11px] font-medium uppercase tracking-wider text-ink-3">未分组</div>}
                      {bookmarks.filter((b) => !b.folder).map(bmRow)}
                    </div>
                    {bookmarks.length === 0 && <div className="px-3 py-1.5 text-[12px] text-ink-3">还没有书签</div>}
                  </div>
                </div>
              </>
            )}
          </div>
          <button className="rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink" title="更多" onClick={() => setMenu(!menu)}>
            <MoreVertical size={15} />
          </button>
          {menu && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setMenu(false)} />
              <div className="absolute right-0 top-8 z-40 w-64 overflow-hidden rounded-xl border border-line bg-card py-1 text-[13px] shadow-xl">
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink disabled:opacity-40" disabled={!active?.url} onClick={() => { setMenu(false); active?.url && window.luna.shell.openExternal(active.url) }}>
                  <ExternalLink size={14} /> 在系统浏览器打开
                </button>
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink disabled:opacity-40" disabled={!active?.url} onClick={() => { setMenu(false); active?.url && navigator.clipboard.writeText(active.url) }}>
                  <Copy size={14} /> 复制网址
                </button>
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink disabled:opacity-40" disabled={!active} onClick={async () => { setMenu(false); const p = await window.luna.browser.screenshot(); if (p) window.luna.shell.openExternal('file:///' + p.replace(/\\/g, '/')) }}>
                  <Camera size={14} /> 保存网页截图
                </button>
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink" onClick={async () => { setMenu(false); const d = await window.luna.browser.captureScreen(); if (d) useStore.setState({ annotate: d }) }}>
                  <Monitor size={14} /> 全屏截图标注（整个屏幕）
                </button>
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink" onClick={() => { setMenu(false); window.luna.browser.openHtml() }}>
                  <FileCode2 size={14} /> 打开本地网页文件…
                </button>
                <div className="my-1 border-t border-line" />
                <div className="flex items-center gap-1 px-3 py-1.5 text-ink-3">
                  <span className="mr-auto text-[12px]">视口</span>
                  {([['desktop', Monitor, '桌面'], ['mobile', Smartphone, '手机'], ['tablet', Tablet, '平板']] as const).map(([k, Icon, label]) => (
                    <button key={k} title={label} className={`rounded-md p-1 ${viewport === k ? 'bg-accent/15 text-accent' : 'hover:bg-bubble hover:text-ink'}`} onClick={() => { setViewport(k); window.luna.browser.viewport(k) }}>
                      <Icon size={15} />
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-1 px-3 py-1.5 text-ink-3">
                  <span className="mr-auto text-[12px]">缩放</span>
                  <button title="缩小" className="rounded-md p-1 hover:bg-bubble hover:text-ink disabled:opacity-40" disabled={!active} onClick={() => active && window.luna.browser.zoom(-1)}>
                    <ZoomOut size={15} />
                  </button>
                  <button title="复位" className="rounded-md px-1.5 py-1 text-[11px] hover:bg-bubble hover:text-ink disabled:opacity-40" disabled={!active} onClick={() => active && window.luna.browser.zoom(0)}>
                    100%
                  </button>
                  <button title="放大" className="rounded-md p-1 hover:bg-bubble hover:text-ink disabled:opacity-40" disabled={!active} onClick={() => active && window.luna.browser.zoom(1)}>
                    <ZoomIn size={15} />
                  </button>
                </div>
                <div className="my-1 border-t border-line" />
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink" onClick={() => setSettings({ keepCookies: settings.keepCookies === 'quit' ? 'forever' : 'quit' })}>
                  <Cookie size={14} /> 保留 Cookie<span className="ml-auto text-[12px] text-ink-3">{settings.keepCookies === 'quit' ? '退出即清' : '一直保留'}</span>
                </button>
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-red-500" onClick={async () => { setMenu(false); await window.luna.browser.clearData(); active && window.luna.browser.action(active.id, 'reload') }}>
                  <Trash2 size={14} /> 清除浏览数据
                </button>
                <div className="my-1 border-t border-line" />
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink" onClick={() => { setMenu(false); window.luna.browser.newTab(settings.remoteBrowserUrl) }}>
                  <MonitorPlay size={14} /> 打开 Spark 远程浏览器画面
                </button>
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink disabled:opacity-40" disabled={!active} onClick={() => { setMenu(false); active && window.luna.browser.devtools(active.id) }}>
                  <Code2 size={14} /> 开发者工具
                </button>
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink" onClick={() => { setMenu(false); useStore.getState().openSettings('browser') }}>
                  <Globe size={14} /> 浏览器设置（代理）
                </button>
              </div>
            </>
          )}
          <button className="rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink" title={expanded ? '恢复宽度' : '放大面板'} onClick={onExpand}>
            {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button className="rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink" title="关闭面板" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
      </div>
      {/* 导航栏 */}
      <div className="flex items-center gap-1 border-b border-line bg-side px-2 py-1.5">
        <button className="rounded p-1 text-ink-2 hover:bg-card-2 disabled:opacity-30" disabled={!active?.canGoBack} onClick={() => active && window.luna.browser.action(active.id, 'back')}>
          <ArrowLeft size={15} />
        </button>
        <button className="rounded p-1 text-ink-2 hover:bg-card-2 disabled:opacity-30" disabled={!active?.canGoForward} onClick={() => active && window.luna.browser.action(active.id, 'forward')}>
          <ArrowRight size={15} />
        </button>
        <button className="rounded p-1 text-ink-2 hover:bg-card-2 disabled:opacity-30" disabled={!active} onClick={() => active && window.luna.browser.action(active.id, active.loading ? 'stop' : 'reload')}>
          {active?.loading ? <X size={15} /> : <RotateCw size={15} />}
        </button>
        <input
          className="min-w-0 flex-1 rounded-lg border border-line bg-card px-3 py-1 text-center text-[13px] text-ink focus:text-left"
          value={url}
          placeholder="输入网址或搜索"
          onChange={(e) => setUrl(e.target.value)}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => e.key === 'Enter' && go()}
        />
        {findOpen && (
          <div className="flex items-center gap-1 rounded-lg border border-line bg-card px-1.5">
            <Search size={13} className="text-ink-3" />
            <input
              autoFocus
              className="w-28 bg-transparent py-1 text-[13px] text-ink outline-none"
              value={findText}
              placeholder="页内查找"
              onChange={(e) => {
                setFindText(e.target.value)
                window.luna.browser.find(e.target.value)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') window.luna.browser.find(findText)
                if (e.key === 'Escape') {
                  window.luna.browser.stopFind()
                  setFindOpen(false)
                }
              }}
            />
            <button className="rounded p-0.5 text-ink-3 hover:text-ink" onClick={() => { window.luna.browser.stopFind(); setFindOpen(false); setFindText('') }}>
              <X size={13} />
            </button>
          </div>
        )}
        <button className="shrink-0 rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink disabled:opacity-40" title="在当前页面上标注（下方工具栏画箭头 / 框 / 文字）" disabled={!active} onClick={() => window.luna.browser.startAnnotate()}>
          <MousePointer2 size={15} />
        </button>
      </div>
      <div ref={holder} className="relative flex-1 bg-page">
        {!active && (
          <div className="absolute inset-0 flex flex-col items-center justify-center px-8 text-center text-ink-3">
            <Globe size={28} />
            <div className="mt-2 text-[13px]">没有打开的标签页</div>
            <div className="mt-1 max-w-[360px] text-[12px] leading-5">对话里的链接、Agent 浏览的网址都会在这里打开。</div>
            <button className="mt-3 rounded-lg border border-line px-3 py-1.5 text-[13px] hover:border-accent hover:text-accent" onClick={() => window.luna.browser.newTab()}>
              新建标签页
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

const DEMO_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:system-ui,sans-serif;margin:0;padding:28px;background:#faf9f5;color:#1f1e1d}h1{font-weight:600}
.card{background:#fff;border:1px solid #e5e2d8;border-radius:12px;padding:16px;margin-top:12px}button{background:#d97757;color:#fff;border:0;border-radius:8px;padding:8px 14px;font-size:14px}</style></head>
<body><h1>Artifact 预览示例</h1><p>模型回复里的 HTML / SVG 代码块，点右上角的"预览"按钮就会渲染到这里；工具返回的内嵌页面也在这里打开。</p>
<div class="card"><button onclick="document.getElementById('n').textContent=+document.getElementById('n').textContent+1">点我 +1</button> &nbsp; 计数：<b id="n">0</b></div></body></html>`

function ArtifactPanel({ onClose, expanded, onExpand }: { onClose: () => void; expanded: boolean; onExpand: () => void }): JSX.Element {
  const artifacts = useStore((s) => s.artifacts)
  const artifactId = useStore((s) => s.artifactId)
  const closeArtifact = useStore((s) => s.closeArtifact)
  const showArtifact = useStore((s) => s.showArtifact)
  const cur = artifacts.find((a) => a.id === artifactId)
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-0.5 border-b border-line bg-side px-1 pt-1">
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {artifacts.length === 0 && <span className="px-2 py-1.5 text-[12.5px] text-ink-3">Artifact</span>}
          {artifacts.map((a) => (
            <div
              key={a.id}
              className={`flex max-w-[170px] shrink-0 cursor-pointer items-center gap-1 rounded-t-lg px-2.5 py-1.5 text-[12.5px] ${a.id === artifactId ? 'bg-page text-ink' : 'text-ink-3 hover:bg-card-2'}`}
              onClick={() => useStore.setState({ artifactId: a.id })}
            >
              <LayoutTemplate size={12} className="shrink-0" />
              <span className="truncate">{a.title}</span>
              <button
                className="ml-1 rounded p-0.5 text-ink-3 hover:bg-bubble hover:text-ink"
                onClick={(e) => {
                  e.stopPropagation()
                  closeArtifact(a.id)
                }}
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 pb-1">
          <button className="rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink" title={expanded ? '恢复宽度' : '放大面板'} onClick={onExpand}>
            {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button className="rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink" title="关闭面板" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
      </div>
      <div className="flex-1 bg-page">
        {cur ? (
          <iframe title={cur.title} srcDoc={cur.html} sandbox="allow-scripts allow-same-origin allow-forms allow-popups" className="h-full w-full border-0 bg-white" />
        ) : (
          <div className="flex h-full flex-col items-center justify-center px-8 text-center text-ink-3">
            <LayoutTemplate size={28} />
            <div className="mt-2 text-[14px] font-medium text-ink-2">Artifact：预览模型生成的页面</div>
            <div className="mt-2 max-w-[380px] text-[12.5px] leading-5">
              模型回复里的 HTML / SVG 代码块，鼠标移到代码块上点"预览"图标，就会在这里直接渲染成网页；工具返回的内嵌页面也在这里打开。
            </div>
            <button className="mt-3 rounded-lg border border-line px-3 py-1.5 text-[13px] hover:border-accent hover:text-accent" onClick={() => showArtifact('示例', DEMO_HTML)}>
              看个示例
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

export default function RightPanel(): JSX.Element {
  const panelTab = useStore((s) => s.panelTab)
  const setPanel = useStore((s) => s.setPanel)
  const [width, setWidth] = useState(600)
  const [expanded, setExpanded] = useState(false)
  const dragging = useRef(false)

  useEffect(() => {
    const move = (e: MouseEvent): void => {
      if (!dragging.current) return
      setWidth(Math.min(Math.max(380, window.innerWidth - e.clientX), window.innerWidth * 0.75))
    }
    const up = (): void => {
      dragging.current = false
      document.body.style.cursor = ''
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
  }, [])

  const w = expanded ? Math.floor(window.innerWidth * 0.72) : width
  const common = { onClose: () => setPanel(false), expanded, onExpand: () => setExpanded(!expanded) }
  return (
    <aside className="relative flex shrink-0 flex-col border-l border-line bg-side" style={{ width: w }}>
      <div
        className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize hover:bg-accent/30"
        onMouseDown={() => {
          dragging.current = true
          document.body.style.cursor = 'col-resize'
        }}
      />
      {panelTab === 'browser' && <BrowserPanel {...common} />}
      {panelTab === 'artifact' && <ArtifactPanel {...common} />}
      {panelTab === 'files' && <FilesPanel {...common} />}
      {panelTab === 'info' && <InfoPanel {...common} />}
      {panelTab === 'doc' && <DocPanel {...common} />}
      {panelTab === 'terminal' && <TerminalPanel {...common} />}
    </aside>
  )
}
