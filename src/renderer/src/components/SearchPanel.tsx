import { useState } from 'react'
import { CircleAlert, CircleCheck, CircleDashed, ExternalLink, MonitorSmartphone } from 'lucide-react'
import { domainOf, type CreditInfo, type SearchParsed } from '@shared/searchParse'
import { useStore } from '../store'

/** 在右侧内嵌浏览器里新开一个标签页 */
function openUrl(url: string): void {
  useStore.setState({ panelOpen: true, panelTab: 'browser' })
  window.luna.browser.newTab(url).catch(() => undefined)
}

/** Spark 上 luna-mcp 的地址（http://主机:8800），取 MCP 设置里 spark 服务的主机；缩略图经它中转（Google 缩略图国内直连打不开） */
function sparkBase(): string {
  const s = useStore.getState().settings
  const spark = s.mcpServers.find((m) => m.name === 'spark') ?? s.mcpServers[0]
  try {
    const u = new URL(spark?.url ?? '')
    return `${u.protocol}//${u.host}`
  } catch {
    return ''
  }
}

const SHOW = 6

function Credit({ c, warn }: { c?: CreditInfo; warn?: string }): JSX.Element | null {
  if (!c && !warn) return null
  const parts: string[] = []
  if (c?.balance != null) parts.push(`余额 ${c.balance.toLocaleString()} 次`)
  if (c?.expires) parts.push(`${c.expires} 到期`)
  if (c?.usedMonth != null) parts.push(`本月已用 ${c.usedMonth} 次`)
  return (
    <span className={`ml-auto text-[11.5px] ${warn ? 'text-amber-600' : 'text-ink-3'}`} title={warn || 'Serper（Google 搜索接口）额度'}>
      {warn ? `⚠ ${warn}` : `Serper ${parts.join(' · ')}`}
    </span>
  )
}

function ImageGrid({ p }: { p: SearchParsed }): JSX.Element {
  const [all, setAll] = useState(false)
  const base = sparkBase()
  const items = all ? p.items : p.items.slice(0, 12)
  return (
    <div className="border-t border-line px-3 py-2 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-2">
        <span>
          {p.items.length} 张图片{p.imageSource ? ` · ${p.imageSource}` : ''}
        </span>
        <Credit c={p.credit} warn={p.creditWarn} />
      </div>
      <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-4">
        {items.map((it) => (
          <div key={it.index + (it.image ?? '')} className="group overflow-hidden rounded-lg border border-line bg-card-2">
            <button className="block aspect-[4/3] w-full overflow-hidden" title={`${it.title}\n${it.size ?? ''}\n点击在右侧打开原图`} onClick={() => openUrl(it.image ?? it.url)}>
              <img
                src={base && it.thumb ? `${base}/search/thumb?u=${encodeURIComponent(it.thumb)}` : it.thumb}
                loading="lazy"
                className="h-full w-full object-cover transition group-hover:scale-105"
                alt=""
                onError={(e) => ((e.currentTarget as HTMLImageElement).style.visibility = 'hidden')}
              />
            </button>
            <div className="flex items-center gap-1 px-1.5 py-1 text-[11px] text-ink-3">
              <span className="min-w-0 flex-1 truncate" title={it.title}>
                {domainOf(it.url)} · {it.size}
              </span>
              <button className="shrink-0 hover:text-accent" title="打开图片所在网页" onClick={() => openUrl(it.url)}>
                <ExternalLink size={11} />
              </button>
            </div>
          </div>
        ))}
      </div>
      {p.items.length > 12 && (
        <button className="mt-1 text-[11.5px] text-accent hover:underline" onClick={() => setAll(!all)}>
          {all ? '收起' : `展开全部 ${p.items.length} 张`}
        </button>
      )}
    </div>
  )
}

/** web_search / fetch_pages / image_search 的结果卡片：搜了哪些关键词、结果来自哪些引擎、每条读没读到正文，点标题在右侧浏览器打开 */
export default function SearchPanel({ p }: { p: SearchParsed }): JSX.Element {
  const [all, setAll] = useState(false)
  if (p.kind === 'image') return <ImageGrid p={p} />
  const items = all ? p.items : p.items.slice(0, SHOW)
  const viaBrowser = p.items.filter((i) => i.viaBrowser).length
  return (
    <div className="border-t border-line px-3 py-2 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-2">
        {p.kind === 'search' ? (
          <span>
            {p.queries.length > 1 ? `${p.queries.length} 组关键词 · ` : ''}
            {p.items.length} 条结果{p.pagesRead ? ` · 读了 ${p.pagesRead} 篇正文` : ''}
            {viaBrowser ? `（${viaBrowser} 篇由 Venus 浏览器补读）` : ''}
          </span>
        ) : (
          <span>
            读取 {p.items.length} 个网页 · 成功 {p.pagesRead} 个{viaBrowser ? `（${viaBrowser} 个由 Venus 浏览器补读）` : ''}
          </span>
        )}
        {p.engineCounts.map(([e, n]) => (
          <span key={e} className="rounded bg-card-2 px-1.5 text-[11.5px] text-ink-2" title={`${n} 条结果的首要来源是 ${e}`}>
            {e} {n}
          </span>
        ))}
        <Credit c={p.credit} warn={p.creditWarn} />
      </div>
      {p.apiError && <div className="mt-1 text-[12px] text-amber-600">Google 接口这次没用上，只用了免费引擎：{p.apiError}</div>}
      {p.queries.length > 1 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {p.queries.map((q) => (
            <span key={q.q} className="max-w-full truncate rounded-full border border-line px-2 py-0.5 text-[11.5px] text-ink-2" title={`${q.q}（${q.n} 条）`}>
              {q.q}
            </span>
          ))}
        </div>
      )}
      <ol className="mt-1.5 space-y-1">
        {items.map((it) => (
          <li key={it.index + it.url} className="flex items-start gap-1.5">
            <span
              className="mt-0.5 shrink-0"
              title={it.page === 'ok' ? `读到正文${it.pageChars ? `（${it.pageChars} 字）` : ''}${it.viaBrowser ? '，Venus 浏览器补读' : ''}` : it.page === 'fail' ? `正文读不到：${it.pageError ?? ''}` : '只有标题和摘要，没去读正文'}
            >
              {it.page === 'ok' ? (
                it.viaBrowser ? <MonitorSmartphone size={13} className="text-sky-600" /> : <CircleCheck size={13} className="text-emerald-600" />
              ) : it.page === 'fail' ? (
                <CircleAlert size={13} className="text-amber-500" />
              ) : (
                <CircleDashed size={13} className="text-ink-3" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <button className="block max-w-full truncate text-left text-ink hover:text-accent hover:underline" title={`${it.url}\n${it.snippet}`} onClick={() => openUrl(it.url)}>
                {it.title}
              </button>
              <div className="flex flex-wrap items-center gap-x-1.5 text-[11.5px] text-ink-3">
                <span className="truncate">{domainOf(it.url)}</span>
                {it.engines.length > 0 && <span>· {it.engines.join('、')}</span>}
                {it.tags && <span>· {it.tags}</span>}
              </div>
            </div>
          </li>
        ))}
      </ol>
      {p.items.length > SHOW && (
        <button className="mt-1 text-[11.5px] text-accent hover:underline" onClick={() => setAll(!all)}>
          {all ? '收起' : `展开全部 ${p.items.length} 条`}
        </button>
      )}
    </div>
  )
}
