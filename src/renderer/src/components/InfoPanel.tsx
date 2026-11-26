import { useEffect, useState } from 'react'
import { Archive, ChevronDown, ChevronRight, Cpu, FileImage, Film, Loader2, RefreshCw } from 'lucide-react'
import { useStore } from '../store'
import { ChromeButtons, type PanelChrome } from './Panels'
import { useContextUsage } from './Composer'

interface Breakdown {
  limit: number
  threshold: number
  used: number
  isEstimate: boolean
  parts: { key: string; label: string; tokens: number; color: string }[]
  toolCount: number
}

function Section({ title, children, defaultOpen = true }: { title: string; children: React.ReactNode; defaultOpen?: boolean }): JSX.Element {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="rounded-xl border border-line bg-card">
      <button className="flex w-full items-center gap-1 px-4 py-2.5 text-left text-[14px] font-medium" onClick={() => setOpen(!open)}>
        {title}
        {open ? <ChevronDown size={14} className="text-ink-3" /> : <ChevronRight size={14} className="text-ink-3" />}
      </button>
      {open && <div className="px-4 pb-3">{children}</div>}
    </div>
  )
}

const fmt = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

export default function InfoPanel(chrome: PanelChrome): JSX.Element {
  const current = useStore((s) => s.current)
  const settings = useStore((s) => s.settings)
  const mcp = useStore((s) => s.mcp)
  const running = useStore((s) => s.running)
  const sessions = useStore((s) => s.sessions)
  const compact = useStore((s) => s.compact)
  const usage = useContextUsage()
  const [bd, setBd] = useState<Breakdown | null>(null)
  const [spark, setSpark] = useState<any>(null)
  const [host, setHost] = useState('')
  const [compactMsg, setCompactMsg] = useState('')

  const reload = (): void => {
    if (current) window.luna.agent.breakdown(current.id).then(setBd)
    window.luna.spark.status().then(setSpark)
    window.luna.app.hostname().then(setHost)
  }
  useEffect(reload, [current?.id, current?.messages.length, running])

  // 产出：本会话工具生成的图片 / 视频
  const outputs = (current?.messages ?? []).flatMap((m) =>
    (m.toolCalls ?? []).flatMap((t) => [...(t.images ?? []).map((im) => ({ kind: 'image' as const, name: im.file, src: `luna-media://media/${im.file}`, tool: t.name })), ...(t.files ?? []).filter((f) => f.content_type?.startsWith('video/')).map((f) => ({ kind: 'video' as const, name: f.name, src: f.url, tool: t.name }))])
  )
  const runningSessions = sessions.filter((s) => s.id === current?.id && running)

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b border-line bg-side px-2 py-1.5">
        <span className="text-[13.5px] font-medium">会话信息</span>
        <button className="rounded p-1 text-ink-3 hover:text-ink" onClick={reload}>
          <RefreshCw size={13} />
        </button>
        <div className="flex-1" />
        <ChromeButtons {...chrome} />
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3 text-[13px]">
        <Section title="环境">
          <div className="space-y-1 text-ink-2">
            <div className="flex items-center gap-2"><Cpu size={14} className="text-ink-3" /> {host || '本机'} · Venus {settings.authUser ? `· ${settings.authUser.display}` : ''}</div>
            <div className="flex items-center gap-2"><span className="w-[14px] text-center text-ink-3">◎</span> 模型 {current?.model || settings.model || '未选'}</div>
            <div className="flex items-center gap-2"><span className="w-[14px] text-center text-ink-3">⟲</span> Spark 模式 {spark?.error ? <span className="text-ink-3">未知（{spark.error.slice(0, 40)}）</span> : spark?.mode ?? '…'}{spark?.switching ? '（切换中）' : ''}</div>
            <div className="flex items-center gap-2"><span className="w-[14px] text-center text-ink-3">⇄</span> MCP {mcp.filter((m) => m.connected).length}/{mcp.length}（{mcp.map((m) => `${m.name} ${m.connected ? m.tools : '×'}`).join('，')}）</div>
          </div>
        </Section>

        <Section title="上下文">
          <div className="flex items-baseline justify-between">
            <span className="text-[16px] font-medium">{usage.isEstimate ? '≈' : ''}{usage.pct}% 已用</span>
            <span className="text-ink-3">{fmt(usage.used)} / {fmt(usage.limit)}</span>
          </div>
          <div className="mt-2 flex h-2 overflow-hidden rounded-full bg-bubble">
            {(bd?.parts ?? []).filter((p) => p.key !== 'free' && p.key !== 'buffer').map((p) => (
              <div key={p.key} style={{ width: `${(p.tokens / (bd?.limit ?? 1)) * 100}%`, background: p.color }} title={`${p.label} ${fmt(p.tokens)}`} />
            ))}
          </div>
          <div className="mt-2 space-y-1">
            {(bd?.parts ?? []).map((p) => (
              <div key={p.key} className="flex items-center gap-2">
                <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: p.color }} />
                <span className="flex-1 text-ink-2">{p.label}</span>
                <span className="w-14 text-right text-ink-3">{fmt(p.tokens)}</span>
                <span className="w-12 text-right text-ink-2">{((p.tokens / (bd?.limit ?? 1)) * 100).toFixed(1)}%</span>
              </div>
            ))}
          </div>
          <div className="mt-2 text-[12px] text-ink-3">工具定义 {bd?.toolCount ?? 0} 个{bd?.isEstimate ? '；分项按字数估算，和上一轮真实用量对齐' : ''}</div>
          <div className="mt-2 flex items-center justify-between">
            <span className="text-ink-3">还有 {fmt(Math.max(0, usage.threshold - usage.used))} 到自动压缩</span>
            <button
              className="flex items-center gap-1 rounded-lg border border-line px-2.5 py-1 text-[12.5px] hover:border-accent hover:text-accent disabled:opacity-40"
              disabled={running || (current?.messages.length ?? 0) < 4}
              onClick={async () => {
                setCompactMsg('压缩中…')
                setCompactMsg(await compact())
                reload()
              }}
            >
              <Archive size={12} /> 压缩会话
            </button>
          </div>
          {compactMsg && <div className="mt-1 text-[12px] text-ink-3">{compactMsg}</div>}
        </Section>

        <Section title="产出">
          {outputs.length === 0 ? (
            <div className="text-ink-3">本会话还没有工具生成的图片 / 视频</div>
          ) : (
            <div className="space-y-1">
              {outputs.map((o, i) => (
                <a key={i} href={o.src} target="_blank" rel="noreferrer" className="flex items-center gap-2 rounded px-1 py-0.5 text-ink-2 hover:bg-bubble hover:text-ink" onClick={(e) => { if (o.kind === 'image') { e.preventDefault(); useStore.getState().showArtifact(o.tool, `<html><body style="margin:0;background:#111;display:flex;align-items:center;justify-content:center;height:100vh"><img src="${o.src}" style="max-width:100%;max-height:100%"></body></html>`) } }}>
                  {o.kind === 'image' ? <FileImage size={14} className="text-ink-3" /> : <Film size={14} className="text-ink-3" />}
                  <span className="truncate font-mono text-[12px]">{o.name}</span>
                  <span className="ml-auto text-[11px] text-ink-3">{o.tool}</span>
                </a>
              ))}
            </div>
          )}
        </Section>

        <Section title="后台任务">
          {runningSessions.length === 0 && !running ? (
            <div className="text-ink-3">没有正在运行的任务</div>
          ) : (
            <div className="flex items-center gap-2 text-ink-2">
              <Loader2 size={14} className="spin text-accent" /> 当前会话正在生成 / 调用工具
            </div>
          )}
          {settings.automations.filter((a) => a.enabled).length > 0 && (
            <div className="mt-2 space-y-0.5 text-[12px] text-ink-3">
              {settings.automations.filter((a) => a.enabled).map((a) => (
                <div key={a.id}>⏰ {a.name || '自动任务'}：{a.type === 'daily' ? `每天 ${a.time}` : `每 ${a.minutes} 分钟`}{a.lastRun ? `，上次 ${new Date(a.lastRun).toLocaleString('zh-CN', { hour12: false })}` : ''}</div>
              ))}
            </div>
          )}
        </Section>
      </div>
    </div>
  )
}
