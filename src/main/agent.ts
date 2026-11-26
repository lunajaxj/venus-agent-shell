/**
 * Agent 循环（主进程）：
 *   组装消息 → 流式请求 vLLM → 有 tool_calls 就经 MCP 执行、把结果作为 tool 消息回灌 → 再请求，
 *   直到模型不再调用工具或达到轮数上限。每一步都把最新消息推给渲染层。
 *
 * 关闭思考：与 Open WebUI 里"关闭思考（实验）"过滤器同样做法——在消息末尾追加
 *   {role: assistant, content: "<think></think>"}，并设 add_generation_prompt=false、
 *   continue_final_message=true、chat_template_kwargs.enable_thinking=false。
 */
import { randomUUID } from 'crypto'
import { Notification, type BrowserWindow } from 'electron'
import type { AgentEvent, ChatMessage, MediaRef, Session, ToolCallRecord } from '@shared/types'
import { NET_ERR, listModels, maxModelLen, probe, resolveModel, streamChat, type OpenAIToolCallDelta } from './llm'
import * as mcp from './mcp'
import { hasLocalTool, localToolDefs, pageFingerprintFor, runLocalTool, setBlockedClickTargets, setDocChangedHandler, setSessionContext, setStatusSink, type BrowserMeta } from './localTools'
import * as confirm from './confirm'
import { canonicalArgs, safeJsonArgs, slimOldArgs, slimOldResult } from './slim'
import * as vault from './vault'
import { downloadDir, uniquePath } from './browser'
import { writeFileSync as writeBinFile } from 'fs'
import { readMediaForSync, saveDataUrl, saveMedia, toDataUrl } from './media'
import { getSettings } from './settings'
import { getSession, saveSession } from './store'
import { DEFAULT_WRITING_STYLE, detectWordTarget } from './writing'
import * as docs from './docs'
import * as memory from './memory'
import * as agentLog from './agentLog'
import * as video from './video'
import { rescuePages } from './pageRescue'
import { fitSearchResult } from './pageRescueCore'

const running = new Map<string, AbortController>()
let win: BrowserWindow | null = null
/** 已向 luna 服务确认过存在的图片 sha1 */
const synced = new Set<string>()

export function attachWindow(w: BrowserWindow): void {
  win = w
  setDocChangedHandler((sessionId) => {
    const s = getSession(sessionId)
    if (s) emit({ type: 'session', sessionId, session: s })
  })
}

function emit(ev: AgentEvent): void {
  if (win && !win.isDestroyed()) win.webContents.send('agent:event', ev)
}

export function isRunning(sessionId: string): boolean {
  return running.has(sessionId)
}

export function stop(sessionId: string): void {
  running.get(sessionId)?.abort()
}

const ATTACH_CHARS = 60_000

/** 输入框「联网 / 深度」开关打开时贴给模型的要求（放在本轮用户消息的 turnNote 里） */
const SEARCH_NOTES: Record<'on' | 'deep', string> = {
  on: '【本轮要求联网】先用 web_search 查证再回答：一次给 2～4 组不同说法的关键词（国外的事要有英文关键词）；结果不够、过时或互相矛盾就换关键词再搜；关键数字、日期用 fetch_pages 读原文核对。回答里注明来源链接。',
  deep: '【本轮要求深度联网研究】至少搜 3 轮再回答：第 1 轮 web_search 一次给 4～6 组不同角度的关键词（中英文都要有）铺开；第 2 轮针对第 1 轮的空白、矛盾和最新进展再搜（按需用 category=news / science / it 和 time_range）；第 3 轮用 fetch_pages 读 3～6 个最关键的原始来源（官网、论文、原始报道、官方文档）核对。最后用 doc_write 把完整报告写进右侧文稿（标题、先结论、再分点依据、每条附来源链接、标明哪些只有单一来源或互相矛盾、末尾列出全部来源），对话里只用 5～10 行说结论，并说一句「完整报告在右侧文稿里」。'
}

/** 附件文字拼进用户消息（每个附件最多 ATTACH_CHARS 字） */
function withAttachments(m: ChatMessage): string {
  if (!m.attachments?.length) return m.content
  const parts = [m.content]
  for (const a of m.attachments) {
    const t = a.text.length > ATTACH_CHARS ? a.text.slice(0, ATTACH_CHARS) + `\n…（附件共 ${a.chars} 字，已截断）` : a.text
    parts.push(`【附件：${a.name}】\n${t}\n【附件结束】`)
  }
  return parts.join('\n\n')
}

/** 一段视频最多占多少 tokens（vLLM 的 mm_processor_kwargs.max_image_tokens）：GLM 默认每秒抽 2 帧，5 秒的片段就要 2 万 */
const VIDEO_TOKENS = 8000

/** current = 是不是本轮的用户消息：视频只在本轮发，之后换成一句说明（模型当时已经看过、答过了） */
function userContent(m: ChatMessage, current = true): unknown {
  let text = withAttachments(m)
  if (m.turnNote) text += `\n\n${m.turnNote}`
  if (!m.images?.length) return text
  const parts: unknown[] = []
  for (const im of m.images) {
    const video = im.mime.startsWith('video/')
    if (video && !current) {
      text += m.hidden ? `\n\n（这里 video_watch 给过一段视频，当时已经看过；要再看就重新调用 video_watch。）` : `\n\n（用户这里发过一段视频 ${im.file}，当时已经看过；要再看请用户重新发送。）`
      continue
    }
    const url = toDataUrl(im)
    if (url) parts.push(video ? { type: 'video_url', video_url: { url } } : { type: 'image_url', image_url: { url } })
  }
  if (!parts.length) return text
  return text ? [{ type: 'text', text }, ...parts] : parts
}

/** 上下文预算：模型上限 - 生成预留 - 安全余量，和设置里的阈值取小 */
export function contextBudget(model: string): { limit: number; threshold: number } {
  const st = getSettings()
  const limit = maxModelLen(model)
  const threshold = Math.min(st.compactThreshold, Math.max(20_000, limit - st.maxTokens - 8_000))
  return { limit, threshold }
}

/**
 * 系统提示词 = 设置里的提示词 + 知识库说明 + 各项约定 + 记忆目录和守则（放最后，GLM 对靠后的指令更听话）。
 * 这里只放不会每步变的内容：vLLM 的前缀缓存要从第一个字起一模一样才命中。会变的（文稿字数、上下文用量、
 * 这次检索到的记忆）每轮开始时算一次，存进那条用户消息的 turnNote。
 */
