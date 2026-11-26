/** 主进程与渲染层共用的类型定义。 */

export interface MediaRef {
  /** 内容 sha1，也是媒体文件名的主体 */
  sha1: string
  mime: string
  /** 本机媒体目录里的文件名（通过 luna-media:// 协议显示） */
  file: string
  /** 远端（MCP 服务）的 URL，可选 */
  url?: string
}

export interface ToolFile {
  id: string
  name: string
  url: string
  content_type: string
  size?: number
}

export interface ToolCallRecord {
  id: string
  name: string
  /** 原始 JSON 字符串（流式拼接） */
  arguments: string
  status: 'pending' | 'running' | 'done' | 'error'
  /** 工具上报的进度 / 状态行 */
  statusLines: string[]
  /** 工具返回给模型的文本 */
  result?: string
  images?: MediaRef[]
  files?: ToolFile[]
  embeds?: string[]
  seconds?: number
  server?: string
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string
  /** 思考段（vLLM reasoning_content） */
  reasoning?: string
  /** 用户附图（也可能是短视频，按 mime 区分） */
  images?: MediaRef[]
  toolCalls?: ToolCallRecord[]
  /** role=tool 时对应的调用 id */
  toolCallId?: string
  name?: string
  createdAt: number
  streaming?: boolean
  error?: string
  /** 仅为给模型看的消息（如工具回传的图片），界面上不显示 */
  hidden?: boolean
  /** 本条消息生成时的用量 */
  usage?: { prompt_tokens?: number; completion_tokens?: number }
  /** 文本附件（txt / pdf / docx 等抽出的文字） */
  attachments?: Attachment[]
  /** 上下文压缩产生的摘要消息（替代了更早的 N 条） */
  compacted?: number
  /** 本轮开始时贴在这条用户消息后面、只给模型看的信息（文稿、上下文、相关记忆）；存下来是为了以后每次原样重发，前缀缓存才对得上 */
  turnNote?: string
  /** 发这条消息时输入框的联网开关：on = 联网，deep = 深度搜索（要求写在 turnNote 里，重新生成时也带上） */
  searchMode?: 'on' | 'deep'
  /** Venus 自己贴给用户看的提示（"卡住了""到步数上限了""没有输出"），不发给模型：免得它以为是自己说的、跟着学着停 */
  uiNote?: boolean
}

export interface Attachment {
  name: string
  chars: number
  text: string
}

export interface Session {
  id: string
  title: string
  createdAt: number
  /** 用户对文稿的字数要求（从用户消息里识别），不够时自动续写 */
  docTarget?: { min: number; max?: number; from: string; setAt: number }
  updatedAt: number
  messages: ChatMessage[]
  model?: string
  thinking?: boolean
  /** 画布：本会话的文稿（模型用 doc_* 工具写 / 改，用户可在右侧直接编辑）；是文稿库里某篇的工作副本 */
  doc?: SessionDoc
  /** 文稿库里对应的那篇（docs.json 的 id） */
  docId?: string
}

/** 文稿库条目：文稿存成 md 文件，跨会话可打开 */
export interface DocMeta {
  id: string
  title: string
  /** md 文件的完整路径 */
  path: string
  updatedAt: number
  chars: number
  /** 最近一次在哪个会话里改的 */
  lastSession?: string
}

export interface SessionDoc {
  title: string
  content: string
  updatedAt: number
  /** 修改记录（最近 20 次），便于撤销 */
  history?: { content: string; at: number; by: 'model' | 'user' }[]
}

export interface SessionSummary {
  id: string
  title: string
  createdAt: number
  updatedAt: number
}

export interface McpServerConfig {
  name: string
  url: string
  enabled: boolean
}

