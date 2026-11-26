/**
 * 结构化记忆（参照 Claude Code 的文件记忆）：
 *   userData/luna/memory/<名称>.md：每条记忆一个文件，frontmatter 有 name / description / type，
 *     feedback / project 类正文末尾带"原因：""怎么用："两行；
 *   MEMORY.md：自动生成的索引（每条一行），每次对话拼进系统提示词（总长有上限）；
 *   正文按当前用户消息的关键词相关性检索，最多注入 settings.memoryInject 条；
 *   pending.json：失败复盘生成的候选教训，用户在界面上确认后才入库；
 *   删除的记忆移到 _trash/，不直接删文件。
 * GLM 只有 18B 激活参数，长指令遵循不如大模型，所以注入的内容要短，规则放在系统提示词最后。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type { ConsolidateAction, MemoryDraft, MemoryItem, MemoryType, PendingMemory } from '@shared/types'
import { dataDir, getSettings, saveSettings } from './settings'
import { listModels, streamChat } from './llm'

/** 类型顺序也是索引里的排列顺序：纠正最重要，排最前 */
const TYPES: MemoryType[] = ['feedback', 'user', 'project', 'reference']
/** 索引注入系统提示词的总长上限（字） */
const INDEX_CHARS = 1200
/** 每条相关记忆注入的正文上限（字） */
const BODY_CHARS = 500
/** 相关度低于这个分数的不注入 */
const MIN_SCORE = 2.5

export function memDir(): string {
  const d = join(dataDir(), 'memory')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

function trashDir(): string {
  const d = join(memDir(), '_trash')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

/** 记忆或待确认列表变化后的回调（index.ts 用它通知界面刷新） */
let changedHandler: (() => void) | null = null
export function onChanged(fn: () => void): void {
  changedHandler = fn
}
function notify(): void {
  writeIndex()
  changedHandler?.()
}

// ---------- 文件读写 ----------
function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function fileNameOf(name: string): string {
  const base = oneLine(name).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/-{2,}/g, '-').replace(/^[.\-]+|[.\-]+$/g, '').slice(0, 60)
  return (base || 'memory') + '.md'
}

function serialize(m: MemoryDraft & { updatedAt: number; source?: string }): string {
  const lines = ['---', `name: ${oneLine(m.name)}`, `description: ${oneLine(m.description)}`, `type: ${m.type}`, `updated: ${new Date(m.updatedAt).toISOString()}`]
  if (m.source) lines.push(`source: ${m.source}`)
  lines.push('---', m.body.trim())
  if (m.why?.trim()) lines.push(`原因：${oneLine(m.why)}`)
  if (m.how?.trim()) lines.push(`怎么用：${oneLine(m.how)}`)
  return lines.join('\n') + '\n'
}

function parse(text: string, file: string, mtime: number): MemoryItem {
  const t = text.replace(/^﻿/, '').replace(/\r\n/g, '\n')
  const fm = t.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  const meta: Record<string, string> = {}
  let body = t
  if (fm) {
    for (const line of fm[1].split('\n')) {
      const i = line.indexOf(':')
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '')
    }
    body = fm[2]
  }
  // 正文里的"原因：/ 怎么用："两行（也认 Claude Code 风格的 **Why:** / **How to apply:**）
  let why = ''
  let how = ''
  const rest: string[] = []
  for (const line of body.split('\n')) {
    const w = line.match(/^\s*\**\s*(?:原因|why)\s*\**\s*[:：]\s*\**\s*(.*)$/i)
    const h = line.match(/^\s*\**\s*(?:怎么用|how to apply|how)\s*\**\s*[:：]\s*\**\s*(.*)$/i)
    if (w) why = w[1].trim()
    else if (h) how = h[1].trim()
    else rest.push(line)
  }
  const type = TYPES.includes(meta.type as MemoryType) ? (meta.type as MemoryType) : 'user'
  return {
    name: meta.name || file.replace(/\.md$/i, ''),
    description: meta.description || '',
    type,
    body: rest.join('\n').trim(),
    why: why || undefined,
    how: how || undefined,
    file,
    updatedAt: Date.parse(meta.updated || '') || mtime,
    source: meta.source || undefined
  }
}

const cache = new Map<string, { mtime: number; item: MemoryItem }>()

