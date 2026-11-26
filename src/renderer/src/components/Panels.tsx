import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, File, Folder, FolderOpen, Maximize2, Minimize2, Play, Search, Square, X } from 'lucide-react'
import { useStore } from '../store'

export interface PanelChrome {
  onClose: () => void
  expanded: boolean
  onExpand: () => void
}

/** 面板右上角的 ⤢ × */
export function ChromeButtons({ onClose, expanded, onExpand }: PanelChrome): JSX.Element {
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <button className="rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink" title={expanded ? '恢复宽度' : '放大面板'} onClick={onExpand}>
        {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
      </button>
      <button className="rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink" title="关闭面板" onClick={onClose}>
        <X size={15} />
      </button>
    </div>
  )
}

// ---------- 文件面板 ----------
interface Entry {
  name: string
  dir: boolean
  path: string
}

function Tree({ dir, depth, filter, onOpen }: { dir: string; depth: number; filter: string; onOpen: (p: string) => void }): JSX.Element {
  const [items, setItems] = useState<Entry[] | null>(null)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  useEffect(() => {
    window.luna.files.list(dir).then((r) => setItems(Array.isArray(r) ? r : []))
  }, [dir])
  if (!items) return <div className="px-3 py-1 text-[12px] text-ink-3">读取中…</div>
  const q = filter.trim().toLowerCase()
  return (
    <div>
      {items
        .filter((it) => !q || it.name.toLowerCase().includes(q) || it.dir)
        .map((it) => (
          <div key={it.path}>
            <button
              className="flex w-full items-center gap-1 truncate rounded px-1 py-[3px] text-left text-[13px] text-ink-2 hover:bg-bubble hover:text-ink"
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => (it.dir ? setOpen({ ...open, [it.path]: !open[it.path] }) : onOpen(it.path))}
              title={it.path}
            >
              {it.dir ? (open[it.path] ? <ChevronDown size={12} className="shrink-0 text-ink-3" /> : <ChevronRight size={12} className="shrink-0 text-ink-3" />) : <span className="w-3 shrink-0" />}
              {it.dir ? open[it.path] ? <FolderOpen size={14} className="shrink-0 text-accent" /> : <Folder size={14} className="shrink-0 text-accent" /> : <File size={14} className="shrink-0 text-ink-3" />}
              <span className="truncate">{it.name}</span>
            </button>
            {it.dir && open[it.path] && <Tree dir={it.path} depth={depth + 1} filter={filter} onOpen={onOpen} />}
          </div>
        ))}
    </div>
  )
}