export interface Settings {
  apiBase: string
  apiKey: string
  model: string
  mcpServers: McpServerConfig[]
  proxy: string
  proxyBypass: string
  theme: 'system' | 'light' | 'dark'
  thinking: boolean
  reasoningEffort: 'low' | 'medium' | 'high'
  systemPrompt: string
  maxTokens: number
  temperature: number
  /** 一轮对话里最多执行多少次工具调用循环 */
  maxToolRounds: number
  /** 模型流式请求超过这么多秒没收到任何字节就中断并报错（vLLM 卡住 / 重启时不至于挂死）；默认 180 */
  llmIdleSeconds: number
  /** spark-b 可见浏览器的 noVNC 页面（浏览器面板菜单里"打开 Spark 远程画面"） */
  remoteBrowserUrl: string
  /** 左下角显示名 */
  userName: string
  /** 头像（媒体目录里的文件），空 = 用应用图标 */
  avatar: MediaRef | null
  /** 头像显示尺寸（像素） */
  avatarSize: number
  /** 旧版记忆字符串：0.2.7 起启动时迁移成记忆文件（userData/luna/memory/*.md）后清空，不再使用 */
  memory: string
  /** 一轮里工具报错或用户否定结果后，后台让模型复盘生成"待确认记忆" */
  memoryReflect: boolean
  /** 每轮按相关性注入的记忆正文条数（1~5） */
  memoryInject: number
  /** 知识库：本机的文本文件，模型通过内置工具 knowledge_search 检索 */
  knowledgeFiles: KnowledgeFile[]
  /** Skill：输入框里打 / 选择，展开成提示词模板 */
  skills: Skill[]
  /** 自动化：定时在新会话里发送提示词 */
  automations: Automation[]
  /** 接口回归（api_check all）每天几点自动跑，HH:MM；空 = 不跑 */
  apiCheckDaily: string
  /** 上次自动跑的时间 */
  apiCheckLastRun?: number
  top_p: number
  /** 对话请求的 presence_penalty（0 = 不传） */
  presence_penalty: number
  /** 内置本机文件工具允许访问的根目录 */
  localRoots: string[]
  /** 内嵌浏览器 cookie 保留策略：forever = 一直保留（默认）；quit = 退出即清，下次启动无登录态 */
  keepCookies: 'forever' | 'quit'
  /** mitmproxy 流量来源：流文件 / HAR 的本机路径，或 mitmweb 地址（http://host:8081）；mitm_import 不带参数时用它。只用于用户自己的设备 */
  mitmSource: string
  /** 内嵌浏览器书签（常用站点）；folder = 所属文件夹名（空 = 顶层） */
  bookmarks: { title: string; url: string; folder?: string }[]
  /** 书签文件夹名列表 */
  bookmarkFolders: string[]
  /** 聊天区字体缩放（1 = 默认） */
  chatFontScale: number
  /** 置顶的会话 id（侧栏排最前） */
  pinnedSessions: string[]
  /** 会话项目（分组）名称列表 */
  projects: string[]
  /** 会话 id → 所属项目名 */
  sessionProject: Record<string, string>
  /** 终端面板用的 shell */
  shell: 'powershell' | 'cmd' | 'bash'
  /** claude_code 工具：claude.exe 路径，空 = 自动找桌面版 Claude 自带的（%APPDATA%/Claude/claude-code/<版本>/claude.exe） */
  claudeCodeExe: string
  /** claude_code 工具：Claude Code 不经确认就能执行的工具（它的 allowedTools 写法，如 Bash(git:*)）；文件编辑一律自动放行 */
  claudeCodeAllow: string[]
  /** 不交给模型的 MCP 工具名（与本机内置工具重复、或依赖 Open WebUI 页面的） */
  hiddenTools: string[]
  /** 语音识别接口（OpenAI 兼容 /v1/audio/transcriptions），空 = 未配置 */
  sttUrl: string
  /** 朗读接口（OpenAI 兼容 /v1/audio/speech），空 = 用系统语音 */
  ttsUrl: string
  ttsVoice: string
  /** 上一轮 prompt_tokens 超过这个值就压缩早前对话 */
  compactThreshold: number
  /** 压缩时保留最近几条用户消息及其回复 */
  compactKeep: number
  /** 发请求前，距当前超过这么多步的工具结果 / 大文本参数 / 回灌图片换成一行摘要（不改落盘记录）；默认 6 */
  toolResultKeepSteps: number
  /** 回复做完时在桌面右下角弹通知（Venus 窗口不在最前面时） */
  notifyOnDone: boolean
  /** 账户功能：启用后启动时必须登录（账户服务 = Spark A 的 luna-mcp /auth） */
  authEnabled: boolean
  /** 账户服务地址，空 = 用 spark MCP 的主机 */
  authUrl: string
  authToken: string
  authUser: AuthUser | null
  /** Spark 模式切换接口（modeapi）及其令牌（~/tp2/modeapi.token） */
  sparkModeUrl: string
  sparkModeToken: string
  /** 工具执行的确认方式 */
  permissionMode: PermissionMode
  /** 本机 ComfyUI 地址（空 = 不启用本机生图工具） */
  localComfyUrl: string
  /** 写长文时附加的写作要求（去 AI 腔等），空 = 内置规则 */
  writingStyle: string
  /** 文稿保存目录，空 = 文档\Venus\文稿 */
  docsDir: string
  /** 内嵌浏览器里网页触发的下载自动存到这里（不弹另存为）；空 = userData/luna/downloads */
  downloadDir: string
  /** Civitai API token（LoRA 安装下载要登录的模型时用；也可以在内嵌浏览器里登录 civitai.com） */
  civitaiToken: string
  /** 本机 ComfyUI 的 loras 目录（LoRA 安装放到"这台电脑"时用），不存在就不往本机装 */
  localLoraDir: string
}

