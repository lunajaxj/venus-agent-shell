/**
 * 发请求前给旧消息瘦身的纯函数（不依赖 Electron，tests/unit/slim.test.ts 直接测）。
 * 要点：tool_calls.arguments 发给 vLLM 后会被聊天模板 json.loads，一个坏掉的 JSON 让整个请求 400、会话再也走不下去，
 * 所以这里所有对参数的处理都是"先解析、改字段、再序列化"，绝不做字符串级截断。
 */

/**
 * 保证 arguments 是合法 JSON：能解析就原样返回；解析不了（模型输出被 max_tokens 截断等）试着截到最后一个 }；
 * 还不行就换成占位对象，带上原长度和开头。
 */
export function safeJsonArgs(raw: string): string {
  const a = raw || '{}'
  try {
    JSON.parse(a)
    return a
  } catch {
    /* 往下修 */
  }
  const i = a.lastIndexOf('}')
  if (i > 0) {
    const cut = a.slice(0, i + 1)
    try {
      JSON.parse(cut)
      return cut
    } catch {
      /* 继续 */
    }
  }
  return JSON.stringify({ _omitted: `参数不是合法 JSON（可能输出被截断），原 ${a.length} 字，开头：${a.slice(0, 80).replace(/\s+/g, ' ')}` })
}

/** 超过 N 步的 run_code / write_local_file / doc_write 这类大文本参数：只把超长的字符串字段换成说明，其余字段保留，结果仍是合法 JSON */
export function slimOldArgs(raw: string, maxStr = 300): string {
  const a = raw || '{}'
  let v: unknown
  try {
    v = JSON.parse(a)
  } catch {
    return JSON.stringify({ _omitted: `参数已省略，原 ${a.length} 字` })
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return a.length > 400 ? JSON.stringify({ _omitted: `参数已省略，原 ${a.length} 字` }) : a
  const o = v as Record<string, unknown>
  let changed = false
  for (const k of Object.keys(o)) {
    const s = o[k]
    if (typeof s === 'string' && s.length > maxStr) {
      o[k] = `「已省略，原 ${s.length} 字，开头：${s.slice(0, 80).replace(/\s+/g, ' ')}」`
      changed = true
    }
  }
  return changed ? JSON.stringify(o) : a
}

/** "读资料"类工具：被瘦身时多留一点（600 字），否则模型回头查资料发现只剩一行摘要就会整份重读 */
export const REFERENCE_TOOLS = /^(read_local_file|doc_read|knowledge_search|memory_search|search_local_files|list_local_dir|fetch_pages|web_search|image_search|har_read|api_read)$/

/** 超过 N 步的工具结果换成一行摘要：原文留在会话记录里，只是不再每一步都送进模型。tool 的 content 是纯文本，截了不影响请求合法性 */
export function slimOldResult(t: string, tool: string): string {
  if (t.length <= 200) return t
  if (REFERENCE_TOOLS.test(tool)) {
    if (t.length <= 700) return t
    return `[工具 ${tool} 的结果节选，原 ${t.length} 字]\n${t.slice(0, 600)}\n…（完整内容已省略，需要时可重新读取，但不要反复读）`
  }
  const gist = t.replace(/\s+/g, ' ').trim().slice(0, 120)
  return `[工具 ${tool} 的结果已省略，原 ${t.length} 字；要点：${gist}]`
}

/** 参数规范化（键排序、去掉 undefined）：判断"同一工具完全相同的参数"用 */
export function canonicalArgs(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(norm)
    if (x && typeof x === 'object') {
      const o = x as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(o).sort()) if (o[k] !== undefined) out[k] = norm(o[k])
      return out
    }
    return x
  }
  try {
    return JSON.stringify(norm(v))
  } catch {
    return String(v)
  }
}
