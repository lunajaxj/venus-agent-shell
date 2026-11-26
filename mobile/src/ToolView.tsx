import { useState } from 'react'
import { AlertCircle, Check, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleDashed, Loader2, MonitorSmartphone } from 'lucide-react'
import { domainOf, parseSearchResult, type SearchParsed } from '@shared/searchParse'
import type { ToolCall } from './api'

const LABELS: Record<string, string> = { web_search: '联网搜索', fetch_pages: '读取网页', image_search: '图片搜索', reverse_image_search: '以图搜图' }

function hintOf(c: ToolCall): string {
  try {
    const a = JSON.parse(c.arguments || '{}')
    if (c.name === 'reverse_image_search') return 'Google Lens'
    if (c.name === 'fetch_pages') {
      const u: string[] = a.urls || []
      return u.length > 1 ? `${domainOf(u[0])} 等 ${u.length} 个` : u[0] ? domainOf(u[0]) : ''
    }
    const qs = String(a.query || '').split(/\n|\|\|/).map((x) => x.trim()).filter(Boolean)
    return qs.length > 1 ? `「${qs[0]}」等 ${qs.length} 组` : qs[0] ? `「${qs[0]}」` : ''
  } catch {
    return ''
  }
}

function Credit({ p }: { p: SearchParsed }): JSX.Element | null {
  if (p.creditWarn) return <div className="mt-1 text-[12px] text-amber-600">⚠ {p.creditWarn}</div>
  return null
}

function Images({ p }: { p: SearchParsed }): JSX.Element {
  const [all, setAll] = useState(false)
  const items = all ? p.items : p.items.slice(0, 9)
  return (
    <div className="px-3 pb-2.5">
      <div className="text-[12px] text-ink-3">
        {p.items.length} 张 · {p.imageSource}
      </div>
      <div className="mt-1.5 grid grid-cols-3 gap-1.5">
        {items.map((it) => (
          <a key={it.index + (it.image || '')} href={it.image} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-lg border border-line bg-card-2">
            <img src={`/search/thumb?u=${encodeURIComponent(it.thumb || it.image || '')}`} loading="lazy" className="aspect-square w-full object-cover" alt="" onError={(e) => ((e.currentTarget as HTMLImageElement).style.visibility = 'hidden')} />
            <div className="truncate px-1 py-0.5 text-[10.5px] text-ink-3">{domainOf(it.url)}</div>
          </a>
        ))}
      </div>
      {p.items.length > 9 && (
        <button className="mt-1 text-[12px] text-accent" onClick={() => setAll(!all)}>
          {all ? '收起' : `展开全部 ${p.items.length} 张`}
        </button>
      )}
      <Credit p={p} />
    </div>
  )
}

function Results({ p }: { p: SearchParsed }): JSX.Element {
  const [all, setAll] = useState(false)
  const items = all ? p.items : p.items.slice(0, 5)
  const viaBrowser = p.items.filter((i) => i.viaBrowser).length
  return (
    <div className="px-3 pb-2.5 text-[13px]">
      <div className="flex flex-wrap items-center gap-1 text-[12px] text-ink-2">
        <span className="mr-1">
          {p.kind === 'search' ? `${p.queries.length > 1 ? p.queries.length + ' 组 · ' : ''}${p.items.length} 条` : `${p.items.length} 个网页`}
          {p.pagesRead ? ` · 读了 ${p.pagesRead} 篇` : ''}
          {viaBrowser ? `（${viaBrowser} 篇浏览器补读）` : ''}
        </span>
        {p.engineCounts.slice(0, 4).map(([e, n]) => (
          <span key={e} className="rounded bg-card-2 px-1.5 text-[11px]">
            {e} {n}
          </span>
        ))}
      </div>
      {p.apiError && <div className="mt-1 text-[12px] text-amber-600">Google 接口这次没用上：{p.apiError}</div>}
      <ol className="mt-1.5 space-y-1.5">
        {items.map((it) => (
          <li key={it.index + it.url} className="flex items-start gap-1.5">
            <span className="mt-[3px] shrink-0">
              {it.page === 'ok' ? (
                it.viaBrowser ? <MonitorSmartphone size={13} className="text-sky-600" /> : <CircleCheck size={13} className="text-emerald-600" />
              ) : it.page === 'fail' ? (
                <CircleAlert size={13} className="text-amber-500" />
              ) : (
                <CircleDashed size={13} className="text-ink-3" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <a href={it.url} target="_blank" rel="noreferrer" className="line-clamp-2 text-ink">
                {it.title}
              </a>
              <div className="truncate text-[11.5px] text-ink-3">
                {domainOf(it.url)}
                {it.engines.length ? ` · ${it.engines.slice(0, 2).join('、')}` : ''}
                {it.page === 'fail' && it.pageError ? ` · ${it.pageError.slice(0, 40)}` : ''}
              </div>
            </div>
          </li>
        ))}
      </ol>
      {p.items.length > 5 && (
        <button className="mt-1 text-[12px] text-accent" onClick={() => setAll(!all)}>
          {all ? '收起' : `展开全部 ${p.items.length} 条`}
        </button>
      )}
      <Credit p={p} />
    </div>
  )
}

/** 一次工具调用：标题行（状态、名称、关键词、用时）+ 搜索 / 读网页 / 搜图的结果卡片 */
export default function ToolView({ c }: { c: ToolCall }): JSX.Element {
  const [open, setOpen] = useState(false)
  const p = c.status === 'done' ? parseSearchResult(c.name, c.result) : null
  const last = c.statusLines[c.statusLines.length - 1]
  return (
    <div className="my-2 overflow-hidden rounded-xl border border-line bg-card text-[13.5px]">
      <button className="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={() => setOpen(!open)}>
        {c.status === 'running' ? <Loader2 size={14} className="spin shrink-0 text-accent" /> : c.status === 'error' ? <AlertCircle size={14} className="shrink-0 text-red-500" /> : <Check size={14} className="shrink-0 text-emerald-600" />}
        <span className="shrink-0 whitespace-nowrap font-medium">{LABELS[c.name] ?? c.name}</span>
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink-2">{c.status === 'running' ? last || hintOf(c) : hintOf(c)}</span>
        <span className="shrink-0 text-[11.5px] text-ink-3">{c.seconds != null ? `${c.seconds}s` : ''}</span>
        {open ? <ChevronDown size={14} className="shrink-0 text-ink-3" /> : <ChevronRight size={14} className="shrink-0 text-ink-3" />}
      </button>
      {p && p.items.length > 0 && (p.kind === 'image' ? <Images p={p} /> : <Results p={p} />)}
      {open && (
        <div className="border-t border-line px-3 py-2 text-[12px] text-ink-2">
          {c.statusLines.length > 0 && (
            <ul className="mb-1.5">
              {c.statusLines.map((l, i) => (
                <li key={i}>· {l}</li>
              ))}
            </ul>
          )}
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-card-2 p-2 font-mono text-[11px] leading-4">{(c.result || '').slice(0, 6000)}</pre>
        </div>
      )}
    </div>
  )
}
