/**
 * 设置 → Spark 模式：当前状态、切换按钮、切换进度。
 * 切换中（/status 的 switching_to 不为空）每 5 秒自动刷新，显示目标、已用时间、模型、A 内存和 /log 的最近 40 行；
 * mode 以 failed: 开头时标红并写明卡在哪一步；"复制日志"把状态和日志拼成一段文字，方便贴给别人排查。
 */
import { useEffect, useRef, useState } from 'react'
import { Copy, Loader2, RefreshCw } from 'lucide-react'

const btnCls = 'flex items-center gap-1 rounded-lg border border-line px-3 py-1.5 text-[13px] hover:border-accent hover:text-accent disabled:opacity-50 disabled:hover:border-line disabled:hover:text-ink'

/** 模式清单以 modeapi 的 /status 里的 modes 为准（服务端改模式不用再发客户端）；读不到时用这份（2026-11-19 的四个模式） */
interface SparkMode {
  id: string
  name: string
  label: string
  takes: string
}
const FALLBACK_MODES: SparkMode[] = [
  { id: 'dealign', name: 'DeepSeek 零拒答版（双机）', label: 'DeepSeek 零拒答版：不拒答，略笨一点（128K，不能生图）', takes: '约 1～3 分钟' },
  { id: 'blackfold', name: 'DeepSeek BLACKFOLD（双机）', label: 'DeepSeek BLACKFOLD：更聪明，偶尔拒答（128K，不能生图）', takes: '约 1～3 分钟' },
  { id: 'single', name: 'A 单机 Qwen + B 生图生视频', label: 'Qwen 单机 + 生图生视频：A 写提示词，B 生图生视频', takes: '约 10～20 分钟' },
  { id: 'video', name: '生图生视频（无语言模型）', label: '只生图生视频：不跑语言模型，两台都生图生视频', takes: '约 3～5 分钟' }
]

interface SparkStatus {
  error?: string
  mode?: string
  mode_name?: string
  switching_to?: string | null
  elapsed?: number
  served?: string[]
  b_media?: string | null
  a_mem_avail_gb?: number
  log?: string
  modes?: SparkMode[]
}

const fmtElapsed = (s: number): string => `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`

/** failed:<目标>:<步骤> → { to, step } */
function failure(mode?: string): { to: string; step: string } | null {
  if (!mode?.startsWith('failed:')) return null
  const [, to = '', ...rest] = mode.split(':')
  return { to, step: rest.join(':') || '未知步骤' }
}

