/** 设置 → 记忆：查看 / 编辑 / 删除记忆文件，确认待确认记忆，让模型"整理记忆"。改动即时生效，不用点保存。 */
import { useEffect, useState } from 'react'
import { Check, ChevronDown, ChevronRight, FolderOpen, Plus, Trash2, Wand2, X } from 'lucide-react'
import type { ConsolidateAction, MemoryDraft, MemoryItem, MemoryType } from '@shared/types'
import { useStore } from '../store'
import { PendingCard } from './PendingMemories'

// 定宽的输入框不能带 w-full（Tailwind 里 w-full 排在 w-32 之后，会盖掉定宽）
const baseCls = 'rounded-lg border border-line bg-card px-3 py-1.5 text-[13.5px] text-ink focus:border-accent'
const inputCls = 'w-full ' + baseCls
const btnCls = 'flex items-center gap-1 rounded-lg border border-line px-3 py-1.5 text-[13px] hover:border-accent hover:text-accent disabled:opacity-40'

const TYPES: MemoryType[] = ['feedback', 'user', 'project', 'reference']
export const TYPE_INFO: Record<MemoryType, { label: string; hint: string; cls: string }> = {
  feedback: { label: '纠正', hint: '你纠正过的做法、以后要 / 不要怎样', cls: 'bg-accent/15 text-accent' },
  user: { label: '用户', hint: '关于你本人的事实和偏好', cls: 'bg-blue-500/15 text-blue-600 dark:text-blue-300' },
  project: { label: '项目', hint: '进行中的事、目标、约束', cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300' },
  reference: { label: '资料', hint: '外部资料、网址、文件位置', cls: 'bg-purple-500/15 text-purple-600 dark:text-purple-300' }
}

export function TypeBadge({ t }: { t: MemoryType }): JSX.Element {
  return <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium ${TYPE_INFO[t].cls}`} title={TYPE_INFO[t].hint}>{TYPE_INFO[t].label}</span>
}

/** 一条记忆的编辑表单（设置页和待确认卡片共用） */
export function MemoryForm({ value, onChange }: { value: MemoryDraft; onChange: (d: MemoryDraft) => void }): JSX.Element {
  const up = (patch: Partial<MemoryDraft>): void => onChange({ ...value, ...patch })
  const needWhy = value.type === 'feedback' || value.type === 'project'
  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <select className={baseCls + ' w-40 shrink-0'} value={value.type} onChange={(e) => up({ type: e.target.value as MemoryType })}>
          {TYPES.map((t) => (
            <option key={t} value={t}>
              {TYPE_INFO[t].label}（{t}）
            </option>
          ))}
        </select>
        <input className={baseCls + ' w-52 shrink-0 font-mono'} value={value.name} placeholder="名称，如 python-utf8-header" onChange={(e) => up({ name: e.target.value })} />
        <input className={baseCls + ' min-w-0 flex-1'} value={value.description} placeholder="一句话摘要（每次对话都会出现在索引里）" onChange={(e) => up({ description: e.target.value })} />
      </div>
      <textarea className={inputCls + ' h-20 resize-y'} value={value.body} placeholder="正文：规则或事实本身，写清楚什么情况下怎么做" onChange={(e) => up({ body: e.target.value })} />
      {(needWhy || value.why || value.how) && (
        <div className="grid grid-cols-2 gap-2">
          <input className={inputCls} value={value.why ?? ''} placeholder={`原因：为什么这样${needWhy ? '（必填）' : ''}`} onChange={(e) => up({ why: e.target.value })} />
          <input className={inputCls} value={value.how ?? ''} placeholder={`怎么用：以后什么情况下照做${needWhy ? '（必填）' : ''}`} onChange={(e) => up({ how: e.target.value })} />
        </div>
      )}
    </div>
  )
}

const draftOf = (m: MemoryItem): MemoryDraft => ({ name: m.name, description: m.description, type: m.type, body: m.body, why: m.why, how: m.how })

function describeAction(a: ConsolidateAction): string {
  if (a.op === 'merge') return `合并 ${a.names.join('、')} → ${a.into.name}：${a.into.description}`
  if (a.op === 'delete') return `删除 ${a.name}`
  return `修改 ${a.name}：` + Object.entries(a.patch).map(([k, v]) => `${k} = ${String(v).slice(0, 60)}`).join('；')
}

export default function MemoryManager(): JSX.Element {
  const pending = useStore((s) => s.pendingMemories)
  const [items, setItems] = useState<MemoryItem[]>([])
  const [dir, setDir] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const [edit, setEdit] = useState<MemoryDraft | null>(null)
  const [creating, setCreating] = useState<MemoryDraft | null>(null)
  const [filter, setFilter] = useState('')
  const [msg, setMsg] = useState('')
  const [planning, setPlanning] = useState(false)
  const [plan, setPlan] = useState<{ summary: string; actions: ConsolidateAction[]; picked: boolean[] } | null>(null)

  const load = (): void => {
    window.luna.memory.list().then(setItems)
  }
  useEffect(() => {
    load()
    window.luna.memory.dir().then(setDir)
    return window.luna.memory.onChanged(load)
  }, [])

  const run = async (fn: () => Promise<unknown>, ok: string): Promise<boolean> => {
    try {
      await fn()
      setMsg(ok)
      load()
      return true
    } catch (e: any) {
      setMsg(String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
      return false
    }
  }

  const q = filter.trim().toLowerCase()
  const shown = q ? items.filter((m) => `${m.name} ${m.description} ${m.body} ${m.why ?? ''} ${m.how ?? ''}`.toLowerCase().includes(q)) : items
  const counts = TYPES.map((t) => [t, items.filter((m) => m.type === t).length] as const).filter(([, n]) => n)

  return (
    <div className="space-y-3">
      {pending.length > 0 && (
        <div className="space-y-2">
          <div className="text-[13px] font-medium">待确认（{pending.length}）：Venus 从出错的地方复盘出的教训，确认后才入库</div>
          {pending.map((p) => (
            <PendingCard key={p.id} p={p} />
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input className={baseCls + ' w-56'} value={filter} placeholder="筛选记忆" onChange={(e) => setFilter(e.target.value)} />
        <button className={btnCls} onClick={() => setCreating({ name: '', description: '', type: 'feedback', body: '', why: '', how: '' })}>
          <Plus size={13} /> 新建
        </button>
        <button
          className={btnCls}
          disabled={planning || items.length < 2}
          title="让模型找出重复的合并、过时的删除；先给出方案，你勾选后才执行"
          onClick={async () => {
            setPlanning(true)
            setMsg('')
            setPlan(null)
            try {
              const p = await window.luna.memory.plan()
              if (p.actions.length) setPlan({ ...p, picked: p.actions.map(() => true) })
              else setMsg(p.summary || '没有需要整理的条目。')
            } catch (e: any) {
              setMsg(String(e?.message ?? e))
            } finally {
              setPlanning(false)
            }
          }}
        >
          <Wand2 size={13} /> {planning ? '模型整理中…' : '整理记忆'}
        </button>
        <button className={btnCls} title={dir} onClick={() => window.luna.memory.reveal()}>
          <FolderOpen size={13} /> 打开目录
        </button>
        <span className="flex-1" />
        <span className="text-[12px] text-ink-3">
          共 {items.length} 条{counts.length ? '：' + counts.map(([t, n]) => `${TYPE_INFO[t].label} ${n}`).join('、') : ''}
        </span>
      </div>
      {msg && <div className="text-[12px] text-ink-2">{msg}</div>}

      {plan && (
        <div className="space-y-2 rounded-xl border border-accent/50 bg-card p-3 text-[13px]">
          <div className="font-medium">整理方案{plan.summary ? `：${plan.summary}` : ''}</div>
          {plan.actions.map((a, i) => (
            <label key={i} className="flex items-start gap-2">
              <input type="checkbox" className="mt-1" checked={plan.picked[i]} onChange={(e) => setPlan({ ...plan, picked: plan.picked.map((x, j) => (j === i ? e.target.checked : x)) })} />
              <div className="min-w-0 flex-1">
                <div className="break-words">{describeAction(a)}</div>
                {a.reason && <div className="text-[12px] text-ink-3">{a.reason}</div>}
              </div>
            </label>
          ))}
          <div className="flex gap-2">
            <button
              className={btnCls}
              disabled={!plan.picked.some(Boolean)}
              onClick={async () => {
                const picked = plan.actions.filter((_, i) => plan.picked[i])
                let r = ''
                if (await run(async () => (r = await window.luna.memory.apply(picked)), '')) {
                  setMsg(r)
                  setPlan(null)
                }
              }}
            >
              <Check size={13} /> 执行勾选的
            </button>
            <button className={btnCls} onClick={() => setPlan(null)}>
              <X size={13} /> 放弃
            </button>
          </div>
        </div>
      )}

      {creating && (
        <div className="space-y-2 rounded-xl border border-accent/50 bg-card p-3">
          <MemoryForm value={creating} onChange={setCreating} />
          <div className="flex gap-2">
            <button className={btnCls} onClick={async () => (await run(() => window.luna.memory.save(creating), '已新建')) && setCreating(null)}>
              <Check size={13} /> 保存
            </button>
            <button className={btnCls} onClick={() => setCreating(null)}>
              <X size={13} /> 取消
            </button>
          </div>
        </div>
      )}

      {shown.map((m) => (
        <div key={m.file} className="rounded-xl border border-line bg-card">
          <button
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px]"
            onClick={() => {
              if (open === m.file) setOpen(null)
              else {
                setOpen(m.file)
                setEdit(draftOf(m))
              }
            }}
          >
            {open === m.file ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}
            <TypeBadge t={m.type} />
            <span className="shrink-0 font-mono text-[12.5px]">{m.name}</span>
            <span className="min-w-0 flex-1 truncate text-ink-2">{m.description}</span>
            <span className="shrink-0 text-[11px] text-ink-3">
              {new Date(m.updatedAt).toLocaleDateString('zh-CN')}
              {m.source === 'model' ? ' · 模型记的' : m.source === 'reflect' ? ' · 复盘' : m.source === 'migrate' ? ' · 旧版迁移' : ''}
            </span>
          </button>
          {open === m.file && edit && (
            <div className="space-y-2 border-t border-line px-3 py-2">
              <MemoryForm value={edit} onChange={setEdit} />
              <div className="flex items-center gap-2">
                <button className={btnCls} onClick={async () => (await run(() => window.luna.memory.save(edit, m.name), '已保存')) && setOpen(null)}>
                  <Check size={13} /> 保存
                </button>
                <button className={btnCls + ' hover:!border-red-400 hover:!text-red-500'} onClick={() => confirm(`删除记忆 ${m.name}？（文件会移到记忆目录的 _trash 里）`) && run(() => window.luna.memory.delete(m.name), '已删除')}>
                  <Trash2 size={13} /> 删除
                </button>
                <span className="flex-1" />
                <span className="truncate text-[11px] text-ink-3">{m.file}</span>
              </div>
            </div>
          )}
        </div>
      ))}
      {!items.length && !creating && <div className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-[13px] text-ink-3">还没有记忆。对话里说"记住…""以后不要…"，或纠正它一次，Venus 就会自己记下来。</div>}
    </div>
  )
}