function systemPrompt(memTail = ''): string {
  const st = getSettings()
  const parts: string[] = []
  if (st.systemPrompt?.trim()) parts.push(st.systemPrompt.trim())
  const kb = st.knowledgeFiles.filter((f) => f.enabled)
  if (kb.length) parts.push('【知识库】用户登记了 ' + kb.length + ' 个资料文件，涉及用户自己的资料时先用 knowledge_search 检索。')
  if (st.userName?.trim() && st.userName !== '我') parts.push(`用户的称呼：${st.userName.trim()}`)
  parts.push('【文稿 / 画布】写文章、章节、方案等长文时用 doc_write 写进右侧文稿面板（整篇替换），之后的修改用 doc_replace 改局部、doc_append 续写，不要把全文重复贴在对话里。用户可能在面板里手动改过，修改前不确定就先 doc_read。所有文稿都存在文稿库（md 文件），跨会话可用：用户提到以前写的文章、要接着写时，先 doc_list 找到再 doc_open 打开。')
  parts.push('【长文字数】你自己数不准字数，字数一律以 doc 工具返回的"程序统计"为准，不要估算、不要宣称达标。要求超过 3000 字时分多次写：先 doc_write 写第一部分（1500~3000 字），再反复 doc_append 续写，每次 1500~3000 字，直到工具返回的总字数达到要求；不够就继续写，不要用"后续可补充"收尾。每章有字数要求时按章分别对照。')
  parts.push('【写作要求】\n' + (st.writingStyle?.trim() || DEFAULT_WRITING_STYLE))
  if (st.localComfyUrl?.trim()) parts.push('【本机生图】这台电脑上有 ComfyUI（local_image_generate）：Spark 的 generate_image 报"媒体服务已停 / 连不上"时改用它；用户说"用本机生图"时直接用它。')
  parts.push('【重要：run_code 看不到这台电脑】run_code 的沙箱运行在 Spark 服务器的容器里，没有用户电脑的任何文件和盘符（D:\\、C:\\Users、%APPDATA% 都不存在）。找、列、读用户电脑上的文件一律用 search_local_files / list_local_dir / read_local_file，不要用 run_code 去 os.walk 或 open 本机路径。反过来，沙箱 /work 里生成的文件 read_local_file 也读不到：要把网上的文件保存到本机，优先用 http_request 的 save_to（直接落盘到下载目录）；沙箱里算出来的小文件在 run_code 里 print 出内容再用 write_local_file 存；工具结果里随附带回的文件会自动存到下载目录并在结果里写「已取回：<本机路径>」。')
  parts.push('【工具使用约定】读用户电脑上的文件用 list_local_dir / read_local_file / search_local_files。用户正在看的网页（右侧内嵌浏览器）：读内容用 browser_read，查元素 / 取 DOM / 点击用 browser_eval，看它请求了哪些接口用 browser_requests，两条请求哪里不一样（一条成功一条失败、签名 / 时间戳怎么变）用 request_diff，某个请求是哪段代码发出的、签名在哪算的用 browser_trace_request 抓调用栈，用户要"操作一遍你记下来"用 browser_record_start / browser_record_stop 录制、browser_replay 回放，把摸清的接口整理成文档用 api_doc（Markdown + OpenAPI，可入知识库），查存好的接口有没有变（字段新增 / 消失 / 类型变化）用 api_check，页面走 WebSocket 的（browser_requests 里标 WS）用 browser_ws_frames 看帧，用户自己手机 App 的流量用 mitm_import 导入 mitmproxy 的流文件 / HAR / mitmweb 地址后同样用抓包工具看，在用户浏览器里打开网址用 browser_open。查资料、找新闻用 web_search（一次抓回多个网页正文）：一次给 2～4 组不同说法的关键词（国外的事要有英文关键词），第一轮不够、过时或互相矛盾就换关键词再搜，关键数字和日期用 fetch_pages 读原文核对，回答注明来源链接；用户问用的什么搜索引擎时，按搜索结果里的「结果来自」和每条的「引擎」如实回答。已知网址只要文字用 fetch_pages。YouTube 视频想知道讲了什么，先用 fetch_pages 读链接（Venus 会用自己的浏览器读出标题、简介和字幕全文，很快），要看画面或视频没有字幕时再用 video_watch。找图、看某样东西长什么样、要参考图或配图用 image_search（Venus 会在对话里显示缩略图，回答里用 Markdown 链接给出原图和来源网页）。搜索结果里写着额度提醒时，在回答末尾用一句话转告用户。browse 和 Playwright 的 browser_* 工具运行在 Spark 上的另一个浏览器里，页面内容和用户看到的不一定一样，只在需要多步自动操作或用户明确要求时用。同一个工具连续失败 3 次就换方法或如实告诉用户，不要反复尝试。browser_click / 带点击的 browser_eval / browser_press_key 之后先看结果末尾的「变化：…」：有变化（URL、标题、新开标签页、新出现的文字）再继续；写着「页面没有可见变化」就说明这一下没起作用，不要再点同一个元素，改用 browser_hover 悬停父菜单、browser_snapshot 重新看、点别的元素，或如实告诉用户。结果开头若说「已接管 / 已新开标签页」，后面的操作就针对那个页面。【凭据占位符】browser_cookies 和 browser_request_detail 给你的 Cookie / Authorization / token 都是占位符（{{cookie:域:名}}、{{header:请求id:名}}），不是真值也不需要真值：把占位符原样写进 http_request 的 headers / body / url、api_save 的模板或 run_code 的代码里，Venus 发送前会自动换成真值；不要让用户把 cookie 贴给你，不要试图拼出真值，只在用户明确说"把值给我看"时才用 reveal=true。用户要求把凭据写进文件给自己用（粘进 Nacos / 配置中心、给别的程序）时，先按占位符用 write_local_file 把文件写好，再调 vault_export_file 解析成真值（会弹确认框），导出后提醒用户用完删除。用户让你看视频（本机文件、视频链接、右侧浏览器里正在放的）时用 video_watch，你能直接看到连续画面，不要靠截图猜。')
  parts.push('【LoRA】用户发来 Civitai 链接、LoRA 下载地址或电脑上的 .safetensors 文件要安装时，用 lora_install（只问能不能用就 lora_inspect），它会识别底模、放进对应的 ComfyUI 并给出触发词和推荐权重，结果如实转告。Civitai 要登录时，请用户在右侧浏览器登录 civitai.com，或在设置 → 本地文件与终端 填 API token。不要为了装或用 LoRA 去切换 Spark 模式：切换会停掉当前的语言模型，必须先问用户。')
  if (st.localRoots.length) parts.push('【写代码 / 改项目】用户要在某个项目里加功能、修 bug、重构、写测试、排查报错、看懂代码时，用 claude_code 把项目目录和具体任务交给它：它会自己读改文件、跑命令、看报错再改，然后返回做了什么。不要自己用 read_local_file / write_local_file 一点点改代码。任务描述要写清改什么和怎么算做完，用户原话里的细节都带上；它返回后把做了什么、改了哪些文件如实转告，不要复述代码。它被权限拦下的命令，如实告诉用户，让用户去设置里放开。')
  if (memTail) parts.push(memTail)
  return parts.join('\n\n')
}

/** 瘦身函数在 ./slim.ts（纯函数，有单元测试）。上一次 toApiMessages 瘦身省掉的字数（调用方记日志用） */
let lastSlimChars = 0

/** 旧版本没打 uiNote 标记的 Venus 提示 */
const LEGACY_NOTE = /^(⏸ 本轮工具步数用到上限|⚠️ 我在「[^」]*」这一步反复试了好几次)/

/** note：只给模型看、贴在某条用户消息后面的提示（不写进会话，如纠正提醒） */
function toApiMessages(s: Session, memTail = '', note?: { id: string; text: string }): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const sys = systemPrompt(memTail)
  if (sys) out.push({ role: 'system', content: sys })
  // 本轮从用户自己发的最后一条消息算起，之前的都是早前的
  let turnStart = s.messages.length
  for (let i = s.messages.length - 1; i >= 0; i--) {
    if (s.messages[i].role === 'user' && !s.messages[i].hidden) {
      turnStart = i
      break
    }
  }
  // 每条消息距当前多少"步"（一步 = 一条带工具调用的 assistant 消息），从后往前数；超过 keep 步的工具结果 / 大参数 / 回灌图片瘦身
  const keep = Math.max(1, getSettings().toolResultKeepSteps || 6)
  const stepAge: number[] = new Array(s.messages.length).fill(0)
  let steps = 0
  for (let i = s.messages.length - 1; i >= 0; i--) {
    stepAge[i] = steps
    const m = s.messages[i]
    if (m.role === 'assistant' && m.toolCalls?.length) steps++
  }
  let slimmed = 0
  s.messages.forEach((m, i) => {
    const old = i < turnStart
    const stale = stepAge[i] > keep
    if (m.role === 'assistant' && (m.uiNote || LEGACY_NOTE.test(m.content) || (!m.content.trim() && !m.toolCalls?.length))) return
    if (m.role === 'user') {
      // 早前工具回灌的图片（截图等）不再发：模型当时已经看过
      if (stale && m.hidden && m.images?.length) {
        slimmed += 1500 * m.images.length
        return
      }
      let content = userContent(m, !old)
      if (note && m.id === note.id) content = Array.isArray(content) ? [...content, { type: 'text', text: note.text }] : `${content}\n\n${note.text}`
      out.push({ role: 'user', content })
    }
    else if (m.role === 'assistant') {
      const msg: Record<string, unknown> = { role: 'assistant', content: m.content ?? '' }
      if (m.toolCalls?.length) {
        msg.tool_calls = m.toolCalls.map((t) => {
          // 先保证是合法 JSON（模型输出被截断的参数原样发出去会让 vLLM 400），再按新旧瘦身
          const raw = safeJsonArgs(t.arguments || '{}')
          const args = stale ? slimOldArgs(raw) : raw
          slimmed += Math.max(0, (t.arguments || '{}').length - args.length)
          return { id: t.id, type: 'function', function: { name: t.name, arguments: args } }
        })
      }
      out.push(msg)
    } else if (m.role === 'tool') {
      const content = stale ? slimOldResult(m.content, m.name ?? '') : m.content
      slimmed += Math.max(0, m.content.length - content.length)
      out.push({ role: 'tool', tool_call_id: m.toolCallId, name: m.name, content })
    }
  })
  lastSlimChars = slimmed
  return out
}

/** 每轮开始时算一次、贴在用户消息后面的信息；一轮里每一步原样重发，前缀缓存才命中 */
function makeTurnNote(s: Session, model: string, memHits: string): string {
  const parts: string[] = []
  if (s.doc) parts.push((s.docTarget ? `【字数要求】全文不少于 ${s.docTarget.min} 字${s.docTarget.max ? `、不超过 ${s.docTarget.max} 字` : ''}（依据用户的话：${s.docTarget.from}）。\n` : '') + `【当前文稿】《${s.doc.title}》，本轮开始时 ${s.doc.content.length} 字。开头：${s.doc.content.slice(0, 300).replace(/\s+/g, ' ')}…（之后的改动以 doc 工具返回为准）`)
  const budget = contextBudget(model)
  const used = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.usage?.prompt_tokens)?.usage?.prompt_tokens ?? 0
  parts.push(`【上下文状态】模型上限 ${budget.limit} tokens，本轮开始时已用约 ${used}，超过 ${budget.threshold} 会自动把早前对话压缩成摘要，所以不必担心"快满了"；用户问剩余空间时据此如实回答。`)
  if (memHits) parts.push(memHits)
  return `【本轮附加信息（Venus 自动附上，不是用户说的话）】\n${parts.join('\n')}`
}

