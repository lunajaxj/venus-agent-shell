/** 导入 Open WebUI 的历史会话：读「设置 → 数据 → 导出全部对话」得到的 JSON（chat-export-*.json）。
 *  只取每个会话当前分支（history.currentId 往上追到根），重复导入同一会话会跳过。 */
import { readFileSync } from 'fs'
import { randomUUID } from 'crypto'
import type { ChatMessage, MediaRef, Session } from '@shared/types'
import * as store from './store'
import { saveDataUrl } from './media'

interface OwuiMsg {
  id?: string
  parentId?: string | null
  role?: string
  content?: string
  timestamp?: number
  model?: string
  files?: { type?: string; url?: string; name?: string }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

/** 把 Open WebUI 写进正文的 <details> 块拆出来：思考段 → reasoning，工具调用 → 一行说明 */
function splitContent(raw: string): { content: string; reasoning?: string } {
  const reasoning: string[] = []
  let content = raw.replace(/<details type="reasoning"[^>]*>([\s\S]*?)<\/details>/g, (_m, inner: string) => {
    reasoning.push(
      inner
        .replace(/<summary>[\s\S]*?<\/summary>/, '')
        .replace(/^\s*> ?/gm, '')
        .trim()
    )
    return ''
  })
  content = content.replace(/<details type="tool_calls"[^>]*?name="([^"]*)"[^>]*>[\s\S]*?<\/details>/g, (_m, name: string) => `\n> 🔧 调用了工具 \`${name}\`\n`)
  content = content.replace(/<details type="code_interpreter"[^>]*>[\s\S]*?<\/details>/g, '\n> 🔧 运行了代码\n')
  return { content: content.trim(), reasoning: reasoning.filter(Boolean).join('\n\n') || undefined }
}

function activeBranch(chat: any): OwuiMsg[] {
  const h = chat?.history
  const map: Record<string, OwuiMsg> | undefined = h?.messages
  if (map && Object.keys(map).length) {
    let id: string | null | undefined = h.currentId
    if (!id || !map[id]) {
      // 没有 currentId 时取时间最晚的一条作为分支末端
      id = Object.values(map).sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))[0]?.id
    }
    const out: OwuiMsg[] = []
    const seen = new Set<string>()
    while (id && map[id] && !seen.has(id)) {
      seen.add(id)
      out.push(map[id])
      id = map[id].parentId ?? null
    }
    return out.reverse()
  }
  return Array.isArray(chat?.messages) ? chat.messages : []
}

/** 时间戳统一成毫秒（Open WebUI 有的是秒，有的是毫秒） */
function ms(t: unknown, fallback: number): number {
  const n = Number(t)
  if (!n || !isFinite(n)) return fallback
  return n < 1e12 ? n * 1000 : n
}

function toSession(row: any): Session | null {
  const chat = row?.chat && typeof row.chat === 'object' ? row.chat : row
  const srcId = String(row?.id ?? chat?.id ?? randomUUID())
  const list = activeBranch(chat)
  const created = ms(row?.created_at ?? chat?.timestamp, Date.now())
  const messages: ChatMessage[] = []
  for (const m of list) {
    if (m.role !== 'user' && m.role !== 'assistant') continue
    const { content, reasoning } = splitContent(String(m.content ?? ''))
    const images: MediaRef[] = []
    for (const f of m.files ?? []) {
      if (f?.type === 'image' && typeof f.url === 'string' && f.url.startsWith('data:image/')) {
        try {
          images.push(saveDataUrl(f.url))
        } catch {
          /* 坏图跳过 */
        }
      }
    }
    if (!content && !reasoning && !images.length) continue
    messages.push({
      id: randomUUID(),
      role: m.role,
      content,
      ...(reasoning ? { reasoning } : {}),
      ...(images.length ? { images } : {}),
      ...(m.usage ? { usage: { prompt_tokens: m.usage.prompt_tokens, completion_tokens: m.usage.completion_tokens } } : {}),
      createdAt: ms(m.timestamp, created)
    })
  }
  if (!messages.length) return null
  return {
    id: 'owui-' + srcId,
    title: String(row?.title || chat?.title || '导入的会话').slice(0, 120),
    createdAt: created,
    updatedAt: ms(row?.updated_at, messages[messages.length - 1].createdAt),
    messages
  }
}

export function importOpenWebUI(path: string): { imported: number; skipped: number; empty: number } {
  const data = JSON.parse(readFileSync(path, 'utf-8').replace(/^﻿/, ''))
  const rows: any[] = Array.isArray(data) ? data : Array.isArray(data?.chats) ? data.chats : [data]
  let imported = 0
  let skipped = 0
  let empty = 0
  for (const row of rows) {
    const s = toSession(row)
    if (!s) {
      empty++
      continue
    }
    if (store.getSession(s.id)) {
      skipped++
      continue
    }
    store.importSession(s)
    imported++
  }
  return { imported, skipped, empty }
}
