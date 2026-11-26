import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { useStore, type SearchMode } from '../store'

interface Credit {
  balance?: number | null
  used_month?: number
  used_today?: number
  daily_limit?: number
  monthly_limit?: number
  expires?: string
  days_left?: number
  warn?: string
  none?: boolean
}
interface EngineRow {
  name: string
  ok: boolean
  temporary?: boolean
  results: number
  seconds: number
  error: string
}
interface LogRow {
  t: string
  tool: string
  queries?: string[]
  urls?: string[]
  results?: number
  engines?: Record<string, number>
  pages_ok?: number
  pages_fail?: number
  credits?: number
  cached?: number
  api_error?: string
  error?: string
  source?: string
  seconds?: number
}

const TOOL_NAMES: Record<string, string> = { web_search: '搜索', image_search: '搜图', fetch_pages: '读网页', owui_search: '网页版搜索', owui_load: '网页版读网页', owui_images: '网页版搜图' }
const MODES: { key: SearchMode; label: string }[] = [
  { key: 'off', label: '自动' },
  { key: 'on', label: '联网' },
  { key: 'deep', label: '深度搜索' }
]

/** 设置 → 联网搜索：Serper 额度、免费引擎检测、最近的搜索记录（数据都在 Spark A 的 luna-mcp 上） */
export default function SearchSettings(): JSX.Element {
  const searchMode = useStore((s) => s.searchMode)
  const setSearchMode = useStore((s) => s.setSearchMode)
  const [credit, setCredit] = useState<Credit | null>(null)
  const [engines, setEngines] = useState<{ checked?: string; engines?: Record<string, EngineRow> } | null>(null)
  const [log, setLog] = useState<LogRow[] | null>(null)
  const [checking, setChecking] = useState(false)
  const [err, setErr] = useState('')
  const [limits, setLimits] = useState<{ daily: string; monthly: string }>({ daily: '', monthly: '' })
  const [limitMsg, setLimitMsg] = useState('')
  useEffect(() => {
    if (credit && !credit.none) setLimits({ daily: String(credit.daily_limit ?? ''), monthly: String(credit.monthly_limit ?? '') })
  }, [credit?.daily_limit, credit?.monthly_limit])

  const saveLimits = async (): Promise<void> => {
    const d = Number(limits.daily)
    const m = Number(limits.monthly)
    if (!Number.isFinite(d) || !Number.isFinite(m) || d < 0 || m < 0) return setLimitMsg('请填 0 或正整数（0 = 不限）')
    try {
      await window.luna.search.api('/search/quota', { daily: Math.round(d), monthly: Math.round(m) })
      setLimitMsg('已保存')
      load()
    } catch (e: any) {
      setLimitMsg('保存失败：' + String(e?.message ?? e))
    }
  }

  const load = (): void => {
    setErr('')
    window.luna.search.api('/search/status').then(setCredit).catch((e) => setErr(String(e?.message ?? e)))
    window.luna.search.api('/search/engines').then(setEngines).catch(() => undefined)
    window.luna.search.api('/search/log?n=40').then((j) => setLog(j.items ?? [])).catch(() => setLog([]))
  }
  useEffect(load, [])

  const recheck = async (): Promise<void> => {
    setChecking(true)
    try {
      setEngines(await window.luna.search.api('/search/engines?refresh=1'))
    } catch (e: any) {
      setErr(String(e?.message ?? e))
    }
    setChecking(false)
  }

  const rows = Object.values(engines?.engines ?? {})
  const okN = rows.filter((r) => r.ok).length
  // 同名的（DuckDuckGo 网页 / 新闻）只显示一次
  const seen = new Set<string>()
  const shown = rows.filter((r) => (seen.has(r.name) ? false : (seen.add(r.name), true)))

  return (
    <div className="space-y-4 text-[13px]">
      <div className="text-[12.5px] text-ink-3">联网搜索在 Spark A 上运行：先用 Google（Serper 接口，付费），再补免费引擎的结果；Spark 读不到的网页由 Venus 自己的浏览器补读。</div>

      <div className="rounded-xl border border-line bg-card p-3">
        <div className="mb-2 font-medium">输入框默认档位</div>
        <div className="flex gap-2">
          {MODES.map((m) => (
            <button key={m.key} className={`rounded-lg border px-3 py-1 ${searchMode === m.key ? 'border-accent text-accent' : 'border-line hover:border-accent'}`} onClick={() => setSearchMode(m.key)}>
              {m.label}
            </button>
          ))}
        </div>
        <div className="mt-1.5 text-[12px] text-ink-3">自动 = 模型自己决定要不要搜；联网 = 每次先搜再答；深度搜索 = 多轮搜索、读原文核对，完整报告写进右侧文稿。</div>
      </div>

      <div className="rounded-xl border border-line bg-card p-3">
        <div className="mb-2 flex items-center">
          <span className="font-medium">Google 搜索额度（Serper）</span>
          <button className="ml-auto flex items-center gap-1 text-[12px] text-ink-3 hover:text-accent" onClick={load}>
            <RefreshCw size={12} /> 刷新
          </button>
        </div>
        {err && <div className="text-[12px] text-red-500">{err}</div>}
        {!credit && !err && <div className="text-ink-3">读取中…</div>}
        {credit?.none && <div className="text-ink-3">还没有填 Serper 密钥，搜索只用免费引擎。填密钥：运行 D:\Claude\set_search_key.cmd。</div>}
        {credit && !credit.none && (
          <>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <div className="text-[11.5px] text-ink-3">余额</div>
                <div className="text-[18px] font-semibold">{credit.balance != null ? credit.balance.toLocaleString() : '—'} 次</div>
              </div>
              <div>
                <div className="text-[11.5px] text-ink-3">到期</div>
                <div className="text-[18px] font-semibold">{credit.expires ?? '未设置'}</div>
                {credit.days_left != null && <div className="text-[11.5px] text-ink-3">还有 {Math.round(credit.days_left)} 天</div>}
              </div>
              <div>
                <div className="text-[11.5px] text-ink-3">本月已用 / 今天已用</div>
                <div className="text-[18px] font-semibold">
                  {credit.used_month ?? 0} / {credit.used_today ?? 0} 次
                </div>
              </div>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2 text-[12.5px]">
              <span className="text-ink-2">用量上限：每天</span>
              <input className="w-20 rounded-lg border border-line bg-transparent px-2 py-0.5" value={limits.daily} onChange={(e) => setLimits({ ...limits, daily: e.target.value })} />
              <span className="text-ink-2">次，每月</span>
              <input className="w-24 rounded-lg border border-line bg-transparent px-2 py-0.5" value={limits.monthly} onChange={(e) => setLimits({ ...limits, monthly: e.target.value })} />
              <span className="text-ink-2">次</span>
              <button className="rounded-lg border border-line px-2.5 py-0.5 hover:border-accent hover:text-accent" onClick={saveLimits}>
                保存上限
              </button>
              {limitMsg && <span className="text-ink-3">{limitMsg}</span>}
            </div>
            <div className="mt-1 text-[12px] text-ink-3">超过上限后搜索自动只用免费引擎（不会失败），结果里会写明；0 = 不限。Venus、网页版和手机共用这个上限。</div>
            {credit.warn && <div className="mt-2 text-[12.5px] text-amber-600">⚠ {credit.warn}</div>}
            <div className="mt-2 text-[12px] text-ink-3">每组关键词扣 1 次（要 10 条以上扣 2 次），搜图同样；1 小时内完全相同的搜索直接用缓存，不扣。余额不足 3000 次或离到期不到 30 天时，搜索结果和这里都会提醒。</div>
          </>
        )}
      </div>

      <div className="rounded-xl border border-line bg-card p-3">
        <div className="mb-2 flex items-center">
          <span className="font-medium">免费引擎</span>
          <span className="ml-2 text-[12px] text-ink-3">
            {rows.length ? `${okN}/${rows.length} 个正常 · ${engines?.checked ?? ''} 检测` : '还没检测过'}
          </span>
          <button className="ml-auto flex items-center gap-1 text-[12px] text-ink-3 hover:text-accent disabled:opacity-50" disabled={checking} onClick={recheck}>
            <RefreshCw size={12} className={checking ? 'spin' : ''} /> {checking ? '检测中（约半分钟）…' : '重新检测'}
          </button>
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1">
          {shown.map((r) => (
            <div key={r.name} className="flex items-center gap-2 text-[12.5px]" title={r.error || `${r.results} 条结果`}>
              <span className={r.ok ? 'text-emerald-600' : r.temporary ? 'text-amber-500' : 'text-red-500'}>{r.ok ? '●' : r.temporary ? '◐' : '○'}</span>
              <span className="text-ink">{r.name}</span>
              <span className="truncate text-ink-3">{r.ok ? `${r.seconds} 秒` : r.temporary ? '暂时限流，会自己恢复' : '失效，搜索时自动跳过'}</span>
            </div>
          ))}
        </div>
        <div className="mt-2 text-[12px] text-ink-3">每天自动检测一次；失效的引擎搜索时自动跳过，不拖慢速度。</div>
      </div>

      <div className="rounded-xl border border-line bg-card p-3">
        <div className="mb-2 font-medium">最近的搜索</div>
        {log == null && <div className="text-ink-3">读取中…</div>}
        {log?.length === 0 && <div className="text-ink-3">还没有记录。</div>}
        <div className="max-h-80 overflow-auto">
          <table className="w-full text-[12px]">
            <tbody>
              {(log ?? []).map((r, i) => (
                <tr key={i} className="border-t border-line align-top">
                  <td className="whitespace-nowrap py-1 pr-2 text-ink-3">{r.t.slice(5, 16)}</td>
                  <td className="whitespace-nowrap py-1 pr-2">{TOOL_NAMES[r.tool] ?? r.tool}</td>
                  <td className="py-1 pr-2 text-ink">
                    {(r.queries ?? r.urls ?? []).join(' | ').slice(0, 160)}
                    {(r.api_error || r.error) && <div className="text-amber-600">{r.api_error || r.error}</div>}
                  </td>
                  <td className="whitespace-nowrap py-1 pr-2 text-ink-2">
                    {r.tool === 'fetch_pages' || r.tool === 'owui_load' ? `${r.pages_ok ?? 0}/${(r.pages_ok ?? 0) + (r.pages_fail ?? 0)} 页` : `${r.results ?? 0} 条`}
                    {r.pages_ok ? (r.tool === 'web_search' ? ` · 正文 ${r.pages_ok}` : '') : ''}
                  </td>
                  <td className="whitespace-nowrap py-1 pr-2 text-ink-3" title={r.engines ? Object.entries(r.engines).map(([k, v]) => `${k} ${v}`).join('、') : r.source}>
                    {r.credits ? `扣 ${r.credits} 次` : r.cached ? '缓存' : r.tool === 'fetch_pages' ? '' : '未扣'}
                  </td>
                  <td className="whitespace-nowrap py-1 text-ink-3">{r.seconds != null ? `${r.seconds} 秒` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