/** auto = 自动（只有沙箱危险代码会问）；manual = 每个工具都问；safe = 只问会改变外界的工具；plan = 先出计划不执行；bypass = 全部不问 */
export type PermissionMode = 'auto' | 'manual' | 'safe' | 'plan' | 'bypass'

export interface UpdateState {
  current: string
  latest: string
  minVersion: string
  mustUpdate: boolean
  available: boolean
  downloading: boolean
  percent: number
  downloaded: boolean
  error?: string
  feed: string
}

export interface AuthUser {
  username: string
  display: string
  role: 'superadmin' | 'admin' | 'user'
  enabled: boolean
  created?: number
  last_login?: number
}

/** 记忆类型：user = 关于用户；feedback = 用户的纠正 / 要求；project = 进行中的事；reference = 外部资源指引 */
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference'

/** 一条记忆的可编辑内容 */
export interface MemoryDraft {
  name: string
  description: string
  type: MemoryType
  /** 正文（规则 / 事实本身） */
  body: string
  /** 原因（feedback / project 必填） */
  why?: string
  /** 以后怎么用（feedback / project 必填） */
  how?: string
}

/** 记忆库里的一条（userData/luna/memory/<文件>.md） */
export interface MemoryItem extends MemoryDraft {
  file: string
  updatedAt: number
  /** 来源：model = 模型写的；user = 设置页；reflect = 复盘后用户确认；migrate = 旧记忆迁移 */
  source?: string
}

/** 失败复盘生成的候选教训，用户确认后才入库 */
export interface PendingMemory extends MemoryDraft {
  id: string
  /** 为什么会生成它（工具报错 / 用户否定） */
  reason: string
  sessionId?: string
  createdAt: number
}

/** "整理记忆"的一步操作（模型提出，用户勾选后执行） */
export type ConsolidateAction =
  | { op: 'merge'; names: string[]; into: MemoryDraft; reason: string }
  | { op: 'delete'; name: string; reason: string }
  | { op: 'update'; name: string; patch: Partial<MemoryDraft>; reason: string }

export interface KnowledgeFile {
  path: string
  enabled: boolean
}

export interface Skill {
  name: string
  description: string
  prompt: string
}

export interface Automation {
  id: string
  name: string
  prompt: string
  /** daily = 每天 time（HH:MM）；interval = 每 minutes 分钟 */
  type: 'daily' | 'interval'
  time: string
  minutes: number
  enabled: boolean
  lastRun?: number
}

