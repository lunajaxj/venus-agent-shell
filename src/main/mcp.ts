/**
 * MCP 客户端管理：连接设置里的每个 Streamable HTTP 服务，汇总工具列表，执行调用。
 * - 进度通知 → 工具卡片状态行
 * - elicitation（如沙箱运行前的确认）→ 渲染层弹确认框
 * - 名字以 luna_ 开头的工具是桌面端专用，不交给模型
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { McpServerConfig, McpStatus, ToolInfo } from '@shared/types'
import { getSettings } from './settings'

export interface ToolCallOutcome {
  text: string
  images: { data: string; mime: string }[]
  structured?: Record<string, unknown>
  meta?: Record<string, unknown>
  isError: boolean
}

interface Conn {
  cfg: McpServerConfig
  client: Client
  tools: ToolInfo[]
  error?: string
}

const conns = new Map<string, Conn>()
let confirmHandler: ((message: string, title?: string) => Promise<boolean | null>) | null = null

export function setConfirmHandler(h: typeof confirmHandler): void {
  confirmHandler = h
}

async function connectOne(cfg: McpServerConfig): Promise<Conn> {
  const client = new Client({ name: 'venus-shell', version: '0.1.0' }, { capabilities: { elicitation: {} } })
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    const msg = req.params.message
    const ok = confirmHandler ? await confirmHandler(msg) : null
    if (ok === null) return { action: 'cancel' as const }
    // 服务端用 bool 作为响应类型：单字段 value
    return ok ? { action: 'accept' as const, content: { value: true } } : { action: 'decline' as const }
  })
  const transport = new StreamableHTTPClientTransport(new URL(cfg.url))
  await client.connect(transport)
  const list = await client.listTools()
  const tools: ToolInfo[] = list.tools.map((t) => ({ name: t.name, description: t.description ?? '', server: cfg.name, inputSchema: t.inputSchema }))
  return { cfg, client, tools }
}

export async function reconnectAll(): Promise<McpStatus[]> {
  for (const c of conns.values()) {
    try {
      await c.client.close()
    } catch {
      /* 忽略 */
    }
  }
  conns.clear()
  const res: McpStatus[] = []
  for (const cfg of getSettings().mcpServers) {
    if (!cfg.enabled) {
      res.push({ name: cfg.name, url: cfg.url, connected: false, tools: 0, error: '已禁用' })
      continue
    }
    try {
      const c = await connectOne(cfg)
      conns.set(cfg.name, c)
      res.push({ name: cfg.name, url: cfg.url, connected: true, tools: c.tools.length })
    } catch (e: any) {
      res.push({ name: cfg.name, url: cfg.url, connected: false, tools: 0, error: String(e?.message ?? e) })
    }
  }
  return res
}

export function status(): McpStatus[] {
  return getSettings().mcpServers.map((cfg) => {
    const c = conns.get(cfg.name)
    return { name: cfg.name, url: cfg.url, connected: !!c, tools: c?.tools.length ?? 0, error: c ? undefined : cfg.enabled ? '未连接' : '已禁用' }
  })
}

/** 交给模型的工具（排除 luna_ 内部工具） */
export function modelTools(): ToolInfo[] {
  const out: ToolInfo[] = []
  const seen = new Set<string>()
  const hidden = new Set(getSettings().hiddenTools ?? [])
  for (const c of conns.values()) {
    for (const t of c.tools) {
      if (t.name.startsWith('luna_') || seen.has(t.name) || hidden.has(t.name)) continue
      seen.add(t.name)
      out.push(t)
    }
  }
  return out
}

export function openAIToolDefs(): Record<string, unknown>[] {
  return modelTools().map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description.slice(0, 1024), parameters: t.inputSchema ?? { type: 'object', properties: {} } }
  }))
}

export function serverOf(toolName: string): string | undefined {
  for (const c of conns.values()) if (c.tools.some((t) => t.name === toolName)) return c.cfg.name
  return undefined
}

export async function callTool(
  name: string,
  args: Record<string, unknown>,
  meta: Record<string, unknown>,
  onProgress?: (message: string) => void,
  server?: string
): Promise<ToolCallOutcome> {
  const sname = server ?? serverOf(name)
  const c = sname ? conns.get(sname) : undefined
  if (!c) return { text: `[工具 ${name} 不可用] 没有连接到提供它的 MCP 服务。`, images: [], isError: true }
  const r = await c.client.callTool({ name, arguments: args, _meta: meta }, CallToolResultSchema, {
    timeout: 40 * 60 * 1000,
    resetTimeoutOnProgress: true,
    maxTotalTimeout: 2 * 60 * 60 * 1000,
    onprogress: (p) => {
      if (p.message && onProgress) onProgress(p.message)
    }
  })
  const texts: string[] = []
  const images: { data: string; mime: string }[] = []
  for (const block of (r.content ?? []) as any[]) {
    if (block.type === 'text') texts.push(block.text)
    else if (block.type === 'image') images.push({ data: block.data, mime: block.mimeType })
    else if (block.type === 'resource' && block.resource?.text) texts.push(String(block.resource.text))
  }
  return {
    text: texts.join('\n'),
    images,
    structured: (r as any).structuredContent,
    meta: (r as any)._meta,
    isError: !!(r as any).isError
  }
}

/** 桌面端专用：同步对话里的图片到 luna 服务 */
export async function setContext(chatId: string, messages: unknown[]): Promise<string[]> {
  const c = [...conns.values()].find((x) => x.tools.some((t) => t.name === 'luna_set_context'))
  if (!c) return []
  try {
    const r = await c.client.callTool({ name: 'luna_set_context', arguments: { chat_id: chatId, messages } }, CallToolResultSchema, { timeout: 60_000 })
    const sc = (r as any).structuredContent
    if (sc && Array.isArray(sc.missing)) return sc.missing as string[]
    const t = (r.content as any[]).find((b) => b.type === 'text')?.text
    if (t) {
      try {
        return JSON.parse(t).missing ?? []
      } catch {
        /* 忽略 */
      }
    }
  } catch (e) {
    console.warn('luna_set_context 失败', e)
  }
  return []
}
