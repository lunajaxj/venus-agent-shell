/** 待确认记忆：工具报错或用户否定结果后，后台复盘生成的候选教训。用户点确认才入库，避免垃圾记忆。 */
import { useState } from 'react'
import { Check, ChevronDown, ChevronUp, Lightbulb, Pencil, X } from 'lucide-react'
import type { MemoryDraft, PendingMemory } from '@shared/types'
import { useStore } from '../store'
import { MemoryForm, TypeBadge } from './MemoryManager'

const btn = 'flex items-center gap-1 rounded-lg border border-line px-2.5 py-1 text-[12.5px] hover:border-accent hover:text-accent'

export function PendingCard({ p }: { p: PendingMemory }): JSX.Element {
  const [editing, setEditing] = useState(false)
  const [d, setD] = useState<MemoryDraft>({ name: p.name, description: p.description, type: p.type, body: p.body, why: p.why, how: p.how })
  const [err, setErr] = useState('')
  return (
    <div className="rounded-xl border border-line bg-card px-3 py-2 text-[13px]">
      {editing ? (
        <MemoryForm value={d} onChange={setD} />
      ) : (
        <>
          <div className="flex items-center gap-2">
            <TypeBadge t={p.type} />
            <span className="font-medium">{p.description}</span>
          </div>
          <div className="mt-1 whitespace-pre-wrap text-ink-2">{p.body}</div>
          {(p.why || p.how) && (
            <div className="mt-1 text-[12px] text-ink-3">
              {p.why ? `原因：${p.why}` : ''}
              {p.why && p.how ? '　' : ''}
              {p.how ? `怎么用：${p.how}` : ''}
            </div>
          )}
        </>
      )}
      <div className="mt-2 flex items-center gap-2">
        <button className="flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-[12.5px] text-white hover:bg-accent-2" onClick={() => window.luna.memory.confirm(p.id, editing ? d : undefined).catch((e) => setErr(String(e?.message ?? e)))}>
          <Check size={13} /> 确认记住
        </button>
        <button className={btn} onClick={() => setEditing(!editing)}>
          <Pencil size={12} /> {editing ? '收起' : '先改一下'}
        </button>
        <button className={btn} onClick={() => window.luna.memory.dismiss(p.id)}>
          <X size={13} /> 忽略
        </button>
        <span className="flex-1" />
        <span className="truncate text-[11px] text-ink-3" title={p.reason}>
          {p.reason}
        </span>
      </div>
      {err && <div className="mt-1 text-[12px] text-red-500">{err}</div>}
    </div>
  )
}

/** 对话区底部、输入框上方的提示条 */
export default function PendingMemories(): JSX.Element | null {
  const list = useStore((s) => s.pendingMemories)
  const [open, setOpen] = useState(false)
  if (!list.length) return null
  return (
    <div className="shrink-0 px-6 pt-1">
      <div className="mx-auto w-full max-w-[780px] rounded-xl border border-accent/40 bg-card p-2">
        <button className="flex w-full items-center gap-2 px-1 text-left text-[13px]" onClick={() => setOpen(!open)}>
          <Lightbulb size={14} className="shrink-0 text-accent" />
          <span className="shrink-0 font-medium">待确认记忆 {list.length} 条</span>
          <span className="min-w-0 flex-1 truncate text-ink-3">{open ? 'Venus 从出错的地方复盘出的教训，确认后才会记住' : list[0].description}</span>
          {open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
        {open && (
          <div className="mt-2 max-h-72 space-y-2 overflow-y-auto">
            {list.map((p) => (
              <PendingCard key={p.id} p={p} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