/** 预置的 Skill（旧设置启动时每个只补一次，用户删掉后不再加回） */
export const SEED_SKILLS: Skill[] = [
  {
    name: '网页接口',
    description: '逆向 / 调用 / 持续更新网站接口：用 browser_* + http_request + api_save 摸清接口、存成工具、接口变了再自己更新',
    prompt:
      '帮我逆向、调用并持续维护网站接口。只在下面这些我自己的站点上操作，别的域名不要碰（这几行我会自己维护）：\n' +
      '我的站点：（在这里列出你自己的域名，例如 shop.example.com、api.example.com、localhost:3000；多个就多写几行）\n\n' +
      '逆向一个接口的步骤（适用于任何站点、任何数据，不只图片）：\n' +
      '1. browser_open 打开目标页并登录（登录态自动带上，不用填 Cookie）\n' +
      '2. browser_requests 看页面调了哪些接口（方法、URL、状态、类型）\n' +
      '3. browser_request_detail 看目标接口的全部细节：请求头（有没有签名 / token / 时间戳）、完整请求体、响应头、响应体。看不懂参数怎么来的，就用 http_request GET 页面引用的 .js 看源码，或 browser_eval 在页面里读变量 / 调它的函数\n' +
      '4. http_request 把这个接口单独发出来复现，核对拿到的结果；需要的话带 headers / body\n' +
      '5. 确认后 api_save 存成 api_<名字>：URL、query、headers、body 里所有可变的部分（包括域名、翻页、ID、关键字、签名参数等）都写成 {参数名}，并给默认值，这样它能用于不同参数、不同场景，而不是写死某一次调用\n\n' +
      '持续更新（接口会变）：调用某个 api_<名字> 时如果报错或返回跟以前不一样，说明站点改了（换了地址 / 参数 / 要新的签名）。这时别硬试——先 api_read 看当前定义，再回到第 1~4 步看现在它怎么传，弄清变化后用 api_save 覆盖同名更新（旧版自动备份）。隔一阵子想主动体检，也可以把常用的几个 api_ 各调一次看看还通不通。\n\n' +
      '目标：（说清楚你要做什么，例如：摸清"我的订单列表"接口存成工具 / 检查并更新 api_xxx / 看看这个页面的搜索是怎么签名的）\n'
  },
  {
    name: 'JS 逆向解混淆',
    description: '看懂一段混淆 / 加密的 JS（通常是请求签名 / 加密参数的逻辑）：能静态读就格式化读，读不动就动态调用 / 挂钩截获',
    prompt:
      '帮我弄清这个站某个请求的参数 / 签名是怎么算出来的（只在我自己的站上做）。混淆强度不同，办法不同，别死磕源码：\n\n' +
      '先定位：browser_requests 找到目标请求，browser_request_detail 看它带了哪些可疑参数 / 头（sign、token、timestamp、加密的 body）；js_endpoints 从页面 JS 里找相关文件。\n\n' +
      'A. 轻度混淆 / 压缩（变量改短、去空格）：用 js_beautify 把那段 JS 格式化后读逻辑，顺着可疑参数名往回找它是哪个函数算的。\n\n' +
      'B. 强混淆（_0x 字符串数组、控制流平坦化、jsvmp 虚拟机）：静态基本读不动，改走动态——代码再混淆，运行时也得算出真东西：\n' +
      '  1. 直接调它的函数：如果能定位到签名函数（哪怕名字是 _0xabc），用 browser_eval 在页面里直接 `window.xxx(参数)` 调用，拿它的返回值；\n' +
      '  2. 挂钩截获：用 browser_eval 注入 hook，把真实入参和产物打出来再操作页面触发一次请求，例如包一层 fetch / XMLHttpRequest.send / JSON.stringify / btoa / crypto.subtle，记录调用参数（把结果存到 window.__cap 里，再 browser_eval 读出来）；\n' +
      '  3. 断点/搜索：实在要读源码，在格式化后的代码里搜 sign / encrypt / token / CryptoJS / AES / md5 这些字眼定位算法。\n\n' +
      '弄清算法后：用 http_request（或存成 api_）按同样方式把参数算出来复现；算法在页面里才跑得出来的，就每次用 browser_eval 现算再带上。\n\n' +
      '提醒：这些只对你自己的站 / 学习用；js_beautify 只还原排版、改不了被加密的变量名，所以强混淆优先用动态办法。\n\n' +
      '目标：（例如：搞清楚 /api/search 的 X-Sign 头怎么来的 / 这个登录密码是不是前端加密了、怎么加密的）\n'
  },
  {
    name: '网页自助操作',
    description: '让它自己在内置浏览器里把一套网页操作走完（进菜单、填表、提交）——重点是用对 hover 和 wait，别盲点',
    prompt:
      '在内置浏览器里把下面这件事自己走完（我尽量不手点）。务必按这套稳的打法，别盲冲：\n\n' +
      '1. 每一步先 browser_snapshot 看当前页有哪些可点元素（带编号 ref），再动作。窗口窄 / 侧边栏或按钮被折叠藏起来（如找不到"下载中心"）时，先 browser_viewport("wide") 让页面按宽屏(1600)渲染、折叠项展开，再 snapshot——不用把窗口铺开。\n' +
      '2. 侧边栏 / 下拉的二级菜单（某 ERP等 Element-UI 很常见）是**悬停才展开**的：想进"工具→下载中心"这种，先 browser_hover 父级（text 填"工具"），再 browser_snapshot 看展开的子项，再 browser_click 点"下载中心"。直接 click 父级通常点不出子菜单。\n' +
      '3. 点完按钮 / 切了页面，内容是异步加载的：用 browser_wait_for（text 填你要等的字，如"创建报告""全部指标"）等它出现，再继续，别立刻 snapshot 导致找不到。\n' +
      '4. 填表：下拉选项同样可能要先 browser_click 展开、browser_wait_for 选项出现、再 browser_click 选项；勾选框 / 单选用 browser_click。每填一项后 snapshot 确认选中了再下一步。\n' +
      '5. 卡住超过两三次就换招：browser_eval 读 DOM 找准元素（如 document.querySelectorAll 找含某文字的菜单项），或滚动 browser_scroll 让它进视口；真的过不去再告诉我卡在哪一步。\n' +
      '6. 全程在内置浏览器做；需要登录的站如果没登录，先提示我登录。\n\n' +
      '要做的事：（说清楚从哪进、要点哪些、填什么、最后提交什么。例如：进广告系统→下载中心→创建报告，选全部店铺、SP+SB+SD、广告报告、每日明细、全部指标、日期 10-21，提交）\n'
  }
]