/** 全部记忆，按类型（纠正在前）和更新时间排序 */
export function list(): MemoryItem[] {
  const dir = memDir()
  const out: MemoryItem[] = []
  for (const f of readdirSync(dir)) {
    if (!/\.md$/i.test(f) || f.toUpperCase() === 'MEMORY.MD') continue
    const p = join(dir, f)
    try {
      const st = statSync(p)
      if (!st.isFile()) continue
      let c = cache.get(f)
      if (!c || c.mtime !== st.mtimeMs) {
        c = { mtime: st.mtimeMs, item: parse(readFileSync(p, 'utf-8'), f, st.mtimeMs) }
        cache.set(f, c)
      }
      out.push({ ...c.item })
    } catch (e) {
      console.warn('记忆文件读取失败，跳过：', f, e)
    }
  }
  return out.sort((a, b) => TYPES.indexOf(a.type) - TYPES.indexOf(b.type) || b.updatedAt - a.updatedAt)
}

/** 按名称找（不区分大小写，也认文件名） */
export function find(name: string): MemoryItem | undefined {
  const n = oneLine(name).toLowerCase()
  if (!n) return undefined
  const all = list()
  const fn = fileNameOf(name).toLowerCase()
  return all.find((m) => m.name.toLowerCase() === n) ?? all.find((m) => m.file.toLowerCase() === fn || m.file.toLowerCase() === n)
}

function normalize(d: Partial<MemoryDraft>): MemoryDraft {
  const type = TYPES.includes(d.type as MemoryType) ? (d.type as MemoryType) : 'user'
  const body = String(d.body ?? '').trim().slice(0, 3000)
  const name = (oneLine(String(d.name ?? '')) || oneLine(body).slice(0, 24)).slice(0, 60)
  const description = (oneLine(String(d.description ?? '')) || oneLine(body).slice(0, 60)).slice(0, 120)
  const why = d.why ? oneLine(String(d.why)).slice(0, 300) : ''
  const how = d.how ? oneLine(String(d.how)).slice(0, 300) : ''
  return { name, description, type, body, why: why || undefined, how: how || undefined }
}

/**
 * 写入一条记忆。oldName 给出时是修改（可改名）；没给时同名的会被覆盖（调用方先查重）。
 */
export function save(d: Partial<MemoryDraft>, source: string, oldName?: string): MemoryItem {
  const m = normalize(d)
  if (!m.body) throw new Error('记忆正文为空')
  const prev = find(oldName ?? m.name)
  let file = fileNameOf(m.name)
  // 文件名和别的记忆撞了（不同名称清洗后相同）：加序号
  if (list().some((x) => x.file.toLowerCase() === file.toLowerCase() && x.file !== prev?.file)) {
    let i = 2
    while (existsSync(join(memDir(), file.replace(/\.md$/, `-${i}.md`)))) i++
    file = file.replace(/\.md$/, `-${i}.md`)
  }
  const item: MemoryItem = { ...m, file, updatedAt: Date.now(), source: source || prev?.source }
  writeFileSync(join(memDir(), file), serialize(item), 'utf-8')
  // 改名：去掉旧文件（Windows 不区分大小写，只差大小写时同一个文件不能删）
  if (prev && prev.file.toLowerCase() !== file.toLowerCase()) {
    try {
      rmSync(join(memDir(), prev.file))
    } catch {
      /* 已经不在了 */
    }
    cache.delete(prev.file)
  }
  cache.delete(file)
  notify()
  return item
}

/** 删除：移到 _trash/，可以手动找回 */
export function remove(name: string): MemoryItem | null {
  const m = find(name)
  if (!m) return null
  renameSync(join(memDir(), m.file), join(trashDir(), `${new Date().toISOString().replace(/[:.]/g, '-')}-${m.file}`))
  cache.delete(m.file)
  notify()
  return m
}

/** MEMORY.md：给人看的索引（Claude Code 同款格式），每次改动后重写 */
function writeIndex(): void {
  const items = list()
  const lines = ['# Venus 记忆索引', '', '自动生成，每条记忆是同目录下的一个 md 文件。改记忆用 设置 → 记忆，或直接改对应的 md 文件。', '']
  // 文件名里没有空格（fileNameOf 换成了短横线），中文原样写，方便人看
  for (const m of items) lines.push(`- [${m.name}](${m.file}) — ${m.type}：${m.description}`)
  try {
    writeFileSync(join(memDir(), 'MEMORY.md'), lines.join('\n') + '\n', 'utf-8')
  } catch (e) {
    console.warn('写记忆索引失败', e)
  }
}

