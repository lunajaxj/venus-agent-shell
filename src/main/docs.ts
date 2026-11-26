/**
 * 文稿库：所有会话写过的文稿都存成 Markdown 文件（默认 文档\Venus\文稿\<标题>.md），
 * 会话里只记一个 docId 和工作副本。换会话后可以从文稿库打开任何一篇接着写，
 * 多个会话可以共用同一篇；在外面用记事本 / Typora 改了文件，下次读取时会同步回来。
 */
import { app, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { randomUUID } from 'crypto'
import type { DocMeta, Session } from '@shared/types'
import { dataDir, getSettings } from './settings'
import { getSession, listSessions, saveSession } from './store'

/** 文稿保存目录（设置里可改；默认 文档\Venus\文稿） */
export function docsDir(): string {
  const d = getSettings().docsDir?.trim() || join(app.getPath('documents'), 'Venus', '文稿')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

let index: DocMeta[] | null = null
const indexFile = (): string => join(dataDir(), 'docs.json')

function load(): DocMeta[] {
  if (index) return index
  try {
    index = existsSync(indexFile()) ? (JSON.parse(readFileSync(indexFile(), 'utf-8')) as DocMeta[]) : []
  } catch {
    index = []
  }
  return index
}

function saveIndex(): void {
  writeFileSync(indexFile(), JSON.stringify(load(), null, 1), 'utf-8')
}

const safeName = (t: string): string => (t || '文稿').replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/^\.+/, '').trim().slice(0, 60) || '文稿'

/** 给文稿挑一个不和别的文稿重名的文件路径 */
function pathFor(id: string, title: string): string {
  const base = safeName(title)
  const taken = new Set(load().filter((m) => m.id !== id).map((m) => m.path.toLowerCase()))
  let p = join(docsDir(), `${base}.md`)
  if (taken.has(p.toLowerCase())) p = join(docsDir(), `${base}-${id.slice(0, 4)}.md`)
  return p
}

function render(title: string, content: string): string {
  return `# ${title}\n\n${content.replace(/^\s+/, '')}`
}

/** 读 md 文件：第一行 "# 标题" 当标题，其余是正文 */
function parse(text: string, fallbackTitle: string): { title: string; content: string } {
  text = text.replace(/\r\n?/g, '\n')
  const m = text.match(/^﻿?#\s+(.+)\r?\n/)
  if (!m) return { title: fallbackTitle, content: text }
  return { title: m[1].trim(), content: text.slice(m[0].length).replace(/^\s*\r?\n/, '') }
}

/** 会话的文稿有改动后调用：写入 md 文件、更新文稿库索引（会话还没有 docId 时自动建一篇） */
export function persist(s: Session): void {
  if (!s.doc) return
  const list = load()
  let meta = s.docId ? list.find((m) => m.id === s.docId) : undefined
  if (!meta) {
    meta = { id: s.docId || randomUUID(), title: s.doc.title, path: '', updatedAt: 0, chars: 0 }
    list.push(meta)
    s.docId = meta.id
  }
  const title = s.doc.title || s.title || '文稿'
  // 标题改了 → 文件跟着改名（新名字没被占用时）；设置里换了目录的话，老文稿留在原目录
  const want = pathFor(meta.id, title)
  let target = meta.path || want
  if (meta.path && meta.path !== want) {
    if (!existsSync(meta.path)) target = want
    else if (dirname(meta.path) === docsDir() && !existsSync(want)) {
      try {
        renameSync(meta.path, want)
        target = want
      } catch {
        /* 文件被占用就继续用旧名字 */
      }
    }
  }
  writeFileSync(target, render(title, s.doc.content), 'utf-8')
  Object.assign(meta, { title, path: target, updatedAt: Date.now(), chars: s.doc.content.length, lastSession: s.id })
  saveIndex()
}

/**
 * 从 md 文件同步回会话的工作副本（别的会话改过、或用户在外面改过文件时）。
 * 返回是否有变化；有变化时已经存盘。
 */
export function refresh(s: Session | undefined): boolean {
  if (!s?.docId) return false
  const meta = load().find((m) => m.id === s.docId)
  if (!meta || !existsSync(meta.path)) return false
  let text: string
  try {
    text = readFileSync(meta.path, 'utf-8')
  } catch {
    return false
  }
  const { title, content } = parse(text, meta.title)
  if (s.doc && s.doc.content === content && s.doc.title === title) return false
  const prev = s.doc
  const history = [...(prev?.history ?? []), ...(prev ? [{ content: prev.content, at: prev.updatedAt, by: 'user' as const }] : [])].slice(-20)
  s.doc = { title, content, updatedAt: Date.now(), history }
  saveSession(s)
  return true
}

/** 老版本只存在会话里的文稿：第一次列文稿库时搬进来 */
function migrate(): void {
  for (const sum of listSessions()) {
    const s = getSession(sum.id)
    if (s?.doc && !s.docId && s.doc.content.trim()) {
      persist(s)
      saveSession(s)
    }
  }
}

export function list(): (DocMeta & { exists: boolean })[] {
  migrate()
  return load()
    .map((m) => ({ ...m, exists: existsSync(m.path) }))
    .filter((m) => m.exists)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 按 id 或标题找文稿（标题支持包含匹配） */
export function find(key: string): DocMeta | undefined {
  const k = key.trim().replace(/^《|》$/g, '')
  const all = list()
  return all.find((m) => m.id === k) ?? all.find((m) => m.title === k) ?? all.find((m) => m.title.includes(k) || k.includes(m.title))
}

/** 在会话里打开文稿库里的一篇（原来那篇仍留在文稿库里） */
export function open(s: Session, id: string): boolean {
  const meta = load().find((m) => m.id === id)
  if (!meta || !existsSync(meta.path)) return false
  if (s.doc && s.docId !== id) persist(s)
  const { title, content } = parse(readFileSync(meta.path, 'utf-8'), meta.title)
  s.docId = id
  s.doc = { title, content, updatedAt: Date.now(), history: [] }
  meta.lastSession = s.id
  saveIndex()
  saveSession(s)
  return true
}

/** 会话不再挂这篇文稿（文件和文稿库里的记录保留） */
export function detach(s: Session): void {
  if (s.doc) persist(s)
  s.doc = undefined
  s.docId = undefined
  saveSession(s)
}

/** 从文稿库删除：文件移到回收站 */
export async function remove(id: string): Promise<void> {
  const list0 = load()
  const i = list0.findIndex((m) => m.id === id)
  if (i < 0) return
  const [meta] = list0.splice(i, 1)
  saveIndex()
  if (existsSync(meta.path)) await shell.trashItem(meta.path).catch(() => undefined)
}

export function pathOf(s: Session | undefined): string | null {
  if (!s?.docId) return null
  return load().find((m) => m.id === s.docId)?.path ?? null
}
