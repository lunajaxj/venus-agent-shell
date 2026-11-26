/**
 * Agent 运行日志：每次请求模型、每次调用工具各记一行，存在 userData/luna/logs/agent-YYYY-MM-DD.log。
 * "执行一会忽然停了 / 只想不说"时打开看最后几行：finish、输出了多少字、有没有报错、等了多久都在里面。
 * 只记统计和报错开头，不记对话正文；保留 14 天。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { dataDir } from './settings'

const KEEP_DAYS = 14
let cleaned = false

export function logDir(): string {
  const d = join(dataDir(), 'logs')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

const pad = (n: number): string => String(n).padStart(2, '0')
function stamp(d = new Date()): { day: string; time: string } {
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  return { day, time: `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` }
}

function cleanup(): void {
  if (cleaned) return
  cleaned = true
  const cutoff = Date.now() - KEEP_DAYS * 86400_000
  for (const f of readdirSync(logDir())) {
    const m = /^agent-(\d{4})-(\d{2})-(\d{2})\.log$/.exec(f)
    if (m && new Date(+m[1], +m[2] - 1, +m[3]).getTime() < cutoff) rmSync(join(logDir(), f), { force: true })
  }
}

/** 写一行：时间 [会话标题] 内容 */
export function log(session: string, line: string): void {
  try {
    cleanup()
    const { day, time } = stamp()
    appendFileSync(join(logDir(), `agent-${day}.log`), `${time} [${session.slice(0, 24)}] ${line.replace(/\s*\n\s*/g, ' ⏎ ')}\n`, 'utf-8')
  } catch (e) {
    console.warn('写日志失败', e)
  }
}

/** 今天的日志文件路径（设置里"打开日志"用） */
export function todayFile(): string {
  return join(logDir(), `agent-${stamp().day}.log`)
}