// ---------- 相关性检索 ----------
/** 常见虚词 / 每条纠正里都有的词：不参与匹配 */
const STOP = new Set(['一个', '这个', '那个', '什么', '怎么', '我们', '你们', '他们', '可以', '就是', '还是', '没有', '不是', '这样', '那样', '一下', '现在', '时候', '因为', '所以', '但是', '如果', '的话', '然后', '帮我', '给我', '请你', '一些', '知道', '需要', '觉得', '这里', '那里', '以后', '下次', '用户', '不要', '不能', '记住', '要求', 'the', 'and', 'for', 'with', 'you', 'are', 'this', 'that'])
const WEAK = /[的了吗呢吧啊着过么]/

/** 分词：英文 / 数字按词，中文按相邻两字（不依赖分词库） */
export function terms(text: string): Set<string> {
  const out = new Set<string>()
  const low = text.toLowerCase()
  for (const w of low.match(/[a-z0-9][a-z0-9.+#]*/g) ?? []) {
    const t = w.replace(/\.+$/, '')
    if (t.length >= 2 && !STOP.has(t)) out.add(t)
  }
  for (const run of low.match(/[㐀-鿿]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) {
      const b = run.slice(i, i + 2)
      if (!STOP.has(b) && !WEAK.test(b)) out.add(b)
    }
  }
  return out
}

/** 两段文字的重合度：交集 / 较短一方的词数（查重用） */
export function overlap(a: string, b: string): number {
  const x = terms(a)
  const y = terms(b)
  if (!x.size || !y.size) return 0
  let n = 0
  for (const t of x) if (y.has(t)) n++
  return n / Math.min(x.size, y.size)
}

/** 按查询给记忆打分：名称 / 摘要命中算 2 倍，英文词再乘 1.5，按 idf 降低到处都有的词的权重 */
export function rank(query: string, items: MemoryItem[] = list()): { m: MemoryItem; score: number }[] {
  const q = terms(query)
  if (!q.size || !items.length) return []
  const docs = items.map((m) => ({ m, head: terms(m.name + ' ' + m.description), body: terms(`${m.body} ${m.why ?? ''} ${m.how ?? ''}`) }))
  const N = docs.length
  const df = new Map<string, number>()
  for (const t of q) df.set(t, docs.filter((d) => d.head.has(t) || d.body.has(t)).length)
  return docs
    .map((d) => {
      let s = 0
      for (const t of q) {
        const n = df.get(t) ?? 0
        if (!n) continue
        const w = (1 + Math.log(N / n)) * (/^[a-z0-9]/.test(t) ? 1.5 : 1)
        if (d.head.has(t)) s += 2 * w
        else if (d.body.has(t)) s += w
      }
      if (d.m.type === 'feedback') s *= 1.2
      return { m: d.m, score: Math.round(s * 100) / 100 }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
}

/** 注入用：分数够高、且不比第一名差太多的前 k 条 */
export function relevant(query: string, items: MemoryItem[], k: number): MemoryItem[] {
  const r = rank(query, items)
  if (!r.length) return []
  const top = r[0].score
  return r.filter((x) => x.score >= MIN_SCORE && x.score >= top * 0.35).slice(0, k).map((x) => x.m)
}

// ---------- 纠正识别 ----------
export interface Correction {
  /** negation = 否定了上一次的结果；rule = 提出以后的要求；remember = 明确让记住 */
  kind: 'negation' | 'rule' | 'remember'
  phrase: string
  /** 话里有"以后 / 记住"这类长期要求：一定要记 */
  longTerm: boolean
}

const NEGATION = /(?<!对)不对(?![称等劲])|错了|搞错|弄错|写错|说错|理解错|不是这个意思|不是我要的|不是我想要|没让你|谁让你|别这样|不要这样|不是这样|又忘了|又错|说过多少次|我说过|跟你说过|怎么又|还是不行|还是错|答非所问|瞎编/
const REMEMBER = /记住|记下来|记一下|帮我记/
const RULE = /以后(?:都|要|不要|别|请|记得|一律|统一|必须|给我|写|回答|用)|下次(?:要|不要|别|记得|注意)|今后|从现在起|从今往后|永远不要|再也不要|别再|不要再|不许|一律/

export function detectCorrection(text: string): Correction | null {
  const t = (text || '').slice(0, 2000)
  const neg = t.match(NEGATION)
  const rem = t.match(REMEMBER)
  const rule = t.match(RULE)
  const hit = neg ?? rem ?? rule
  if (!hit) return null
  return { kind: neg ? 'negation' : rem ? 'remember' : 'rule', phrase: hit[0], longTerm: !!(rem || rule) }
}

/**
 * 纠正提醒：贴在本轮用户消息后面（只给模型看，不写进会话）。
 * 放在系统提示词里 GLM 常常不照做，贴在用户消息上离生成位置最近，遵循得好得多。
 */
export function correctionNote(c: Correction): string {
  return c.longTerm
    ? '（系统提示，用户看不到：用户这条消息提出了以后也要遵守的要求。请先调用 memory_search 查有没有相近的记忆，再调用 memory_save 记成 type=feedback（name 用英文短横线词组，写清 description、content、why、how；已有相近的就用 memory_update 改那条），记好之后再回答用户。）'
    : '（系统提示，用户看不到：用户在否定你上一次的结果。先想清楚错在哪里再改正。如果用户的意思以后也适用（比如格式、做法、偏好），回答前先 memory_search 查重，再 memory_save 记成 type=feedback；只是这一次的小改动就不用记。）'
}

// ---------- 系统提示词里的记忆段 ----------
const RULES =
  '【记忆规则】用户说"记住…""以后要 / 不要…"或纠正你时，把它记下来：先 memory_search 查有没有相近的记忆，有就用 memory_update 改那条，没有才 memory_save（type=feedback，写清 why 和 how）。只记以后还用得上的偏好、规则和事实，不记一次性的任务内容。相关记忆和用户这次的要求冲突时，以这次为准，并更新那条记忆。'

function fmt(m: MemoryItem): string {
  const body = m.body.length > BODY_CHARS ? m.body.slice(0, BODY_CHARS) + '…' : m.body
  return [`◆ ${m.name}（${m.type}）：${body}`, m.why ? `  原因：${m.why}` : '', m.how ? `  怎么用：${m.how}` : ''].filter(Boolean).join('\n')
}

/** 最近一次注入了什么（调试 / 自动测试用） */
const lastInjection = new Map<string, { query: string; total: number; relevant: string[]; correction: string | null; at: number }>()
export function lastInjected(sessionId: string): unknown {
  return lastInjection.get(sessionId) ?? null
}

/** 索引一行一条，超过总长上限就截断 */
export function indexText(items: MemoryItem[] = list()): string {
  if (!items.length) return ''
  let idx = ''
  let shown = 0
  for (const m of items) {
    const line = `- [${m.type}] ${m.name}：${m.description}\n`
    if (idx.length + line.length > INDEX_CHARS) break
    idx += line
    shown++
  }
  return `【记忆索引】共 ${items.length} 条${shown < items.length ? `，这里列出 ${shown} 条` : ''}，要看全文用 memory_search。\n` + idx.trimEnd()
}

/**
 * 放在系统提示词最后的记忆段：索引 + 相关记忆正文 + 记忆规则（纠正提醒另外贴在用户消息上，见 correctionNote）。
 * 一轮对话算一次（工具循环里的每次请求用同一段），检索只看用户这条消息。
 */
/**
 * tail = 记忆目录 + 守则，放系统提示词末尾（只在存了新记忆后才变）；
 * hits = 这次检索到的相关记忆，每轮不一样，贴在本轮用户消息后面，免得每轮都让系统提示词变样、前缀缓存失效
 */
export function promptBlock(sessionId: string, query: string, correction: Correction | null): { tail: string; hits: string } {
  const items = list()
  const k = Math.max(1, Math.min(5, Math.round(getSettings().memoryInject || 4)))
  const parts: string[] = []
  const idx = indexText(items)
  if (idx) parts.push(idx)
  const hits = relevant(query, items, k)
  parts.push(RULES)
  lastInjection.set(sessionId, { query: query.slice(0, 200), total: items.length, relevant: hits.map((h) => h.name), correction: correction?.phrase ?? null, at: Date.now() })
  return { tail: parts.join('\n\n'), hits: hits.length ? '【和当前问题相关的记忆】feedback 是用户以前纠正过你的，这次必须照做：\n' + hits.map(fmt).join('\n') : '' }
}

// ---------- 工具用：查重标记 ----------
/** 本轮已经调用过 memory_search 的会话（memory_save 写入前要求先搜索） */
const searched = new Set<string>()
export function resetTurn(sessionId: string): void {
  searched.delete(sessionId)
}
export function markSearched(sessionId: string): void {
  searched.add(sessionId)
}
export function hasSearched(sessionId: string): boolean {
  return searched.has(sessionId)
}

/** 和一条草稿相近的已有记忆（memory_save 查重用） */
export function similar(d: Partial<MemoryDraft>, limit = 3): MemoryItem[] {
  const text = `${d.name ?? ''} ${d.description ?? ''} ${d.body ?? ''}`
  return rank(text)
    .filter((x) => x.score >= MIN_SCORE || overlap(text, `${x.m.description} ${x.m.body}`) >= 0.5)
    .slice(0, limit)
    .map((x) => x.m)
}

export function describe(m: MemoryItem, full = true): string {
  const head = `- ${m.name}（${m.type}，${new Date(m.updatedAt).toLocaleDateString('zh-CN')}）：${m.description}`
  if (!full) return head
  return [head, `  正文：${m.body.length > 800 ? m.body.slice(0, 800) + '…' : m.body}`, m.why ? `  原因：${m.why}` : '', m.how ? `  怎么用：${m.how}` : ''].filter(Boolean).join('\n')
}

// ---------- 待确认记忆 ----------
function pendingFile(): string {
  return join(memDir(), 'pending.json')
}

export function pending(): PendingMemory[] {
  try {
    const v = JSON.parse(readFileSync(pendingFile(), 'utf-8'))
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

function savePending(items: PendingMemory[]): void {
  writeFileSync(pendingFile(), JSON.stringify(items.slice(-20), null, 1), 'utf-8')
  changedHandler?.()
}

export function confirmPending(id: string, edited?: Partial<MemoryDraft>): MemoryItem | null {
  const items = pending()
  const p = items.find((x) => x.id === id)
  if (!p) return null
  const item = save({ ...p, ...(edited ?? {}) }, 'reflect')
  savePending(items.filter((x) => x.id !== id))
  return item
}

export function dismissPending(id: string): void {
  savePending(pending().filter((x) => x.id !== id))
}

// ---------- 调用模型（关闭思考，短输出） ----------
async function pickModel(model?: string): Promise<string> {
  if (model) return model
  const st = getSettings()
  if (st.model) return st.model
  return (await listModels())[0] ?? ''
}

async function ask(model: string, system: string, user: string, maxTokens: number, timeoutMs: number): Promise<string> {
  let content = ''
  let reasoning = ''
  await streamChat(
    {
      model: await pickModel(model),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
        // 与"关闭思考"同样做法：预填闭合思考段，模型直接出答案
        { role: 'assistant', content: '<think></think>' }
      ],
      temperature: 0.2,
      max_tokens: maxTokens,
      add_generation_prompt: false,
      continue_final_message: true,
      chat_template_kwargs: { enable_thinking: false, clear_thinking: true, reasoning_effort: 'low' }
    },
    (d) => {
      if (d.content) content += d.content
      if (d.reasoning) reasoning += d.reasoning
    },
    AbortSignal.timeout(timeoutMs)
  )
  return content.trim() || reasoning.trim()
}

function parseJson(text: string): any {
  const t = text.replace(/```(?:json)?/gi, '')
  const i = t.indexOf('{')
  const j = t.lastIndexOf('}')
  if (i < 0 || j <= i) return null
  try {
    return JSON.parse(t.slice(i, j + 1))
  } catch {
    return null
  }
}

// ---------- 失败复盘 ----------
const REFLECT_SYSTEM = `你是 Venus 助手的复盘员。下面是一轮对话的记录，这轮出了问题（工具报错，或者用户否定了助手的结果）。找出值得长期记住的教训：以后遇到同类情况，助手该怎么做才不会再犯。
要求：
1. 最多 2 条，宁缺毋滥。偶然的网络超时、服务没启动、用户临时改主意这类不用记，直接返回空列表。
2. 教训要具体、能照着做，写成"什么情况下怎么做"，不要写"要更仔细""要认真检查"这种空话。
3. 用户明确说出的要求优先记，意思要忠于用户原话。
4. 已有记忆里已经有的不要重复。
5. 用中文写；name 用简短的英文小写短横线词组，例如 python-utf8-header。
只输出 JSON，不要任何别的文字：
{"lessons":[{"type":"feedback","name":"...","description":"一句话摘要","content":"规则本身","why":"为什么要这样","how":"以后在什么情况下怎么用"}]}`

const reflecting = new Set<string>()

/** 后台复盘一轮对话，生成的候选教训放进待确认列表（不直接入库） */
export async function reflect(o: { sessionId: string; model: string; why: string; transcript: string }): Promise<PendingMemory[]> {
  if (reflecting.has(o.sessionId)) return []
  reflecting.add(o.sessionId)
  try {
    const items = list()
    const idx = items.map((m) => `- [${m.type}] ${m.name}：${m.description}`).join('\n').slice(0, 3000) || '（还没有记忆）'
    const out = await ask(o.model, REFLECT_SYSTEM, `【这轮的问题】${o.why}\n\n【已有记忆】\n${idx}\n\n【这轮对话记录】\n${o.transcript.slice(0, 12000)}`, 900, 120_000)
    const j = parseJson(out)
    const lessons: any[] = Array.isArray(j?.lessons) ? j.lessons.slice(0, 2) : []
    const cur = pending()
    const added: PendingMemory[] = []
    for (const l of lessons) {
      const d = normalize({ type: TYPES.includes(l?.type) ? l.type : 'feedback', name: l?.name, description: l?.description, body: l?.content ?? l?.body, why: l?.why, how: l?.how })
      if (d.body.length < 6) continue
      const text = `${d.description} ${d.body}`
      // 和已有记忆、已在待确认里的重复就丢掉
      if (items.some((m) => m.name.toLowerCase() === d.name.toLowerCase() || overlap(text, `${m.description} ${m.body}`) >= 0.6)) continue
      if ([...cur, ...added].some((p) => overlap(text, `${p.description} ${p.body}`) >= 0.6)) continue
      added.push({ ...d, id: randomUUID(), reason: o.why, sessionId: o.sessionId, createdAt: Date.now() })
    }
    if (added.length) savePending([...cur, ...added])
    console.log(`[记忆复盘] ${o.why}：模型给出 ${lessons.length} 条，去重后 ${added.length} 条进待确认`)
    return added
  } finally {
    reflecting.delete(o.sessionId)
  }
}

// ---------- 整理记忆 ----------
const CONSOLIDATE_SYSTEM = `你在整理一个 AI 助手的长期记忆库。逐条看下面的记忆，提出整理方案：
1. 重复或高度重叠的几条合并成一条（merge），合并后的内容要覆盖原来几条的要点；
2. 过时的、和更新的记忆矛盾的（保留较新的）、没有长期价值的删除（delete）；
3. 摘要写得不清楚、类型标错的可以修改（update）。
拿不准的不要动。每条记忆最多出现在一个操作里。没有需要整理的就返回空 actions。
只输出 JSON，不要任何别的文字：
{"summary":"一句话说明整理了什么","actions":[
 {"op":"merge","names":["原名称1","原名称2"],"into":{"type":"feedback","name":"...","description":"...","content":"...","why":"...","how":"..."},"reason":"..."},
 {"op":"delete","name":"原名称","reason":"..."},
 {"op":"update","name":"原名称","patch":{"description":"...","type":"..."},"reason":"..."}
]}`

export async function planConsolidation(model?: string): Promise<{ summary: string; actions: ConsolidateAction[] }> {
  const items = list()
  if (items.length < 2) return { summary: '记忆少于 2 条，不需要整理。', actions: [] }
  const dump = items
    .map((m) => `### ${m.name}\n类型：${m.type}　更新：${new Date(m.updatedAt).toLocaleDateString('zh-CN')}\n摘要：${m.description}\n正文：${m.body.slice(0, 600)}${m.why ? `\n原因：${m.why}` : ''}${m.how ? `\n怎么用：${m.how}` : ''}`)
    .join('\n\n')
  const out = await ask(model ?? '', CONSOLIDATE_SYSTEM, dump.slice(0, 40_000), 3000, 240_000)
  const j = parseJson(out)
  if (!j) throw new Error('模型没有返回可解析的整理方案：' + out.slice(0, 200))
  const used = new Set<string>()
  const actions: ConsolidateAction[] = []
  const known = (n: unknown): MemoryItem | undefined => (typeof n === 'string' ? find(n) : undefined)
  for (const a of Array.isArray(j.actions) ? j.actions : []) {
    const reason = oneLine(String(a?.reason ?? ''))
    if (a?.op === 'merge' && Array.isArray(a.names)) {
      const ms = a.names.map(known).filter(Boolean) as MemoryItem[]
      const names = [...new Set(ms.map((m) => m.name))]
      if (names.length < 2 || names.some((n) => used.has(n))) continue
      const into = normalize({ ...a.into, body: a.into?.content ?? a.into?.body })
      if (!into.body) continue
      names.forEach((n) => used.add(n))
      actions.push({ op: 'merge', names, into, reason })
    } else if (a?.op === 'delete') {
      const m = known(a.name)
      if (!m || used.has(m.name)) continue
      used.add(m.name)
      actions.push({ op: 'delete', name: m.name, reason })
    } else if (a?.op === 'update' && a.patch && typeof a.patch === 'object') {
      const m = known(a.name)
      if (!m || used.has(m.name)) continue
      const patch: Partial<MemoryDraft> = {}
      for (const k of ['name', 'description', 'type', 'why', 'how'] as const) if (typeof a.patch[k] === 'string' && a.patch[k].trim()) (patch as any)[k] = a.patch[k]
      const body = a.patch.content ?? a.patch.body
      if (typeof body === 'string' && body.trim()) patch.body = body
      if (patch.type && !TYPES.includes(patch.type)) delete patch.type
      if (!Object.keys(patch).length) continue
      used.add(m.name)
      actions.push({ op: 'update', name: m.name, patch, reason })
    }
  }
  return { summary: oneLine(String(j.summary ?? '')) || (actions.length ? '' : '没有需要整理的条目。'), actions }
}

export function applyConsolidation(actions: ConsolidateAction[]): string {
  let merged = 0
  let deleted = 0
  let updated = 0
  for (const a of actions) {
    if (a.op === 'merge') {
      save(a.into, 'consolidate')
      for (const n of a.names) if (n.toLowerCase() !== a.into.name.toLowerCase() && remove(n)) deleted++
      merged++
    } else if (a.op === 'delete') {
      if (remove(a.name)) deleted++
    } else if (a.op === 'update') {
      const m = find(a.name)
      if (!m) continue
      save({ ...m, ...a.patch }, m.source ?? 'user', m.name)
      updated++
    }
  }
  return `合并 ${merged} 组，删除 ${deleted} 条（在 _trash 里可以找回），修改 ${updated} 条。`
}

// ---------- 旧版记忆迁移 ----------
/** 0.2.6 及以前：设置里一个 memory 字符串（每行"- xxx"）。启动时拆成一条条记忆文件，原文备份到 _legacy.txt */
export function migrateLegacy(): number {
  const text = getSettings().memory?.trim()
  if (!text) return 0
  appendFileSync(join(memDir(), '_legacy.txt'), `# ${new Date().toISOString()}\n${text}\n\n`, 'utf-8')
  const existing = list()
  let n = 0
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^\s*[-*•]\s*/, '').trim()
    if (!line || existing.some((m) => m.body === line)) continue
    const rule = /以后|不要|别再|必须|一律|总是|永远|always|never/i.test(line)
    save(
      rule ? { type: 'feedback', name: line.slice(0, 20), description: line.slice(0, 60), body: line, why: '旧版记忆迁移，原因未记录', how: '相关场景都照做' } : { type: 'user', name: line.slice(0, 20), description: line.slice(0, 60), body: line },
      'migrate'
    )
    n++
  }
  saveSettings({ memory: '' })
  console.log(`[记忆] 旧版记忆迁移了 ${n} 条到 ${memDir()}`)
  return n
}