/** run_code 的代码里出现 Windows 盘符路径（D:\\、C:/Users）或 %APPDATA% 时不运行：沙箱在 Spark 上，看不到这台电脑 */
const LOCAL_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\{1,2}|\/)|%(?:APPDATA|USERPROFILE|LOCALAPPDATA)%/i

export function sandboxLocalPath(name: string, args: Record<string, unknown>): string {
  if (name !== 'run_code') return ''
  const m = String(args.code ?? '').match(LOCAL_PATH)
  if (!m) return ''
  return `[run_code 没有运行] 代码里有这台电脑的路径（${m[0]}…），但沙箱在 Spark 服务器上，看不到这台电脑的文件。找本机文件请用 search_local_files，列目录用 list_local_dir，读文件用 read_local_file。不要再用 run_code 访问本机路径。`
}

/**
 * 交给模型的工具 = 本机内置工具 + MCP 工具，但自动滤掉 MCP 里的浏览器工具（名字以 browser_ 开头）
 * 和与内置工具重名的：Venus 有自己功能完整的内嵌浏览器（含弹窗抓包），再放 Playwright 那套
 * browser_* 会让模型把两个浏览器当一个开、互相打架。Playwright 服务本身不受影响（noVNC / 手动仍可用）。
 */
function agentTools(): Record<string, unknown>[] {
  const name = (t: Record<string, unknown>): string => (t as { function?: { name?: string } }).function?.name ?? ''
  const local = localToolDefs()
  const mcpTools = mcp.openAIToolDefs().filter((t) => {
    const n = name(t)
    return !!n && !n.startsWith('browser_') && !hasLocalTool(n)
  })
  return [...local, ...mcpTools]
}

/** 会改变外界的工具（只问危险操作模式下需要确认） */
const ACTING_TOOLS = /^(run_code|browser_click|browser_type|browser_eval|browser_nav|browser_open|browser_navigate|browser_press_key|browser_select_option|browser_file_upload|browser_drag|browser_hover|browser_fill_form|generate_image|submit_video|set_media_mode|install_lora|remove_lora|memory_save|memory_update|memory_delete|lora_install|run_sub_agent|run_parallel_sub_agents|open_login_page|clear_login|http_request|web_security_check|write_local_file|api_(?!list$|read$)[a-z0-9_]+)$/

/** MCP 工具里会把凭据带到 Spark 上去的：run_code 的代码里的占位符在发往 Spark 前换成真值（其它 MCP 工具参数原样） */
async function substituteForMcp(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name !== 'run_code') return args
  const sub = await vault.substitute(args)
  if (sub.missing.length) throw new Error(vault.missingText(sub.missing))
  return sub.value
}

/**
 * 不做"同参数重复调用"拦截的工具：会改变页面状态的浏览器操作（同样的点击 / 输入在不同时刻意义不同，它们有自己的按目标刹车）、
 * doc_read 读的文稿会被 doc_append 改、video_watch 按时间段看、各种列表。
 * 只读的浏览器工具（requests / request_detail / read / snapshot / cookies / downloads）不豁免：参数相同且页面指纹也没变才算重复
 */
const DUP_EXEMPT = /^(browser_(click|type|press_key|scroll|nav|hover|wait_for|eval|open|viewport)$|video_watch$|doc_read$|doc_list$|api_list$|lora_list$|local_image_models$)/
/** "有产出"的工具：这一步做了它们，就不算在原地打转（连续无变化的计数清零） */
const PRODUCTIVE_TOOLS = /^(write_local_file|http_request|run_code|claude_code|doc_(write|append|replace)|memory_(save|update)|api_(?!list$|read$)[a-z0-9_]+|generate_image|local_image_generate|lora_install|browser_downloads)/
/** 只读浏览器工具：重复判定要把当前页面指纹算进去 */
const BROWSER_READONLY = /^browser_(requests|request_detail|read|snapshot|cookies|downloads)$/

async function allowed(name: string, args: Record<string, unknown>): Promise<boolean> {
  const mode = getSettings().permissionMode
  if (mode === 'auto' || mode === 'bypass' || mode === 'plan') return true
  if (mode === 'safe' && !ACTING_TOOLS.test(name)) return true
  // 代码 / 大段正文单独交给弹窗整段高亮显示（不省略）；其余参数照旧放 JSON 块
  const code = confirm.extractCode(name, args)
  const rest: Record<string, unknown> = { ...args }
  if (code) delete rest[code.label]
  const purpose = typeof args.purpose === 'string' && args.purpose.trim() ? `\n\n**用途**：${args.purpose.trim()}` : ''
  const pretty = JSON.stringify(rest, null, 2)
  const r = await confirm.ask(`**工具**：\`${name}\`${purpose}\n\n**参数**${code ? `（${code.label} 见下方完整代码）` : ''}：\n\`\`\`json\n${pretty.length > 3000 ? pretty.slice(0, 3000) + '\n…' : pretty}\n\`\`\`\n\n（当前为${mode === 'manual' ? '手动' : '只问危险操作'}模式；在输入框下方可以切换）`, '允许执行这个工具吗？', code)
  return r === true
}

function templateKwargs(thinking: boolean): Record<string, unknown> {
  // 只有"思考开/关"两档：开 = 低强度思考（GLM-5.3 用这个最稳，medium/high 会狂想）；关 = 不思考
  return thinking ? { enable_thinking: true, clear_thinking: true, reasoning_effort: 'low' } : { enable_thinking: false, clear_thinking: true, reasoning_effort: 'low' }
}

function safeParse(args: string): Record<string, unknown> {
  try {
    const v = JSON.parse(args || '{}')
    return v && typeof v === 'object' ? v : {}
  } catch {
    // 模型偶尔输出不完整 JSON：尝试截到最后一个右花括号
    const i = args.lastIndexOf('}')
    if (i > 0) {
      try {
        return JSON.parse(args.slice(0, i + 1))
      } catch {
        /* 继续 */
      }
    }
    return { _raw: args }
  }
}

/** 对话里出现过的图片同步给 luna 服务（参考图逻辑用） */
async function syncImages(s: Session): Promise<void> {
  const items: unknown[] = []
  for (const m of s.messages) {
    const imgs: MediaRef[] = []
    if (m.images) imgs.push(...m.images.filter((im) => im.mime.startsWith('image/')))
    for (const t of m.toolCalls ?? []) if (t.images) imgs.push(...t.images.filter((im) => im.mime.startsWith('image/')))
    if (!imgs.length) continue
    items.push({
      id: m.id,
      role: m.role === 'user' ? 'user' : 'assistant',
      timestamp: Math.floor(m.createdAt / 1000),
      images: imgs.map((im) => {
        const r = synced.has(im.sha1) ? null : readMediaForSync(im)
        return { sha1: im.sha1, content_type: r?.mime ?? im.mime, data_b64: r?.data }
      })
    })
  }
  if (!items.length) return
  const missing = await mcp.setContext(s.id, items)
  for (const m of s.messages) for (const im of [...(m.images ?? []), ...(m.toolCalls ?? []).flatMap((t) => t.images ?? [])]) if (!missing.includes(im.sha1)) synced.add(im.sha1)
}

/**
 * 回复做完时在桌面右下角弹一条通知：会话名、用时、回复开头（出错就写错在哪）。
 * 只在 Venus 窗口不在最前面时弹（用户正看着就不打扰）；点通知回到那个会话。设置里 notifyOnDone 可以关。
 */
