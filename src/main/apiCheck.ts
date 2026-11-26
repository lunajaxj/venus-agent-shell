/**
 * api_check（Electron 侧）：重放 api_save 保存的请求（占位符注入凭据），把响应 JSON 结构与上次快照对比，报告新增 / 消失 / 类型变化的字段。
 * 快照和历史存 userData/luna/apichecks/<name>.json；设置「接口回归每天几点跑」到点自动跑，有变化弹系统通知。
 */
import { app, Notification } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import * as webapi from './webapi'
import * as vault from './vault'
import { getSettings, saveSettings } from './settings'
import { formatReports, reportFor, snapshotOf, type CheckReport, type Snapshot } from './apiCheckCore'

interface Stored {
  name: string
  /** 最近 50 次快照（新在后） */
  snapshots: Snapshot[]
  /** 最近 50 条检查记录 */
  history: { time: number; summary: string; changed: boolean }[]
}

export function apiChecksDir(): string {
  const d = join(app.getPath('userData'), 'luna', 'apichecks')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

function load(name: string): Stored {
  const f = join(apiChecksDir(), `${name}.json`)
  if (!existsSync(f)) return { name, snapshots: [], history: [] }
  try {
    return JSON.parse(readFileSync(f, 'utf-8')) as Stored
  } catch {
    return { name, snapshots: [], history: [] }
  }
}

function store(s: Stored): void {
  s.snapshots = s.snapshots.slice(-50)
  s.history = s.history.slice(-50)
  writeFileSync(join(apiChecksDir(), `${s.name}.json`), JSON.stringify(s, null, 2), 'utf-8')
}

async function checkOne(name: string): Promise<CheckReport> {
  const st = load(name)
  const prev = st.snapshots[st.snapshots.length - 1]
  let next: Snapshot
  try {
    const meta = webapi.read(name)
    const sub = await vault.substitute(webapi.build(meta, meta.defaults ?? {}))
    if (sub.missing.length) next = snapshotOf(0, '', 0, vault.missingText(sub.missing))
    else {
      const r = await webapi.request(sub.value)
      next = r.error ? snapshotOf(0, '', 0, r.error) : snapshotOf(r.status, r.body, r.bytes, r.status >= 400 ? `HTTP ${r.status}` : undefined)
      // 非 2xx 也记快照（结构可能就是错误体），但 report 标为失败
    }
  } catch (e: any) {
    next = snapshotOf(0, '', 0, String(e?.message ?? e).slice(0, 200))
  }
  const rep = reportFor(name, prev, next)
  // 请求失败不覆盖基线；成功（含非 2xx 但有体）才存
  if (!next.error || next.status >= 400) st.snapshots.push(next)
  st.history.push({ time: next.time, summary: rep.summary, changed: rep.changed })
  store(st)
  return rep
}

/** name = 接口名或 all */
export async function apiCheck(nameOrAll: string): Promise<{ text: string; changed: number }> {
  const want = String(nameOrAll ?? 'all').trim().replace(/^api_/, '') || 'all'
  const names = want === 'all' ? webapi.list().map((m) => m.name) : [want]
  if (!names.length) return { text: '[接口回归] 还没有 api_save 保存的接口。', changed: 0 }
  const reports: CheckReport[] = []
  for (const n of names) reports.push(await checkOne(n))
  const text = await vault.scrub(formatReports(reports))
  return { text: `${text}\n快照与历史在 ${apiChecksDir()}\\<name>.json；设置 → 自动化 可以定每天几点自动跑、有变化弹通知。`, changed: reports.filter((r) => r.changed).length }
}

/** 某接口的历史（给 api_check 带 history 参数时看） */
export function history(name: string): string {
  const st = load(name.replace(/^api_/, ''))
  if (!st.history.length) return `[接口回归] api_${name} 还没有检查记录。`
  return `[接口回归] api_${st.name} 最近 ${st.history.length} 次：\n${st.history
    .slice()
    .reverse()
    .map((h) => `- ${new Date(h.time).toLocaleString('zh-CN', { hour12: false })} ${h.changed ? '⚠ ' : ''}${h.summary}`)
    .join('\n')}`
}

/** 自动化 tick 调用：设置里填了时间、今天还没跑过且到点了，就跑全部并在有变化时弹通知 */
export async function maybeRunScheduled(now = new Date()): Promise<void> {
  const s = getSettings()
  const t = (s.apiCheckDaily || '').trim()
  if (!/^\d{1,2}:\d{2}$/.test(t)) return
  const [hh, mm] = t.split(':').map((x) => parseInt(x, 10))
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm).getTime()
  if (now.getTime() < today || (s.apiCheckLastRun ?? 0) >= today) return
  saveSettings({ apiCheckLastRun: Date.now() })
  if (!webapi.list().length) return
  try {
    const r = await apiCheck('all')
    if (r.changed > 0 && Notification.isSupported()) {
      new Notification({ title: 'Venus · 接口回归', body: `${r.changed} 个接口的响应结构有变化，详情见 设置 → 自动化 → 接口回归，或在对话里 api_check(all)。` }).show()
    }
  } catch (e) {
    console.warn('接口回归定时任务失败', e)
  }
}
