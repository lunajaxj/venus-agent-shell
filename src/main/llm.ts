/**
 * OpenAI 兼容接口（vLLM）：模型列表 + 流式 chat/completions（SSE 解析，支持 tools 增量与 reasoning_content）。
 */
import { getSettings } from './settings'

export interface OpenAIToolCallDelta {
  index: number
  id?: string
  type?: string
  function?: { name?: string; arguments?: string }
}

export interface StreamDelta {
  content?: string
  reasoning?: string
  toolCalls?: OpenAIToolCallDelta[]
  finish?: string | null
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

function headers(): Record<string, string> {
  const s = getSettings()
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  if (s.apiKey) h.Authorization = `Bearer ${s.apiKey}`
  return h
}

/** 模型 id → max_model_len（vLLM 的 /v1/models 带这个字段） */
const modelLen = new Map<string, number>()

export function maxModelLen(model: string): number {
  return modelLen.get(model) ?? 131072
}

export async function listModels(apiBase?: string, apiKey?: string): Promise<string[]> {
  const s = getSettings()
  const base = (apiBase ?? s.apiBase).replace(/\/+$/, '')
  const h: Record<string, string> = {}
  const key = apiKey ?? s.apiKey
  if (key) h.Authorization = `Bearer ${key}`
  const r = await fetch(base + '/models', { headers: h, signal: AbortSignal.timeout(8000) })
  if (!r.ok) throw new Error(`GET /models ${r.status}`)
  const j = (await r.json()) as { data?: { id: string; max_model_len?: number }[] }
  for (const m of j.data ?? []) if (typeof m.max_model_len === 'number') modelLen.set(m.id, m.max_model_len)
  const ids = (j.data ?? []).map((m) => m.id)
  if (apiBase === undefined) {
    served = ids
    servedAt = Date.now()
  }
  return ids
}

/** 设置里的接口地址现在在跑哪些模型（listModels 不带参数时更新） */
let served: string[] = []
let servedAt = 0

/**
 * Spark 切换模式后模型名会变（DeepSeek 零拒答版 / BLACKFOLD / Qwen 单机），会话和设置里存的可能还是旧名字：
 * 旧名字不在 /v1/models 里时改用现在在跑的第一个模型，免得用户每次切模式都要去设置里重选。读不到列表就原样返回。
 */
export async function resolveModel(model: string): Promise<string> {
  if (Date.now() - servedAt > 15_000) await listModels().catch(() => undefined)
  if (served.length && !served.includes(model)) return served[0]
  return model
}

/** 这么久一个字节都没收到就当 Spark 卡住了，报错而不是一直转圈（长 prompt 预填 + 排队也很少超过它）。设置里可调，默认 180 秒 */
function idleMs(): number {
  const sec = Number(getSettings().llmIdleSeconds) || 180
  return Math.max(30, Math.min(3600, sec)) * 1000
}

/** 像是网络 / 服务端挂了的错误（不是请求本身不合法）：undici 的 terminated / fetch failed、连接被拒、空闲超时、5xx */
export const NET_ERR = /terminated|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|socket hang up|UND_ERR|没有收到任何字节|没有任何输出|模型接口 50\d\b|模型接口 (502|503|504)/i

/** 探测模型服务：GET /v1/models，8 秒超时。返回 null = 正常，否则是错误说明 */
export async function probe(): Promise<string | null> {
  try {
    await listModels()
    return null
  } catch (e: any) {
    return String(e?.message ?? e).slice(0, 200)
  }
}

/**
 * 发起流式请求。body 由调用方组装（messages / tools / chat_template_kwargs 等）。
 * onDelta 逐段回调；返回时流已结束。
 */
export async function streamChat(body: Record<string, unknown>, onDelta: (d: StreamDelta) => void, signal: AbortSignal): Promise<void> {
  const s = getSettings()
  const url = s.apiBase.replace(/\/+$/, '') + '/chat/completions'
  if (typeof body.model === 'string') body = { ...body, model: await resolveModel(body.model) }
  const ac = new AbortController()
  const onAbort = (): void => ac.abort()
  signal.addEventListener('abort', onAbort)
  let idle = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = idleMs()
  const kick = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      idle = true
      ac.abort()
    }, limit)
  }
  kick()
  try {
    await readStream(url, body, onDelta, ac.signal, kick)
  } catch (e) {
    if (idle && !signal.aborted) throw new Error(`模型接口 ${Math.round(limit / 1000)} 秒没有收到任何字节，已中断这次请求（Spark 可能卡住、断网或在排队跑别的任务；设置 → 模型与参数 可调这个超时）`)
    throw e
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

async function readStream(url: string, body: Record<string, unknown>, onDelta: (d: StreamDelta) => void, signal: AbortSignal, kick: () => void): Promise<void> {
  const r = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }), signal })
  if (!r.ok || !r.body) {
    const text = await r.text().catch(() => '')
    throw new Error(`模型接口 ${r.status}：${text.slice(0, 600)}`)
  }
  const reader = r.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    kick()
    buf += dec.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '')
      buf = buf.slice(idx + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') continue
      let j: any
      try {
        j = JSON.parse(data)
      } catch {
        continue
      }
      if (j.error) throw new Error(typeof j.error === 'string' ? j.error : JSON.stringify(j.error))
      const d: StreamDelta = {}
      if (j.usage) d.usage = j.usage
      const ch = j.choices?.[0]
      if (ch) {
        const delta = ch.delta ?? {}
        if (typeof delta.content === 'string' && delta.content) d.content = delta.content
        const rc = delta.reasoning_content ?? delta.reasoning
        if (typeof rc === 'string' && rc) d.reasoning = rc
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) d.toolCalls = delta.tool_calls
        if (ch.finish_reason) d.finish = ch.finish_reason
      }
      onDelta(d)
    }
  }
}