function notifyDone(s: Session, started: number): void {
  try {
    if (!getSettings().notifyOnDone || !Notification.isSupported()) return
    if (win && !win.isDestroyed() && win.isFocused() && !win.isMinimized()) return
    const last = [...s.messages].reverse().find((m) => m.role === 'assistant' && !m.hidden && (m.content.trim() || m.error))
    const sec = Math.round((Date.now() - started) / 1000)
    const took = sec >= 60 ? `${Math.floor(sec / 60)} 分 ${sec % 60} 秒` : `${sec} 秒`
    const text = (last?.error ? `出错：${last.error}` : last?.content ?? '').replace(/[#*`>|]/g, '').replace(/\s+/g, ' ').trim()
    const n = new Notification({ title: `Venus · ${s.title || '会话'}`, body: `${last?.error ? '没做完' : '做完了'}，用时 ${took}${text ? `\n${text.slice(0, 90)}${text.length > 90 ? '…' : ''}` : ''}`, silent: false })
    n.on('click', () => {
      if (!win || win.isDestroyed()) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      emit({ type: 'open-session', sessionId: s.id })
    })
    n.show()
  } catch (e) {
    console.warn('通知失败', e)
  }
}

/** 上下文分项（给右侧信息面板）：按字数估算各部分，再按上一轮真实 prompt_tokens 等比对齐 */
export function breakdown(sessionId: string): Record<string, unknown> {
  const s = getSession(sessionId)
  const st = getSettings()
  const model = s?.model || st.model
  const { limit, threshold } = contextBudget(model)
  const est = (chars: number, ratio = 0.75): number => Math.round(chars * ratio)
  let msgChars = 0
  let toolChars = 0
  let attachChars = 0
  let reasoningNote = 0
  for (const m of s?.messages ?? []) {
    if (m.role === 'tool') toolChars += m.content.length
    else if (m.role === 'user' || m.role === 'assistant') {
      msgChars += m.content.length + (m.toolCalls ?? []).reduce((n, t) => n + t.arguments.length, 0)
      attachChars += (m.attachments ?? []).reduce((n, a) => n + Math.min(a.chars, 60000), 0)
      if (m.images?.length) reasoningNote += m.images.length * 1200
    }
  }
  const tools = agentTools()
  const toolDefChars = JSON.stringify(tools).length
  const sysChars = systemPrompt('').length + memory.indexText().length
  const parts = [
    { key: 'messages', label: '消息', tokens: est(msgChars) + reasoningNote, color: '#3b82f6' },
    { key: 'tools', label: '工具结果', tokens: est(toolChars), color: '#f97316' },
    { key: 'attachments', label: '附件', tokens: est(attachChars), color: '#a855f7' },
    { key: 'tooldefs', label: '工具定义', tokens: est(toolDefChars, 0.3), color: '#10b981' },
    { key: 'system', label: '系统提示 / 记忆', tokens: est(sysChars), color: '#6b7280' }
  ]
  let used = parts.reduce((n, p) => n + p.tokens, 0)
  // 用上一轮真实值校准
  const msgs = s?.messages ?? []
  let real = 0
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'assistant' && msgs[i].usage?.prompt_tokens) {
      real = msgs[i].usage!.prompt_tokens!
      if (msgs.slice(i + 1).some((m) => m.compacted)) real = 0
      break
    }
  }
  const isEstimate = !real
  if (real && used > 0) {
    const k = real / used
    for (const p of parts) p.tokens = Math.round(p.tokens * k)
    used = real
  }
  parts.push({ key: 'buffer', label: '自动压缩缓冲', tokens: Math.max(0, limit - threshold), color: '#d1d5db' })
  parts.push({ key: 'free', label: '空闲', tokens: Math.max(0, threshold - used), color: '#f3f4f6' })
  return { limit, threshold, used, isEstimate, parts, toolCount: tools.length }
}

/** 上下文压缩：把早前的消息总结成一条摘要（隐藏的用户消息），只保留最近 keep 条用户消息及其回复 */
export async function compact(sessionId: string, force = false): Promise<string> {
  const s = getSession(sessionId)
  if (!s) throw new Error('会话不存在')
  if (running.has(sessionId)) throw new Error('正在生成中，稍后再压缩')
  const st = getSettings()
  const keep = Math.max(1, st.compactKeep)
  // 找到倒数第 keep 条可见用户消息的位置
  let count = 0
  let cut = -1
  for (let i = s.messages.length - 1; i >= 0; i--) {
    if (s.messages[i].role === 'user' && !s.messages[i].hidden) {
      count++
      if (count === keep) {
        cut = i
        break
      }
    }
  }
  if (cut <= 0) return force ? '消息太少，不需要压缩。' : ''
  const older = s.messages.slice(0, cut)
  const transcript = older
    .filter((m) => !m.hidden || m.compacted)
    .map((m) => {
      if (m.role === 'user') return `用户：${withAttachments(m).slice(0, 3000)}`
      if (m.role === 'assistant') return `助手：${(m.content || '').slice(0, 3000)}${m.toolCalls?.length ? `（调用了工具：${m.toolCalls.map((t) => t.name).join('、')}）` : ''}`
      if (m.role === 'tool') return `工具 ${m.name} 返回：${(m.content || '').slice(0, 800)}`
      return ''
    })
    .filter(Boolean)
    .join('\n')
  if (!transcript.trim()) return ''
  let summary = ''
  const ac = new AbortController()
  running.set(sessionId, ac)
  try {
    await streamChat(
      {
        model: s.model || st.model,
        messages: [
          { role: 'system', content: '你是对话摘要器。把下面的对话压缩成一份给助手自己看的备忘：保留用户的目标、关键事实、已确认的结论、未完成的事项、用户的偏好和要求、重要的数字 / 路径 / 链接。用中文，分条，尽量简洁但不丢关键信息。' },
          { role: 'user', content: transcript.slice(0, 200_000) }
        ],
        temperature: 0.2,
        max_tokens: 3000,
        chat_template_kwargs: { enable_thinking: false, clear_thinking: true, reasoning_effort: 'low' }
      },
      (d) => {
        if (d.content) summary += d.content
      },
      ac.signal
    )
  } finally {
    running.delete(sessionId)
  }
  const removed = older.length
  const note: ChatMessage = { id: randomUUID(), role: 'user', hidden: true, compacted: removed, content: `【早前对话摘要（已压缩 ${removed} 条消息）】\n${summary.trim()}`, createdAt: Date.now() }
  s.messages = [note, ...s.messages.slice(cut)]
  saveSession(s)
  emit({ type: 'session', sessionId, session: s })
  return `已把早前 ${removed} 条消息压缩成摘要（${summary.length} 字）。`
}

