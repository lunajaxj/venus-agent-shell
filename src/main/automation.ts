/**
 * 自动化：设置里登记的定时任务，到点就新建一个会话发送提示词（Agent 循环照常执行工具）。
 * 每 30 秒检查一次；daily = 每天某时刻（本机时间），interval = 每隔 N 分钟。
 */
import type { BrowserWindow } from 'electron'
import type { Automation } from '@shared/types'
import * as agent from './agent'
import { getSettings, saveSettings } from './settings'
import { createSession } from './store'
import { maybeRunScheduled as apiCheckScheduled } from './apiCheck'

let win: BrowserWindow | null = null
let timer: NodeJS.Timeout | null = null

export function start(w: BrowserWindow): void {
  win = w
  if (timer) clearInterval(timer)
  timer = setInterval(tick, 30_000)
}

function due(a: Automation, now: Date): boolean {
  if (!a.enabled || !a.prompt.trim()) return false
  const last = a.lastRun ?? 0
  if (a.type === 'interval') return now.getTime() - last >= Math.max(1, a.minutes) * 60_000
  const [hh, mm] = (a.time || '09:00').split(':').map((x) => parseInt(x, 10))
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh || 0, mm || 0).getTime()
  // 今天的时刻已到，且上次运行早于今天这个时刻
  return now.getTime() >= today && last < today
}

async function tick(): Promise<void> {
  const now = new Date()
  // 接口回归：设置里填了时间就到点跑一次
  await apiCheckScheduled(now).catch(() => undefined)
  const list = getSettings().automations
  for (const a of list) {
    if (!due(a, now)) continue
    await run(a.id)
  }
}

export async function run(id: string): Promise<string> {
  const s = getSettings()
  const a = s.automations.find((x) => x.id === id)
  if (!a) return '任务不存在'
  saveSettings({ automations: s.automations.map((x) => (x.id === id ? { ...x, lastRun: Date.now() } : x)) })
  const session = createSession(`⏰ ${a.name || '自动任务'} ${new Date().toLocaleString('zh-CN', { hour12: false })}`)
  win?.webContents.send('automation:started', { id, sessionId: session.id })
  agent.runTurn(session.id, a.prompt, []).catch((e) => console.warn('自动任务失败', e))
  return session.id
}