export const DEFAULT_SETTINGS: Settings = {
  apiBase: 'http://10.0.0.11:8000/v1',
  apiKey: 'local-vllm',
  model: '',
  mcpServers: [
    { name: 'spark', url: 'http://10.0.0.11:8800/mcp', enabled: true },
    { name: 'playwright', url: 'http://10.0.0.11:8931/mcp', enabled: true }
  ],
  proxy: '10.0.0.11:7890',
  proxyBypass: 'localhost;127.0.0.1;192.168.*;10.*;<local>',
  theme: 'system',
  thinking: true,
  reasoningEffort: 'low',
  systemPrompt: '你是 Venus，一个运行在用户本地的中文 AI 助手。回答用中文（代码、命令、路径、专有名词保持原样）。需要时调用工具完成任务；工具返回的结果要如实转述，不要编造。',
  maxTokens: 12000,
  temperature: 0.7,
  maxToolRounds: 40,
  llmIdleSeconds: 180,
  userName: 'Luna',
  avatar: null,
  avatarSize: 28,
  memory: '',
  memoryReflect: true,
  memoryInject: 4,
  knowledgeFiles: [],
  skills: [
    { name: '总结', description: '总结一段文字的要点', prompt: '请把下面的内容总结成不超过 5 条要点，用中文：\n\n' },
    { name: '翻译', description: '中英互译', prompt: '把下面的内容翻译成对应的另一种语言（中→英 / 英→中），只输出译文：\n\n' },
    { name: '审代码', description: '审查代码问题', prompt: '审查下面的代码：指出 bug、边界情况和可读性问题，给出修改建议，用中文：\n\n' },
    ...SEED_SKILLS
  ],
  automations: [],
  apiCheckDaily: '',
  top_p: 0.9,
  presence_penalty: 0,
  localRoots: ['D:\\'],
  keepCookies: 'forever',
  mitmSource: '',
  bookmarks: [],
  bookmarkFolders: [],
  chatFontScale: 1,
  pinnedSessions: [],
  projects: [],
  sessionProject: {},
  shell: 'powershell',
  claudeCodeExe: '',
  claudeCodeAllow: ['Bash(git:*)', 'Bash(mvn:*)', 'Bash(gradle:*)', 'Bash(gradlew:*)', 'Bash(npm:*)', 'Bash(npx:*)', 'Bash(node:*)', 'Bash(python:*)', 'Bash(pip:*)', 'Bash(java:*)', 'Bash(javac:*)', 'Bash(ls:*)', 'Bash(dir:*)', 'Bash(cat:*)', 'Bash(type:*)', 'Bash(find:*)', 'Bash(grep:*)', 'Bash(rg:*)', 'Bash(tree:*)'],
  // spark-b 浏览器抽屉相关工具和 spark-agent 文件中继工具：桌面端有本机实现，默认隐藏
  hiddenTools: ['read_current_page', 'show_browser_window', 'set_browser_control', 'open_login_page', 'save_login', 'clear_login', 'list_computers', 'list_directory', 'search_files', 'read_file', 'file_info'],
  sttUrl: 'http://10.0.0.11:8890/v1/audio/transcriptions',
  ttsUrl: 'http://10.0.0.11:8880/v1/audio/speech',
  ttsVoice: '',
  compactThreshold: 90000,
  compactKeep: 4,
  toolResultKeepSteps: 6,
  notifyOnDone: true,
  authEnabled: true,
  authUrl: '',
  authToken: '',
  authUser: null,
  sparkModeUrl: 'http://10.0.0.11:6084',
  sparkModeToken: '',
  permissionMode: 'auto',
  localComfyUrl: 'http://127.0.0.1:8188',
  writingStyle: '',
  docsDir: '',
  downloadDir: '',
  civitaiToken: '',
  localLoraDir: 'D:\\VenusAI\\models\\loras',
  remoteBrowserUrl: 'http://10.0.0.11:6080/novnc/vnc.html?autoconnect=1&reconnect=1&reconnect_delay=2000&resize=scale&show_dot=1&path=novnc/websockify&view_only=0'
}

export interface ToolInfo {
  name: string
  description: string
  server: string
  inputSchema: unknown
}

export interface McpStatus {
  name: string
  url: string
  connected: boolean
  error?: string
  tools: number
}

export interface BrowserTabState {
  id: string
  title: string
  url: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
}

export interface BrowserState {
  tabs: BrowserTabState[]
  activeId: string | null
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** 主进程 → 渲染层的 Agent 事件 */
export type AgentEvent =
  | { type: 'message'; sessionId: string; message: ChatMessage }
  | { type: 'session'; sessionId: string; session: Session }
  | { type: 'turn-end'; sessionId: string }
  | { type: 'open-session'; sessionId: string }
  | { type: 'error'; sessionId: string; error: string }

export interface ConfirmRequest {
  id: string
  message: string
  title?: string
  /** 完整代码 / 大段正文：渲染层放可滚动高亮区整段显示，不省略 */
  code?: ConfirmCode
}

export interface ConfirmCode {
  lang: string
  text: string
  /** 来自哪个参数（code / content / body…） */
  label: string
}

export interface ImageAttachment {
  dataUrl: string
  mime: string
}