export async function runTurn(sessionId: string, text: string, images: { dataUrl: string; mime: string }[], opts: { webSearch?: boolean | 'deep'; regenerate?: boolean; attachments?: { name: string; chars: number; text: string }[] } = {}): Promise<void> {
  const s = getSession(sessionId)
  if (!s) throw new Error('会话不存在')
  if (running.has(sessionId)) throw new Error('这个会话正在生成中')
  const turnStarted = Date.now()
  docs.refresh(s)
  const settings = getSettings()
  const thinking = s.thinking ?? settings.thinking
  // 切过 Spark 模式后存着的模型名可能已经不在跑了：换成现在在跑的那个（上下文预算也按它算）
  const model = await resolveModel(s.model || settings.model)

  if (opts.regenerate) {
    // 重新生成：删掉最后一条用户消息之后的所有内容，用它重新跑
    let i = s.messages.length - 1
    while (i >= 0 && !(s.messages[i].role === 'user' && !s.messages[i].hidden)) i--
    if (i < 0) throw new Error('没有可以重新生成的消息')
    const last = s.messages[i]
    s.messages = s.messages.slice(0, i)
    text = last.content
    images = []
    const refs = last.images ?? []
    const user0: ChatMessage = { id: randomUUID(), role: 'user', content: text, createdAt: Date.now(), images: refs }
    s.messages.push(user0)
  }
  // 上一轮 prompt 太长就先压缩（阈值按模型上限算，不只看设置）
  if (!(await import('./llm')).maxModelLen(model) || true) await listModels().catch(() => undefined)
  const lastUsage = [...s.messages].reverse().find((m) => m.role === 'assistant' && m.usage?.prompt_tokens)?.usage?.prompt_tokens ?? 0
  if (lastUsage > contextBudget(model).threshold) {
    try {
      await compact(sessionId)
    } catch (e) {
      console.warn('压缩失败', e)
    }
  }
  // 上传的视频先统一帧率（低帧率视频会让 GLM 引擎崩溃，见 video.ts）
  const uploads = await Promise.all(images.map(async (im) => (im.mime.startsWith('video/') ? await video.normalizeUpload(im.dataUrl) : im.dataUrl)))
  const user: ChatMessage | null = opts.regenerate ? null : { id: randomUUID(), role: 'user', content: text, createdAt: Date.now(), images: uploads.map((u) => saveDataUrl(u)), attachments: opts.attachments?.length ? opts.attachments : undefined }
  // 联网开关：要求放进只给模型看的 turnNote，不改用户的原话（以前直接拼在消息后面，气泡里会多出一句提示）
  if (opts.webSearch && user) user.searchMode = opts.webSearch === 'deep' ? 'deep' : 'on'
  // 上一次是模型服务没响应（terminated / fetch failed / 空闲超时）停下的：先探测一次 /v1/models，连不上就不往已经堵住的 vLLM 再排一个几万 token 的请求
  const prevA = [...s.messages].reverse().find((m) => m.role === 'assistant' && !m.uiNote && !(user && m.id === user.id))
  const prevNetErr = !!prevA?.error && NET_ERR.test(prevA.error)
  if (user) s.messages.push(user)
  if (prevNetErr) {
    const err = await probe()
    if (err) {
      agentLog.log(s.title || sessionId, `上一轮模型服务没响应，探测 ${settings.apiBase}/models 失败：${err}，这次不发请求`)
      s.messages.push({ id: randomUUID(), role: 'assistant', uiNote: true, content: `❌ 模型服务还是连不上（探测 ${settings.apiBase.replace(/\/+$/, '')}/models：${err}）。这次没有发请求。多半是 Spark 上的 vLLM 卡住或在重启：先在浏览器里确认 ${settings.apiBase.replace(/\/+$/, '')}/models 能在几秒内返回，再回复「继续」。`, createdAt: Date.now() })
      saveSession(s)
      emit({ type: 'session', sessionId, session: s })
      emit({ type: 'turn-end', sessionId })
      return
    }
  }
  const turnUserId = s.messages[s.messages.length - 1].id
  {
    const target = detectWordTarget(text)
    if (target) s.docTarget = { ...target, setAt: Date.now() }
  }
  // 记忆：按用户这条消息检索相关记忆（太短的追问带上前一条用户消息）；像是纠正时要求模型记成 feedback
  const correction = memory.detectCorrection(text)
  memory.resetTurn(sessionId)
  let memQuery = text
  if (text.trim().length < 12) {
    const prev = s.messages.slice(0, -1).reverse().find((m) => m.role === 'user' && !m.hidden)
    if (prev) memQuery = prev.content.slice(0, 500) + '\n' + text
  }
  const mem = memory.promptBlock(sessionId, memQuery, correction)
  const memTail = mem.tail
  {
    const turnMsg = s.messages.find((m) => m.id === turnUserId)
    if (turnMsg) turnMsg.turnNote = makeTurnNote(s, model, mem.hits) + (turnMsg.searchMode ? '\n\n' + SEARCH_NOTES[turnMsg.searchMode] : '')
  }
  const memNote = correction ? { id: turnUserId, text: memory.correctionNote(correction) } : undefined
  // 本轮模型已经成功写入 / 更新过记忆：之后的请求不再贴纠正提醒，结束时也不用复盘兜底
  let memDone = false
  if (s.messages.filter((m) => m.role === 'user').length === 1 && (s.title === '新会话' || !s.title)) s.title = (text || '图片').replace(/\s+/g, ' ').slice(0, 30)
  saveSession(s)
  emit({ type: 'session', sessionId, session: s })

  const ac = new AbortController()
  running.set(sessionId, ac)
  setSessionContext(sessionId, ac.signal)
  const logName = s.title || sessionId
  agentLog.log(logName, `== 开始一轮：${model}，思考${thinking ? '开' : '关'}，步数上限 ${settings.maxToolRounds}，用户：${text.replace(/\s+/g, ' ').slice(0, 40)}`)
  // 模型只思考、没输出也没调用工具的次数（自动提醒它两次，再不行就告诉用户）
  let emptyCount = 0
  // 本轮里每个工具"连续没进展"的次数：失败、页面无变化、或参数和上一次相同（浏览器工具还要页面也没变）才计；成功且有进展就清零
  const stale = new Map<string, { n: number; lastArgs: string; lastPage?: string }>()
  let stuckNoted = false
  // 按目标刹车：同一个元素被点击类工具（browser_click / 带点击的 browser_eval / browser_press_key）点了 3 次、页面都没变
  // → 插系统提醒，并让 browser_click 对它的后续调用直接返回错误
  const noChangeClicks = new Map<string, number>()
  const blockedTargets = new Set<string>()
  setBlockedClickTargets(sessionId, blockedTargets)
  // 连续多少步页面（URL + 可见文字）都没变；到 5 步就停下这一轮
  let samePageSteps = 0
  let lastPageFp: string | undefined
  let stuckStop = false
  // 模型请求本身出错（网络 / 服务端）停下的：不走"步数上限"那条提示
  let requestFailed = false
  // 同一工具 + 完全相同的参数在本轮被调用了几次、在哪几步：第 2 次照常执行但提醒，第 3 次起拒绝；累计拒绝 3 次停下这一轮
  // （浏览器工具页面会变、doc_read 文稿会变，不算；write_local_file 写过的文件，之前对它的读取记录作废）
  const dupCalls = new Map<string, { count: number; steps: number[] }>()
  let dupRejected = 0
  let dupStopNow = false
  let compactedThisTurn = false
  // 长文：字数不够时自动让模型续写的次数、输出被 max_tokens 截断的次数、本轮是否动过文稿
  let continueCount = 0
  let truncatedCount = 0
  let docTouched = false
  try {
    await syncImages(s).catch(() => undefined)
    for (let round = 0; round < settings.maxToolRounds; round++) {
      if (ac.signal.aborted) break
      const assistant: ChatMessage = { id: randomUUID(), role: 'assistant', content: '', reasoning: '', createdAt: Date.now(), streaming: true, toolCalls: [] }
      s.messages.push(assistant)
      emit({ type: 'message', sessionId, message: assistant })

      let finishReason = ''
      const apiMessages = toApiMessages(s, memTail, memDone ? undefined : memNote)
      if (lastSlimChars > 0) agentLog.log(logName, `瘦身：早于 ${settings.toolResultKeepSteps || 6} 步的工具结果 / 大参数 / 截图换成摘要，省了约 ${Math.round(lastSlimChars / 2)} tokens（${lastSlimChars} 字）`)
      const body: Record<string, unknown> = {
        model,
        messages: apiMessages,
        temperature: settings.temperature,
        top_p: settings.top_p,
        max_tokens: settings.maxTokens,
        chat_template_kwargs: templateKwargs(thinking)
      }
      if (settings.presence_penalty) body.presence_penalty = settings.presence_penalty
      if (apiMessages.some((m) => Array.isArray(m.content) && (m.content as { type?: string }[]).some((p) => p.type === 'video_url'))) body.mm_processor_kwargs = { max_image_tokens: VIDEO_TOKENS }
      const planMode = settings.permissionMode === 'plan'
      const tools = planMode ? [] : agentTools()
      if (planMode) (body.messages as Record<string, unknown>[]).splice(1, 0, { role: 'system', content: '【计划模式】现在不要调用任何工具。先给出分步计划：每一步要做什么、会用到哪个工具、需要用户确认什么，用编号列表写清楚，最后问用户是否开始。用户切回其它模式并说"开始"后再执行。' })
      if (tools.length) {
        body.tools = tools
        body.tool_choice = 'auto'
      }
      if (!thinking) {
        // 预填闭合思考段：模型直接生成答案
        ;(body.messages as Record<string, unknown>[]).push({ role: 'assistant', content: '<think></think>' })
        body.add_generation_prompt = false
        body.continue_final_message = true
      }

      const pendingCalls = new Map<number, ToolCallRecord>()
      const reqStart = Date.now()
      let firstAt = 0
      let lastEmit = 0
      const push = (force = false): void => {
        const now = Date.now()
        if (!force && now - lastEmit < 40) return
        lastEmit = now
        assistant.toolCalls = [...pendingCalls.values()]
        saveSession(s)
        emit({ type: 'message', sessionId, message: assistant })
      }
      try {
        await streamChat(
          body,
          (d) => {
            if (!firstAt && (d.reasoning || d.content || d.toolCalls)) firstAt = Date.now()
            if (d.reasoning) assistant.reasoning = (assistant.reasoning ?? '') + d.reasoning
            if (d.content) assistant.content += d.content
            if (d.usage) assistant.usage = d.usage
            if (d.finish) finishReason = d.finish
            for (const tc of d.toolCalls ?? []) mergeToolCall(pendingCalls, tc)
            push()
          },
          ac.signal
        )
      } catch (e: any) {
        if (ac.signal.aborted) {
          assistant.error = '已停止'
        } else {
          const msg = String(e?.message ?? e)
          // 超出模型上下文：压缩后重试一次
          if (/context length|maximum context|too many tokens|exceeds? the (model'?s )?max/i.test(msg) && !compactedThisTurn) {
            compactedThisTurn = true
            s.messages = s.messages.filter((m) => m.id !== assistant.id)
            running.delete(sessionId)
            try {
              await compact(sessionId, true)
            } finally {
              running.set(sessionId, ac)
            }
            round--
            continue
          }
          assistant.error = msg
          requestFailed = true
          emit({ type: 'error', sessionId, error: assistant.error })
        }
        agentLog.log(logName, `第 ${round + 1} 步 请求${ac.signal.aborted ? '被用户停止' : `出错：${String(assistant.error).slice(0, 300)}`}（${((Date.now() - reqStart) / 1000).toFixed(1)}s）`)
        assistant.streaming = false
        push(true)
        if (requestFailed && NET_ERR.test(assistant.error ?? '')) {
          const base = settings.apiBase.replace(/\/+$/, '')
          s.messages.push({ id: randomUUID(), role: 'assistant', uiNote: true, content: `❌ 模型服务没有响应（${String(assistant.error).slice(0, 120)}），多半是 Spark 上的 vLLM 卡住或在重启中。先确认 ${base}/models 能在几秒内返回，再回复「继续」——回复后我会先探测一次，连不上就不发请求，不会往堵住的服务再排队。`, createdAt: Date.now() })
        }
        break
      }
      // 模型把 <think> 写进 content 的兜底（没有 reasoning parser 时）
      splitInlineThink(assistant)
      assistant.streaming = false
      assistant.toolCalls = [...pendingCalls.values()]
      push(true)

      const sec = (n: number): string => (n / 1000).toFixed(1)
      agentLog.log(logName, `第 ${round + 1} 步 prompt=${assistant.usage?.prompt_tokens ?? '?'} 输出=${assistant.usage?.completion_tokens ?? '?'} 思考=${assistant.reasoning?.length ?? 0}字 正文=${assistant.content.length}字 工具=${assistant.toolCalls.map((t) => t.name).join(',') || '无'} finish=${finishReason || '?'} 用时 ${sec(Date.now() - reqStart)}s（首字 ${firstAt ? sec(firstAt - reqStart) : '-'}s）`)

      if (ac.signal.aborted) break
      // 模型把工具调用写进了思考里（解析器认不出来）：从思考里捞出来照常执行
      if (!assistant.toolCalls.length && !assistant.content.trim()) {
        const names = new Set((tools as { function?: { name?: string } }[]).map((t) => t.function?.name ?? ''))
        const got = toolCallsFromText(assistant.reasoning ?? '', names)
        if (got.length) {
          assistant.toolCalls = got
          push(true)
          agentLog.log(logName, `第 ${round + 1} 步 工具调用写在思考里，已捞出：${got.map((t) => t.name).join(',')}`)
        }
      }
      if (!assistant.toolCalls.length && !assistant.content.trim()) {
        // 只思考、没回复也没调用工具：先提醒模型两次，还不行就明说停了、为什么
        if (emptyCount < 2) {
          emptyCount++
          const why = finishReason === 'length' ? `思考太长，撞上了单次输出上限 ${settings.maxTokens} tokens 被截断` : '只在思考里打了草稿，没有输出回复，也没有调用工具'
          s.messages.push({ id: randomUUID(), role: 'user', hidden: true, content: `（系统：你上一步${why}。不要再长篇思考：直接调用需要的工具，或把结论写出来回复用户。）`, createdAt: Date.now() })
          agentLog.log(logName, `第 ${round + 1} 步 空输出（finish=${finishReason || '?'}），第 ${emptyCount} 次提醒模型重来`)
          continue
        }
        s.messages.push({ id: randomUUID(), role: 'assistant', uiNote: true, content: `⚠️ 模型连续 3 次只思考、没有给出回复（最后一次 finish=${finishReason || '未知'}，上下文约 ${assistant.usage?.prompt_tokens ?? '?'} tokens）。可以回复「继续」再试；反复这样多半是上下文太长或乱了，点"压缩上下文"或新开会话，也可以把思考模式关掉再试。详细记录在 设置 → 模型与参数 → 打开运行日志。`, createdAt: Date.now() })
        agentLog.log(logName, `第 ${round + 1} 步 连续空输出，停下`)
        break
      }
      if (!assistant.toolCalls.length) {
        // 输出撞上 max_tokens 被截断：提醒模型分段写
        if (finishReason === 'length' && truncatedCount < 2) {
          truncatedCount++
          s.messages.push({ id: randomUUID(), role: 'user', hidden: true, content: `（系统：你刚才的输出超过单次上限 ${settings.maxTokens} tokens 被截断了，内容没有保存。请改成分段：每次用 doc_write / doc_append 写 1500~3000 字，多次调用，不要一次写完。）`, createdAt: Date.now() })
          continue
        }
        // 字数要求没达到：让模型继续追加，直到程序统计的字数够了
        const target = s.docTarget
        const len = s.doc?.content.length ?? 0
        if (target && docTouched && s.doc && len < target.min) {
          if (continueCount < 8) {
            continueCount++
            s.messages.push({ id: randomUUID(), role: 'user', hidden: true, content: `（系统：文稿《${s.doc.title}》现在 ${len} 字（程序统计），用户要求不少于 ${target.min} 字，还差 ${target.min - len} 字。不要宣称已经达标。请接着已有内容用 doc_append 往下写（不重复已有段落，每次 1500~3000 字），写够之后再回复用户。）`, createdAt: Date.now() })
            continue
          }
          assistant.content += `\n\n（系统统计：文稿目前 ${len} 字，仍少于要求的 ${target.min} 字。）`
          push(true)
        }
        break
      }

      // ---- 执行工具 ----
      const producedImages: { data: string; mime: string; tool: string }[] = []
      // 这一步浏览器工具操作后的页面指纹、以及这一步被刹车拦住的点击目标；每个调用的浏览器 meta（旧刹车判断有没有进展用）
      let roundPage: string | undefined
      let stuckTarget = ''
      const callMeta = new Map<string, BrowserMeta>()
      for (const call of assistant.toolCalls) {
        if (ac.signal.aborted) break
        call.status = 'running'
        call.server = hasLocalTool(call.name) ? '内置' : mcp.serverOf(call.name)
        push(true)
        const args = safeParse(call.arguments)
        const t0 = Date.now()
        // MCP 工具（run_code 等）自己弹的确认只带省略过的说明：记下当前调用，弹窗从这里取完整代码
        confirm.setCurrentCall(call.name, args)
        const pageKey = BROWSER_READONLY.test(call.name) ? `\n${(await pageFingerprintFor(sessionId)) ?? ''}` : ''
        const dupKey = DUP_EXEMPT.test(call.name) ? '' : `${call.name}\n${canonicalArgs(args)}${pageKey}`
        const dupSeen = dupKey ? dupCalls.get(dupKey) : undefined
        let dupHit = false
        let outcome: mcp.ToolCallOutcome
        try {
          if (dupSeen && dupSeen.count >= 2) {
            dupHit = true
            throw Object.assign(new Error(`[已拒绝] 这是本轮第 ${dupSeen.count + 1} 次用完全相同的参数调用 ${call.name}（第 ${dupSeen.steps.join('、')} 步已经调过），前两次的结果仍然有效。不要再调，直接根据已经拿到的内容往下做，或如实告诉用户卡在哪。`), { dup: true })
          }
          if (!(await allowed(call.name, args))) throw Object.assign(new Error('用户拒绝执行这个工具'), { denied: true })
          const blocked = sandboxLocalPath(call.name, args)
          if (blocked) throw Object.assign(new Error(blocked), { sandbox: true })
          setStatusSink((msg) => {
            call.statusLines.push(msg)
            if (call.statusLines.length > 60) call.statusLines.splice(0, call.statusLines.length - 60)
            push(true)
          })
          outcome = hasLocalTool(call.name)
            ? await runLocalTool(call.name, args).then((r) => ({ text: r.text, images: r.images ?? [], isError: !!r.error, meta: r.meta as Record<string, unknown> | undefined }))
            : await mcp.callTool(call.name, await substituteForMcp(call.name, args), { chat_id: s.id, message_id: assistant.id, model_id: model, user_id: 'luna' }, (msg) => {
            call.statusLines.push(msg)
            if (call.statusLines.length > 60) call.statusLines.splice(0, call.statusLines.length - 60)
            push(true)
          })
        } catch (e: any) {
          outcome = e?.denied
            ? { text: `[用户拒绝了 ${call.name} 的执行] 不要再次尝试同样的调用；告诉用户你本来打算做什么，问用户是否换个做法。`, images: [], isError: true }
            : e?.dup
            ? { text: String(e.message), images: [], isError: true }
            : e?.sandbox
            ? { text: String(e.message), images: [], isError: true }
            : { text: `[工具 ${call.name} 调用失败] ${String(e?.message ?? e).slice(0, 500)}`, images: [], isError: true }
        }
        confirm.setCurrentCall(null)
        // Spark 抓不到的网页（要 JS、403、超时）：Venus 用自己的浏览器（和右侧浏览器同一个登录状态）补读
        if ((call.name === 'web_search' || call.name === 'fetch_pages') && !outcome.isError && !hasLocalTool(call.name)) {
          try {
            outcome.text = await rescuePages(call.name, outcome.text, Number(args.page_chars) || (call.name === 'fetch_pages' ? 4000 : 2500), (msg) => {
              call.statusLines.push(msg)
              push(true)
            })
          } catch (e) {
            console.warn('补读网页失败', e)
          }
          // 太长时按比例压短每篇正文（后面统一的 6 万字截断会把后半截条目和额度行整段切掉）
          outcome.text = fitSearchResult(call.name, outcome.text)
        }
        // 凭据回扫：工具结果里出现的已知真值（会话 cookie、展示 / 替换过的头）换回占位符，再进会话记录和日志
        outcome.text = await vault.scrub(outcome.text)
        if (dupKey) {
          const rec = dupCalls.get(dupKey) ?? { count: 0, steps: [] }
          if (rec.count === 1 && !outcome.isError) outcome.text = `（你在第 ${rec.steps[0]} 步已经调过完全相同的请求，结果与当时一致；不要再调第三次，直接根据内容往下做。）\n${outcome.text}`
          rec.count++
          rec.steps.push(round + 1)
          dupCalls.set(dupKey, rec)
          if (dupHit) {
            dupRejected++
            agentLog.log(logName, `刹车：${call.name} 第 ${rec.count} 次完全相同的调用已拒绝（本轮累计拒绝 ${dupRejected} 次）`)
            if (dupRejected >= 3) dupStopNow = true
          }
        }
        // 写过的文件内容变了，之前对它的读取不再算"相同请求"
        if (call.name === 'write_local_file' && !outcome.isError && typeof args.path === 'string') {
          const p = JSON.stringify(args.path).slice(1, -1)
          for (const k of [...dupCalls.keys()]) if (k.startsWith('read_local_file\n') && k.includes(p)) dupCalls.delete(k)
        }
        call.seconds = Math.round((Date.now() - t0) / 100) / 10
        call.status = outcome.isError ? 'error' : 'done'
        // 浏览器工具的刹车信息：页面指纹、点击目标有没有起作用
        if (call.name.startsWith('browser_')) {
          const bm = outcome.meta as BrowserMeta | undefined
          if (bm) callMeta.set(call.id, bm)
          if (bm?.page) roundPage = bm.page
          if (bm?.targets?.length && bm.changed !== undefined) {
            for (const k of bm.targets) {
              if (bm.changed) {
                noChangeClicks.delete(k)
                continue
              }
              const n = (noChangeClicks.get(k) ?? 0) + 1
              noChangeClicks.set(k, n)
              if (n === 3 && !blockedTargets.has(k)) {
                blockedTargets.add(k)
                stuckTarget = k
              }
            }
          }
        }
        agentLog.log(logName, `  工具 ${call.name} ${outcome.isError ? '失败' : '完成'} ${call.seconds}s，结果 ${outcome.text.length} 字${outcome.images.length ? `、${outcome.images.length} 个图片/视频` : ''}${outcome.isError ? `：${outcome.text.slice(0, 200)}` : ''}`)
        const luna = (outcome.meta?.luna ?? (outcome.structured && 'status' in outcome.structured ? outcome.structured : undefined)) as any
        if (luna) {
          if (Array.isArray(luna.status) && luna.status.length) call.statusLines = luna.status.slice(-60)
          if (Array.isArray(luna.files)) call.files = luna.files
          if (Array.isArray(luna.embeds)) call.embeds = luna.embeds
          if (typeof luna.seconds === 'number') call.seconds = luna.seconds
        }
        // 结果里内联的是缩略图（给模型看）；完整图按 files 里的 url 下载到本机媒体目录
        const inline = outcome.images.map((im) => saveMedia(Buffer.from(im.data, 'base64'), im.mime))
        const full: MediaRef[] = []
        for (const f of call.files ?? []) {
          if (!f.content_type?.startsWith('image/') || !f.url) continue
          try {
            const r = await fetch(f.url, { signal: AbortSignal.timeout(60_000) })
            if (r.ok) full.push(saveMedia(Buffer.from(await r.arrayBuffer()), f.content_type, f.url))
          } catch (e) {
            console.warn('下载工具图片失败', f.url, e)
          }
        }
        call.images = full.length ? full : inline
        // 非图片 / 视频的文件（Spark 侧随结果带回的产物，如沙箱 /work 里的报表）：≤ 10 MB 的存到浏览器下载目录，结果里写「已取回」
        const fetched: string[] = []
        for (const f of call.files ?? []) {
          if (!f.url || f.content_type?.startsWith('image/') || f.content_type?.startsWith('video/')) continue
          const limit = 10 * 1024 * 1024
          if ((f.size ?? 0) > limit) {
            fetched.push(`${f.name || f.url} 超过 10 MB，没有自动取回（${f.url}）`)
            continue
          }
          try {
            const r = await fetch(f.url, { signal: AbortSignal.timeout(120_000) })
            if (!r.ok) throw new Error(`HTTP ${r.status}`)
            const buf = Buffer.from(await r.arrayBuffer())
            if (buf.length > limit) {
              fetched.push(`${f.name || f.url} 超过 10 MB，没有自动取回`)
              continue
            }
            const file = uniquePath(downloadDir(), f.name || decodeURIComponent(new URL(f.url).pathname.split('/').pop() || '') || 'file')
            writeBinFile(file, buf)
            fetched.push(`已取回：${file}（${buf.length < 1024 * 1024 ? `${(buf.length / 1024).toFixed(1)} KB` : `${(buf.length / 1024 / 1024).toFixed(1)} MB`}）`)
          } catch (e: any) {
            fetched.push(`取回 ${f.name || f.url} 失败：${String(e?.message ?? e).slice(0, 200)}`)
          }
        }
        // playwright MCP 的截图等也走这里
        for (const im of outcome.images) producedImages.push({ ...im, tool: call.name })
        let resultText = outcome.text || '(工具没有返回文字)'
        if (fetched.length) resultText += `\n${fetched.join('\n')}`
        if (resultText.length > 60_000) resultText = resultText.slice(0, 60_000) + `\n…（结果过长，已截断 ${resultText.length - 60_000} 字）`
        call.result = resultText
        if (/^doc_(write|append|replace)$/.test(call.name) && !outcome.isError) docTouched = true
        if (/^memory_(save|update)$/.test(call.name) && /^\[记忆\] 已(保存|更新)/.test(resultText)) memDone = true
        push(true)
        const toolMsg: ChatMessage = { id: randomUUID(), role: 'tool', content: resultText, toolCallId: call.id, name: call.name, createdAt: Date.now() }
        s.messages.push(toolMsg)
      }
      // 刹车：同一工具连续多次没进展（失败 / 页面无变化 / 参数和上次相同）才提醒；每次都在做不同的事且成功的不算
      let nudge = ''
      let stuckTool = ''
      for (const call of assistant.toolCalls) {
        const st = stale.get(call.name) ?? { n: 0, lastArgs: '' }
        const bm = callMeta.get(call.id)
        const argsNow = call.arguments || ''
        const sameArgs = st.lastArgs !== '' && st.lastArgs === argsNow && (!bm?.page || bm.page === st.lastPage)
        const unproductive = call.status === 'error' || bm?.changed === false || sameArgs
        st.n = unproductive ? st.n + 1 : 0
        st.lastArgs = argsNow
        if (bm?.page) st.lastPage = bm.page
        stale.set(call.name, st)
        if (st.n === 6 || st.n === 10) {
          nudge = `（系统：工具 ${call.name} 已经连续 ${st.n} 次没有进展（失败、页面没有变化、或参数和上一次一样）。请停止重复尝试：根据已经拿到的信息直接回答，或换一种工具 / 方法，或如实告诉用户卡在哪里。）`
          if (st.n === 6) stuckTool = call.name
        }
      }
      if (nudge) s.messages.push({ id: randomUUID(), role: 'user', hidden: true, content: nudge, createdAt: Date.now() })
      if (stuckTool && !stuckNoted) {
        stuckNoted = true
        s.messages.push({ id: randomUUID(), role: 'assistant', uiNote: true, content: `⚠️ 我在「${stuckTool}」这一步反复试了好几次，可能卡住了——我再换个方法试试，还不行就停下来告诉你卡在哪，你也可以手动搭把手。`, createdAt: Date.now() })
      }
      // 同一个元素点了 3 次页面都没变：提醒模型别再点（browser_click 对它的调用从此直接拒绝）
      if (stuckTarget) {
        const label = stuckTarget.replace(/^(el|ref|text|selector|key):/, '')
        agentLog.log(logName, `刹车：元素「${label}」已点 3 次页面无变化，后续 browser_click 拒绝`)
        s.messages.push({ id: randomUUID(), role: 'user', hidden: true, content: `（系统：元素「${label}」在这一轮已经被点击类工具点了 3 次，页面都没有变化。不要再点它了，browser_click 对它的调用会被直接拒绝。换方法：browser_hover 它的父菜单再 browser_snapshot 看展开的项、点别的元素、用 browser_requests 看页面调了什么接口；或如实告诉用户这个元素点不动、让用户手动点一下。）`, createdAt: Date.now() })
        if (!stuckNoted) {
          stuckNoted = true
          s.messages.push({ id: randomUUID(), role: 'assistant', uiNote: true, content: `⚠️ 「${label}」我点了 3 次页面都没变化，不再点它了——我换个方法试试，还不行就告诉你卡在哪，你也可以手动点一下搭把手。`, createdAt: Date.now() })
        }
      }
      // 同样的调用被拒绝 3 次了：模型在原地打转，这一轮停下
      if (dupStopNow && !stuckStop) {
        stuckStop = true
        agentLog.log(logName, `本轮已拒绝 ${dupRejected} 次完全相同的重复调用，停下`)
        s.messages.push({ id: randomUUID(), role: 'assistant', uiNote: true, content: `⏸ 我反复发出完全相同的工具请求（同样的参数读同样的内容），已经被拦下 ${dupRejected} 次，看起来是在原地打转，先停下来。告诉我下一步该怎么做，或回复「继续」我换个思路接着来。`, createdAt: Date.now() })
      }
      // 连续 5 步页面（URL + 可见文字）都没变、且这几步里没有"有产出"的调用（写文件、http_request、run_code 等）：这一轮停下，交还给用户。
      // 任何浏览器工具（含只读的抓包）调用后都比对指纹；有产出的调用把计数清零；两者都没有的步骤不计也不清
      const productive = assistant.toolCalls.some((c) => PRODUCTIVE_TOOLS.test(c.name) && c.status === 'done')
      if (productive) samePageSteps = 0
      else if (roundPage !== undefined) {
        samePageSteps = roundPage === lastPageFp ? samePageSteps + 1 : 0
        lastPageFp = roundPage
        if (samePageSteps >= 5) {
          stuckStop = true
          agentLog.log(logName, `连续 ${samePageSteps} 步页面没有变化，停下`)
          s.messages.push({ id: randomUUID(), role: 'assistant', uiNote: true, content: `⏸ 连续 ${samePageSteps} 步浏览器页面的网址和可见文字都没有变化，看起来是卡住了，先停下来。你可以在右侧浏览器里手动操作一下（比如点开那个菜单），或告诉我换什么方法；回复「继续」我接着做。`, createdAt: Date.now() })
        }
      }
      // 工具产生的图片：作为一条隐藏的用户消息回灌给模型（OpenAI 的 tool 消息不能带图）
      if (producedImages.length) {
        const refs = producedImages.slice(0, 4).map((im) => saveMedia(Buffer.from(im.data, 'base64'), im.mime))
        const hidden: ChatMessage = {
          id: randomUUID(),
          role: 'user',
          hidden: true,
          content: `（系统：以下是工具 ${[...new Set(producedImages.map((p) => p.tool))].join('、')} 刚返回的${producedImages.some((p) => p.mime.startsWith('video/')) ? '视频' : '图片'}，用户已经在界面上看到了，你可以据此继续回答。）`,
          images: refs,
          createdAt: Date.now()
        }
        s.messages.push(hidden)
      }
      saveSession(s)
      emit({ type: 'session', sessionId, session: s })
      await syncImages(s).catch(() => undefined)
      if (stuckStop) break
    }
    // 跑满本轮工具步数上限就停了：明确告诉用户为什么停、怎么继续（否则它默默停下，用户不知道要不要继续）。
    // 模型请求出错停下的不算：那是服务的问题，提示用户去查服务，而不是让用户点「继续」再排一个请求
    if (!ac.signal.aborted && !stuckStop && !requestFailed) {
      const lastA = [...s.messages].reverse().find((m) => m.role === 'assistant')
      if (lastA && (lastA.toolCalls?.length ?? 0) > 0) {
        agentLog.log(logName, `到了步数上限 ${settings.maxToolRounds}，停下`)
        s.messages.push({ id: randomUUID(), role: 'assistant', uiNote: true, content: `⏸ 本轮工具步数用到上限（${settings.maxToolRounds} 步）就先停了，任务可能还没做完——回复「继续」我接着做；想让它一口气走更多步，可在 设置 → 模型与参数 把"每轮最多工具循环次数"调大。`, createdAt: Date.now() })
      }
    }
  } catch (e: any) {
    agentLog.log(logName, `本轮异常中断：${String(e?.stack ?? e).slice(0, 500)}`)
    throw e
  } finally {
    agentLog.log(logName, `== 本轮结束${ac.signal.aborted ? '（用户停止）' : ''}，用时 ${((Date.now() - turnStarted) / 1000).toFixed(0)}s`)
    running.delete(sessionId)
    saveSession(s)
    emit({ type: 'session', sessionId, session: s })
    emit({ type: 'turn-end', sessionId })
    if (!ac.signal.aborted) notifyDone(s, turnStarted)
    if (!ac.signal.aborted) maybeReflect(s, turnUserId, model, correction, memDone)
  }
}

/**
 * 一轮结束后：工具报错、用户否定了上一次的结果、或用户提了长期要求而模型没记下来，
 * 就在后台复盘一次，候选教训进"待确认记忆"（用户确认才入库）。模型本轮已经自己记过的纠正不再复盘。
 */
function maybeReflect(s: Session, turnUserId: string, model: string, correction: memory.Correction | null, memDone: boolean): void {
  if (!getSettings().memoryReflect) return
  const i = s.messages.findIndex((m) => m.id === turnUserId)
  if (i < 0) return
  const turn = s.messages.slice(i)
  const failed = turn.flatMap((m) => m.toolCalls ?? []).filter((t) => t.status === 'error')
  const negated = correction?.kind === 'negation'
  const missed = !!correction && (negated || correction.longTerm) && !memDone
  if (!failed.length && !missed) return
  const lines: string[] = []
  if (negated) {
    // 被否定的那次：上一条可见的用户消息和它的最终回复
    let prevReply = ''
    let prevUser = ''
    for (let j = i - 1; j >= 0; j--) {
      const m = s.messages[j]
      if (m.hidden) continue
      if (m.role === 'assistant' && !prevReply && m.content.trim()) prevReply = m.content
      if (m.role === 'user') {
        prevUser = m.content
        break
      }
    }
    if (prevUser) lines.push(`用户上一次的要求：${prevUser.slice(0, 1500)}`)
    if (prevReply) lines.push(`助手上一次的回答：${prevReply.slice(0, 2000)}`)
  }
  for (const m of turn) {
    if (m.role === 'user' && !m.hidden) lines.push(`用户：${m.content.slice(0, 2000)}`)
    else if (m.role === 'assistant') {
      for (const t of m.toolCalls ?? []) lines.push(`助手调用工具 ${t.name}(${t.arguments.slice(0, 300)}) → ${t.status === 'error' ? '报错' : '成功'}：${(t.result ?? '').slice(0, t.status === 'error' ? 600 : 200)}`)
      if (m.content.trim()) lines.push(`助手：${m.content.slice(0, 1500)}`)
    }
  }
  const why = [missed ? (negated ? `用户否定了上一次的结果（"${correction!.phrase}"）` : `用户提了长期要求（"${correction!.phrase}"），助手没有记下来`) : '', failed.length ? `${failed.length} 次工具调用报错（${[...new Set(failed.map((t) => t.name))].join('、')}）` : ''].filter(Boolean).join('；')
  memory.reflect({ sessionId: s.id, model, why, transcript: lines.join('\n') }).catch((e) => console.warn('记忆复盘失败', e))
}

function mergeToolCall(map: Map<number, ToolCallRecord>, tc: OpenAIToolCallDelta): void {
  const idx = tc.index ?? 0
  let rec = map.get(idx)
  if (!rec) {
    rec = { id: tc.id || `call_${idx}_${Date.now()}`, name: tc.function?.name ?? '', arguments: '', status: 'pending', statusLines: [] }
    map.set(idx, rec)
  }
  if (tc.id) rec.id = tc.id
  if (tc.function?.name) rec.name = rec.name && rec.name !== tc.function.name ? rec.name + tc.function.name : tc.function.name
  if (tc.function?.arguments) rec.arguments += tc.function.arguments
}

/**
 * GLM 的工具调用格式 <tool_call>名字<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>：
 * 开着思考时它偶尔把调用写进思考段，vLLM 的解析器就认不出来，表现为"想一会就停了"。这里照格式捞出来。
 */
function toolCallsFromText(text: string, names: Set<string>): ToolCallRecord[] {
  const out: ToolCallRecord[] = []
  const re = /<tool_call>\s*([A-Za-z0-9_.-]+)\s*([\s\S]*?)<\/tool_call>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (!names.has(m[1])) continue
    const args: Record<string, unknown> = {}
    const kv = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g
    let a: RegExpExecArray | null
    while ((a = kv.exec(m[2]))) {
      const v = a[2]
      let val: unknown = v
      if (/^\s*([[{]|-?\d|true\b|false\b|null\b)/.test(v)) {
        try {
          val = JSON.parse(v)
        } catch {
          /* 当字符串 */
        }
      }
      args[a[1].trim()] = val
    }
    out.push({ id: `call_think_${Date.now()}_${out.length}`, name: m[1], arguments: JSON.stringify(args), status: 'pending', statusLines: [] })
  }
  return out
}

function splitInlineThink(m: ChatMessage): void {
  if (!m.content.includes('<think>')) return
  const re = /<think>([\s\S]*?)<\/think>/g
  let thought = ''
  m.content = m.content.replace(re, (_, t) => {
    thought += t
    return ''
  })
  if (thought.trim()) m.reasoning = (m.reasoning ?? '') + thought
  m.content = m.content.replace(/^\s*<think>[\s\S]*$/, '').trimStart()
}