export function FilesPanel(chrome: PanelChrome): JSX.Element {
  const roots = useStore((s) => s.settings.localRoots)
  const [root, setRoot] = useState(roots[0] ?? '')
  const [filter, setFilter] = useState('')
  const [file, setFile] = useState<string | null>(null)
  const [content, setContent] = useState<{ text?: string; image?: string; size?: number; error?: string } | null>(null)

  useEffect(() => {
    if (!root && roots[0]) setRoot(roots[0])
  }, [roots, root])

  const openFile = async (p: string): Promise<void> => {
    setFile(p)
    setContent(await window.luna.files.read(p))
  }
  const pick = async (): Promise<void> => {
    const d = await window.luna.files.pickFolder()
    if (d) setRoot(d)
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b border-line bg-side px-2 py-1.5">
        <Folder size={15} className="text-ink-2" />
        <span className="text-[13.5px] font-medium">文件</span>
        <div className="flex-1" />
        <ChromeButtons {...chrome} />
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex w-[260px] shrink-0 flex-col border-r border-line">
          <div className="flex items-center gap-1 p-2">
            <div className="flex min-w-0 flex-1 items-center gap-1 rounded-lg border border-line bg-card px-2 py-1">
              <Search size={13} className="shrink-0 text-ink-3" />
              <input className="min-w-0 flex-1 bg-transparent text-[12.5px]" placeholder="按文件名过滤" value={filter} onChange={(e) => setFilter(e.target.value)} />
            </div>
            <button className="rounded-md p-1 text-ink-3 hover:bg-card-2 hover:text-ink" title="选择目录" onClick={pick}>
              <FolderOpen size={15} />
            </button>
          </div>
          <select className="mx-2 mb-1 rounded-lg border border-line bg-card px-2 py-1 text-[12px] text-ink-2" value={root} onChange={(e) => setRoot(e.target.value)}>
            {!roots.includes(root) && root && <option value={root}>{root}</option>}
            {roots.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <div className="min-h-0 flex-1 overflow-auto pb-2">{root ? <Tree key={root} dir={root} depth={0} filter={filter} onOpen={openFile} /> : <div className="px-3 text-[12px] text-ink-3">在设置 → 本地文件与终端 里添加目录</div>}</div>
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          {file ? (
            <>
              <div className="truncate border-b border-line px-3 py-1.5 font-mono text-[12px] text-ink-3" title={file}>
                {file}
                {content?.size != null ? ` · ${(content.size / 1024).toFixed(1)} KB` : ''}
              </div>
              <div className="min-h-0 flex-1 overflow-auto">
                {content?.error ? (
                  <div className="p-4 text-[13px] text-red-500">{content.error}</div>
                ) : content?.image ? (
                  <img src={content.image} className="max-w-full p-3" alt="" />
                ) : (
                  <pre className="whitespace-pre-wrap p-3 font-mono text-[12.5px] leading-5">{content?.text ?? '读取中…'}</pre>
                )}
              </div>
            </>
          ) : (
            <div className="flex h-full flex-col items-center justify-center text-ink-3">
              <Folder size={28} />
              <div className="mt-2 text-[13px]">在左边树里点一个文件预览</div>
              <div className="mt-1 text-[12px]">模型通过内置工具 list_local_dir / read_local_file 读取允许目录里的文件</div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ---------- 终端面板 ----------
interface Line {
  type: 'cmd' | 'out' | 'err' | 'info'
  text: string
}

export function TerminalPanel(chrome: PanelChrome): JSX.Element {
  const [lines, setLines] = useState<Line[]>([])
  const [cmd, setCmd] = useState('')
  const [running, setRunning] = useState(false)
  const [cwd, setCwd] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [hi, setHi] = useState(-1)
  const box = useRef<HTMLDivElement>(null)
  const shell = useStore((s) => s.settings.shell)

  useEffect(() => {
    window.luna.terminal.cwd().then(setCwd)
    return window.luna.terminal.onData((p) => {
      if (p.type === 'exit') {
        setRunning(false)
        if (p.data !== '0') setLines((l) => [...l, { type: 'info', text: `退出码 ${p.data}` }])
        window.luna.terminal.cwd().then(setCwd)
      } else {
        const t: Line['type'] = p.type
        setLines((l) => [...l.slice(-2000), { type: t, text: p.data }])
      }
    })
  }, [])
  useEffect(() => {
    const el = box.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines])

  const run = async (): Promise<void> => {
    const c = cmd.trim()
    if (!c || running) return
    if (c === 'cls' || c === 'clear') {
      setLines([])
      setCmd('')
      return
    }
    setLines((l) => [...l, { type: 'cmd', text: `${cwd}> ${c}` }])
    setHistory((h) => [c, ...h.filter((x) => x !== c)].slice(0, 100))
    setHi(-1)
    setCmd('')
    setRunning(true)
    const err = await window.luna.terminal.run(c)
    if (err) {
      setLines((l) => [...l, { type: 'err', text: err }])
      setRunning(false)
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b border-line bg-side px-2 py-1.5">
        <span className="font-mono text-[13px] font-medium">{'>_'}</span>
        <span className="text-[13.5px] font-medium">终端</span>
        <span className="ml-1 rounded bg-card-2 px-1.5 text-[11px] text-ink-3">{shell}</span>
        <span className="ml-2 truncate font-mono text-[11.5px] text-ink-3" title={cwd}>
          {cwd}
        </span>
        <div className="flex-1" />
        {running && (
          <button className="rounded-md p-1 text-red-500 hover:bg-card-2" title="停止" onClick={() => window.luna.terminal.kill()}>
            <Square size={14} />
          </button>
        )}
        <ChromeButtons {...chrome} />
      </div>
      <div ref={box} className="min-h-0 flex-1 overflow-auto bg-[#1f1e1d] p-3 font-mono text-[12.5px] leading-5 text-[#eceae3]">
        {lines.length === 0 && <div className="text-[#8f8d86]">输入命令回车执行（非交互式：一条命令跑完再跑下一条；cd 可切换目录，cls 清屏）。</div>}
        {lines.map((l, i) => (
          <div key={i} className={l.type === 'cmd' ? 'text-[#d97757]' : l.type === 'err' ? 'text-[#ff8a80]' : l.type === 'info' ? 'text-[#8f8d86]' : ''} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
            {l.text}
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2 border-t border-line bg-side px-2 py-1.5">
        <span className="font-mono text-[12px] text-ink-3">{'>'}</span>
        <input
          className="min-w-0 flex-1 bg-transparent font-mono text-[13px] text-ink"
          placeholder={running ? '运行中…' : '命令'}
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') run()
            else if (e.key === 'ArrowUp') {
              const n = Math.min(hi + 1, history.length - 1)
              if (n >= 0) {
                setHi(n)
                setCmd(history[n])
              }
              e.preventDefault()
            } else if (e.key === 'ArrowDown') {
              const n = hi - 1
              setHi(n)
              setCmd(n >= 0 ? history[n] : '')
              e.preventDefault()
            }
          }}
        />
        <button className="rounded-md p-1 text-ink-2 hover:bg-card-2 hover:text-accent disabled:opacity-40" disabled={running || !cmd.trim()} onClick={run} title="运行">
          <Play size={15} />
        </button>
      </div>
    </div>
  )
}
