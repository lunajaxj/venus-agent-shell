/** 会话持久化：每个会话一个 JSON 文件（userData/luna/sessions/<id>.json）。 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type { Session, SessionSummary } from '@shared/types'
import { dataDir } from './settings'

const sessions = new Map<string, Session>()
let loaded = false

function dir(): string {
  const d = join(dataDir(), 'sessions')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

function loadAll(): void {
  if (loaded) return
  loaded = true
  for (const f of readdirSync(dir())) {
    if (!f.endsWith('.json')) continue
    try {
      const s = JSON.parse(readFileSync(join(dir(), f), 'utf-8')) as Session
      if (s && s.id) sessions.set(s.id, s)
    } catch (e) {
      console.warn('会话文件损坏，跳过：', f, e)
    }
  }
}

export function listSessions(): SessionSummary[] {
  loadAll()
  return [...sessions.values()]
    .map((s) => ({ id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export function getSession(id: string): Session | undefined {
  loadAll()
  return sessions.get(id)
}

export function createSession(title = '新会话'): Session {
  loadAll()
  const now = Date.now()
  const s: Session = { id: randomUUID(), title, createdAt: now, updatedAt: now, messages: [] }
  sessions.set(s.id, s)
  saveSession(s)
  return s
}

export function saveSession(s: Session): void {
  s.updatedAt = Date.now()
  sessions.set(s.id, s)
  // 流式输出时每 100ms 以上才落盘一次，避免频繁写文件
  const key = s.id
  const now = Date.now()
  const last = lastWrite.get(key) ?? 0
  if (now - last < 100) {
    pending.add(key)
    if (!timer) timer = setTimeout(flush, 150)
    return
  }
  write(s)
}

const lastWrite = new Map<string, number>()
const pending = new Set<string>()
let timer: NodeJS.Timeout | null = null

function write(s: Session): void {
  lastWrite.set(s.id, Date.now())
  writeFileSync(join(dir(), s.id + '.json'), JSON.stringify(s), 'utf-8')
}

export function flush(): void {
  timer = null
  for (const id of pending) {
    const s = sessions.get(id)
    if (s) write(s)
  }
  pending.clear()
}

export function deleteSession(id: string): void {
  loadAll()
  sessions.delete(id)
  const p = join(dir(), id + '.json')
  if (existsSync(p)) rmSync(p)
}

/** 从某条消息分叉出一个新会话：复制到这条消息为止（带上它的工具结果），原会话不动 */
export function forkSession(id: string, messageId: string): Session | undefined {
  const src = getSession(id)
  if (!src) return undefined
  const i = src.messages.findIndex((m) => m.id === messageId)
  if (i < 0) return undefined
  let end = i + 1
  const ids = new Set((src.messages[i].toolCalls ?? []).map((t) => t.id))
  while (end < src.messages.length && src.messages[end].role === 'tool' && ids.has(src.messages[end].toolCallId ?? '')) end++
  const copy = JSON.parse(JSON.stringify({ ...src, messages: src.messages.slice(0, end) })) as Session
  const now = Date.now()
  const s: Session = { ...copy, id: randomUUID(), title: `${src.title}（分叉）`, createdAt: now, updatedAt: now }
  for (const m of s.messages) m.streaming = false
  sessions.set(s.id, s)
  saveSession(s)
  return s
}

/** 导入外部会话：保留原来的时间，不改 updatedAt */
export function importSession(s: Session): void {
  loadAll()
  sessions.set(s.id, s)
  write(s)
}

export function renameSession(id: string, title: string): void {
  const s = getSession(id)
  if (!s) return
  s.title = title
  saveSession(s)
}