export default function SparkModePanel({ beforeSwitch }: { beforeSwitch: () => Promise<void> }): JSX.Element {
  const [st, setSt] = useState<SparkStatus | null>(null)
  const [log, setLog] = useState('')
  const [msg, setMsg] = useState('')
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)
  /** 刚点了切换：modeapi 的 switching_to 要过一两秒才出现，这段时间也要接着刷新 */
  const [kick, setKick] = useState(0)
  const alive = useRef(true)

  const load = async (): Promise<void> => {
    setLoading(true)
    try {
      const s: SparkStatus = await window.luna.spark.status()
      if (!alive.current) return
      setSt(s)
      if (!s.error) {
        const l = await window.luna.spark.log(40)
        if (alive.current) setLog(l.ok ? l.text : s.log ?? '')
      }
    } finally {
      if (alive.current) setLoading(false)
    }
  }

  useEffect(() => {
    alive.current = true
    load()
    return () => {
      alive.current = false
    }
  }, [])

  const switching = !!st?.switching_to
  useEffect(() => {
    if (!switching && !kick) return
    const t = setInterval(load, 5000)
    // 点切换后最多额外刷新 30 秒等 switching_to 出现，之后就只看 switching_to
    const k = kick ? setTimeout(() => setKick(0), 30_000) : undefined
    return () => {
      clearInterval(t)
      if (k) clearTimeout(k)
    }
  }, [switching, kick])

  const modes = st?.modes?.length ? st.modes : FALLBACK_MODES
  const NAMES: Record<string, string> = Object.fromEntries(modes.map((m) => [m.id, m.name]))
  const fail = failure(st?.mode)
  const lines = (log || st?.log || '').trimEnd()

  const copyLog = async (): Promise<void> => {
    const head = [
      `Spark 模式：${st?.mode_name ?? st?.mode ?? '?'}（${st?.mode ?? '?'}）`,
      switching ? `正在切换到：${NAMES[st!.switching_to!] ?? st!.switching_to}，已用 ${fmtElapsed(st?.elapsed ?? 0)}` : '',
      fail ? `切换失败：目标 ${NAMES[fail.to] ?? fail.to}，卡在「${fail.step}」` : '',
      `8000 端口的模型：${st?.served?.join(' ') || '（没有）'}`,
      `B 生图服务：${st?.b_media === 'comfy' ? '可用' : st?.b_media || '停止'}`,
      `A 可用内存：${st?.a_mem_avail_gb ?? '?'} GB`,
      st?.error ? `读取状态出错：${st.error}` : ''
    ].filter(Boolean)
    await navigator.clipboard.writeText(`${head.join('\n')}\n\n---- sparkmode.log（最近 40 行）----\n${lines}\n`)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const Row = ({ k, children }: { k: string; children: React.ReactNode }): JSX.Element => (
    <div className="flex gap-3 py-0.5">
      <span className="w-28 shrink-0 text-ink-3">{k}</span>
      <span className="min-w-0 break-all">{children}</span>
    </div>
  )

  return (
    <div className="rounded-xl border border-line bg-card p-3 text-[13px]">
      <div className="flex items-center gap-2">
        <span className="font-medium">当前状态</span>
        <button className="rounded p-1 text-ink-3 hover:text-ink" title="刷新" onClick={load}>
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
        </button>
        {(switching || kick > 0) && <span className="text-[12px] text-ink-3">每 5 秒自动刷新</span>}
        <button className={btnCls + ' ml-auto !px-2 !py-1 text-[12px]'} onClick={copyLog} disabled={!st}>
          <Copy size={12} /> {copied ? '已复制' : '复制日志'}
        </button>
      </div>

      {!st && <div className="mt-2 text-ink-3">读取中…</div>}
      {st?.error && <div className="mt-2 rounded-lg border border-red-400/60 bg-red-500/10 p-2 text-red-600">读不到 Spark 状态：{st.error}</div>}
      {st && !st.error && (
        <div className="mt-2">
          {switching && (
            <div className="mb-2 flex items-center gap-2 rounded-lg border border-accent/50 bg-accent/10 p-2">
              <Loader2 size={14} className="animate-spin text-accent" />
              <span>
                正在切换到 <b>{NAMES[st.switching_to!] ?? st.switching_to}</b>，已用 {fmtElapsed(st.elapsed ?? 0)}（{modes.find((m) => m.id === st.switching_to)?.takes ?? '几分钟'}，期间模型不可用）
              </span>
            </div>
          )}
          {fail && (
            <div className="mb-2 rounded-lg border border-red-400/60 bg-red-500/10 p-2 text-red-600">
              切换到 <b>{NAMES[fail.to] ?? fail.to}</b> 失败，卡在「{fail.step}」。下面是日志，点"复制日志"可以整段贴给 Claude 排查。
            </div>
          )}
          <Row k="当前模式">
            <span className={fail ? 'font-medium text-red-600' : 'font-medium'}>
              {fail ? `失败（${st.mode}）` : st.mode?.startsWith('switching') ? `切换中 → ${NAMES[st.mode.split(':')[1]] ?? st.mode.split(':')[1]}` : st.mode_name || st.mode}
            </span>
          </Row>
          <Row k="8000 端口的模型">{st.served?.length ? st.served.join('、') : <span className="text-ink-3">（没有）</span>}</Row>
          <Row k="B 生图服务">{st.b_media === 'comfy' ? '可用' : st.b_media || '停止'}</Row>
          <Row k="A 可用内存">{st.a_mem_avail_gb ?? '?'} GB</Row>
          <div className="mt-2 text-[12px] text-ink-3">切换日志（~/ai/logs/sparkmode.log 最近 40 行）</div>
          <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-lg p-2 font-mono text-[11.5px] leading-[1.5]" style={{ background: 'var(--c-code)' }}>
            {lines
              ? lines.split('\n').map((l, i) => (
                  <div key={i} className={/失败|中止|failed|error|Error|exited/.test(l) ? 'text-red-600' : /完成/.test(l) ? 'text-green-700 dark:text-green-400' : ''}>
                    {l || ' '}
                  </div>
                ))
              : '（没有日志）'}
          </pre>
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        {modes.map((m) => (
          <button
            key={m.id}
            className={btnCls + (st?.mode === m.id ? ' !border-accent !text-accent' : '')}
            disabled={switching || st?.mode === m.id}
            title={st?.mode === m.id ? '现在就是这个模式' : m.takes}
            onClick={async () => {
              if (!confirm(`切换到「${m.name}」？${m.takes}，期间模型不可用。`)) return
              await beforeSwitch()
              const r = await window.luna.spark.switch(m.id)
              setMsg(r.text)
              setKick(Date.now())
              setTimeout(load, 1500)
            }}
          >
            {m.label}
          </button>
        ))}
      </div>
      {msg && <div className="mt-2 text-[12px] text-ink-2">{msg}</div>}
    </div>
  )
}
