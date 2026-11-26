/**
 * api_check 的纯逻辑：响应 JSON 结构快照（键集合 + 类型）的对比与报告。不依赖 Electron，tests/unit/apiCheck.test.ts 直接测。
 */
import { shapeOf } from './reqDiff'

export interface Snapshot {
  time: number
  status: number
  bytes: number
  /** shapeOf(响应 JSON)；非 JSON 响应时是 'text' / 'empty' */
  shape: unknown
  /** 这次请求出错（网络 / 非 2xx）的说明 */
  error?: string
}

export interface ShapeDiff {
  added: string[]
  removed: string[]
  changed: { path: string; from: string; to: string }[]
}

/** 把结构摊平成 路径 → 类型 */
export function flattenShape(shape: unknown, prefix = '$'): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (v: unknown, p: string): void => {
    if (Array.isArray(v)) {
      out[p] = 'array'
      if (v.length) walk(v[0], `${p}[]`)
      return
    }
    if (v && typeof v === 'object') {
      out[p] = 'object'
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, `${p}.${k}`)
      return
    }
    // shapeOf 给字符串带的标注（string（毫秒时间戳））对回归来说是噪音：'12' 变成 'abc' 不算结构变化，只看 string
    out[p] = String(v).replace(/（.*$/, '')
  }
  walk(shape, prefix)
  return out
}

export function diffShapes(prev: unknown, next: unknown): ShapeDiff {
  const a = flattenShape(prev)
  const b = flattenShape(next)
  const d: ShapeDiff = { added: [], removed: [], changed: [] }
  for (const k of Object.keys(b)) if (!(k in a)) d.added.push(k)
  for (const k of Object.keys(a)) {
    if (!(k in b)) d.removed.push(k)
    else if (a[k] !== b[k] && !(a[k] === 'null' || b[k] === 'null')) d.changed.push({ path: k, from: a[k], to: b[k] })
  }
  // 子路径跟着父路径一起没了 / 来了的只报父路径
  const prune = (list: string[]): string[] => list.filter((p) => !list.some((q) => q !== p && p.startsWith(q + '.')) && !list.some((q) => q !== p && p.startsWith(q + '[]')))
  d.added = prune(d.added)
  d.removed = prune(d.removed)
  return d
}

export function hasChange(d: ShapeDiff): boolean {
  return d.added.length + d.removed.length + d.changed.length > 0
}

/** 响应体 → 快照 */
export function snapshotOf(status: number, body: string, bytes: number, error?: string): Snapshot {
  let shape: unknown = body ? 'text' : 'empty'
  const t = body.trim()
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      shape = shapeOf(JSON.parse(t))
    } catch {
      /* 不是 JSON */
    }
  }
  return { time: Date.now(), status, bytes, shape, error }
}

export interface CheckReport {
  name: string
  ok: boolean
  changed: boolean
  summary: string
  detail: string[]
}

export function reportFor(name: string, prev: Snapshot | undefined, next: Snapshot): CheckReport {
  const detail: string[] = []
  if (next.error) return { name, ok: false, changed: false, summary: `请求失败：${next.error}`, detail }
  if (!prev) return { name, ok: true, changed: false, summary: `首次运行，已保存基线（${next.status}，${next.bytes} 字节）`, detail }
  const d = diffShapes(prev.shape, next.shape)
  const statusChanged = prev.status !== next.status
  if (statusChanged) detail.push(`状态码 ${prev.status} → ${next.status}`)
  for (const p of d.added) detail.push(`+ 新增字段 ${p}`)
  for (const p of d.removed) detail.push(`- 消失字段 ${p}`)
  for (const c of d.changed) detail.push(`≠ 类型变化 ${c.path}：${c.from} → ${c.to}`)
  const changed = statusChanged || hasChange(d)
  const when = new Date(prev.time).toLocaleString('zh-CN', { hour12: false })
  return { name, ok: true, changed, summary: changed ? `有变化（对比 ${when} 的快照）：新增 ${d.added.length}、消失 ${d.removed.length}、类型变化 ${d.changed.length}${statusChanged ? '、状态码变了' : ''}` : `无变化（${next.status}，${next.bytes} 字节；对比 ${when} 的快照）`, detail }
}

export function formatReports(reports: CheckReport[]): string {
  const changed = reports.filter((r) => r.changed)
  const failed = reports.filter((r) => !r.ok)
  const head = `[接口回归] 检查了 ${reports.length} 个接口：${changed.length} 个有变化，${failed.length} 个请求失败，${reports.length - changed.length - failed.length} 个无变化`
  const lines = reports.map((r) => `- api_${r.name}：${r.summary}${r.detail.length ? `\n${r.detail.map((x) => `    ${x}`).join('\n')}` : ''}`)
  return `${head}\n${lines.join('\n')}`
}
