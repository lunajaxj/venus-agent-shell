/** 渲染层全局状态（zustand）。 */
import { create } from 'zustand'
import type { Attachment, AuthUser, BrowserState, ChatMessage, ConfirmRequest, McpStatus, PendingMemory, Session, SessionSummary, Settings, ToolInfo, UpdateState } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/types'

export type SearchMode = 'off' | 'on' | 'deep'

function loadSearchMode(): SearchMode {
  try {
    const v = localStorage.getItem('venus.searchMode')
    if (v === 'on' || v === 'deep' || v === 'off') return v
  } catch {
    /* 读不了就用默认 */
  }
  return 'off'
}

export type PanelTab ='info' | 'doc' | 'browser' | 'artifact' | 'files' | 'terminal'
export type SettingsSection = 'appearance' | 'account' | 'model' | 'mcp' | 'memory' | 'knowledge' | 'skills' | 'automation' | 'local' | 'voice' | 'browser' | 'spark' | 'update' | 'search'

export interface Artifact {
  id: string
  title: string
  html: string
}

interface State {
  settings: Settings
  models: string[]
  sessions: SessionSummary[]
  current: Session | null
  running: boolean
  mcp: McpStatus[]
  browser: BrowserState
  panelOpen: boolean
  panelTab: PanelTab
  artifacts: Artifact[]
  artifactId: string | null
  settingsOpen: boolean
  settingsSection: SettingsSection
  confirm: ConfirmRequest | null
  sidebarCollapsed: boolean
  dark: boolean
  /** 截图标注：正在标注的图片 dataURL（null = 没在标注）；关闭标注窗口时置 null */
  annotate: string | null
  /** 标注完"发给模型"的图片，Composer 取走后清空 */
  pendingImage: { dataUrl: string; mime: string } | null
  /** 图片灯箱：点开的图片 src（null = 没开）；在页面中间预览，不进 Artifact */
  preview: string | null
  /** 全局 Artifacts 画廊是否打开 */
  galleryOpen: boolean

  init: () => Promise<void>
  refreshSessions: () => Promise<void>
  openSession: (id: string) => Promise<void>
  newSession: () => Promise<void>
  deleteSession: (id: string) => Promise<void>
  send: (text: string, images: { dataUrl: string; mime: string }[], attachments?: Attachment[]) => Promise<void>
  compact: () => Promise<string>
  exportSession: (id: string) => Promise<void>
  speak: (text: string) => Promise<void>
  stopSpeak: () => void
  speaking: boolean
  regenerate: () => Promise<void>
  deleteMessage: (messageId: string) => Promise<void>
  renameSession: (id: string, title: string) => Promise<void>
  /** 输入框的联网开关：off = 模型自己决定要不要搜；on = 每次先联网查证；deep = 多轮深度搜索 */
  searchMode: SearchMode
  setSearchMode: (m: SearchMode) => void
  tools: ToolInfo[]
  refreshTools: () => Promise<void>
  /** 账户：null = 未检查；enabled 且 user 为空 = 需要登录 */
  auth: { enabled: boolean; user: AuthUser | null; error?: string } | null
  refreshAuth: () => Promise<void>
  update: UpdateState | null
  /** 失败复盘生成、等用户确认的记忆 */
  pendingMemories: PendingMemory[]
  refreshPending: () => Promise<void>
  budget: { limit: number; threshold: number } | null
  stop: () => Promise<void>
  applyMessage: (sessionId: string, m: ChatMessage) => void
  applySession: (s: Session) => void
  setSettings: (patch: Partial<Settings>) => Promise<void>
  setPanel: (open: boolean, tab?: PanelTab) => void
  showArtifact: (title: string, html: string) => void
  closeArtifact: (id: string) => void
  setSettingsOpen: (v: boolean) => void
  openSettings: (section?: SettingsSection) => void
  answerConfirm: (ok: boolean | null) => void
  toggleSidebar: () => void
  applyTheme: () => Promise<void>
}

const autoOpened = new Set<string>()
/** 右侧面板状态按会话记忆：切换会话时各自恢复（写文稿的会话显示文稿、生图会话显示图片等） */
const panelBySession = new Map<string, { open: boolean; tab: PanelTab }>()
let currentAudio: HTMLAudioElement | null = null
/** Agent 浏览用的那个标签页 */
let agentTabId: string | null = null

export const useStore = create<State>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  models: [],
  sessions: [],
  current: null,
  running: false,
  mcp: [],
  browser: { tabs: [], activeId: null },
  panelOpen: false,
  panelTab: 'browser',
  artifacts: [],
  artifactId: null,
  annotate: null,
  pendingImage: null,
  preview: null,
  galleryOpen: false,
  settingsOpen: false,
  settingsSection: 'appearance',
  confirm: null,
  sidebarCollapsed: false,
  dark: false,
  searchMode: loadSearchMode(),
  setSearchMode: (m) => {
    try {
      localStorage.setItem('venus.searchMode', m)
    } catch {
      /* 存不了就只在本次运行里生效 */
    }
    set({ searchMode: m })
  },
  tools: [],
  speaking: false,
  auth: null,
  update: null,
  pendingMemories: [],
  budget: null,

  async init() {
    // React StrictMode 下 effect 会跑两次，避免重复初始化
    if ((window as any).__lunaInited) return
    ;(window as any).__lunaInited = true
    const settings = await window.luna.settings.get()
    set({ settings })
    window.luna.main.onError((m) => alert(`Venus 主进程出了一个异常（已记到运行日志，应用继续运行；设置 → 模型与参数 → 打开运行日志）：\n${m}`))
    await get().applyTheme()
    await get().refreshSessions()
    const list = get().sessions
    if (list.length) await get().openSession(list[0].id)
    else await get().newSession()
    // Spark 换模式后模型名会变（两个 DeepSeek、Qwen 单机…）：每分钟和窗口回到前台时重取一次，设置里的模型
    // 不在 Spark 当前的列表里就换成正在跑的那个（发请求时主进程的 resolveModel 本来也会换，这里是让界面上显示对）
    const syncModels = (): void => {
      window.luna.models.list().then((models) => {
        set({ models })
        const cur = get().settings.model
        if (models.length && (!cur || !models.includes(cur))) get().setSettings({ model: models[0] })
      }).catch(() => undefined)
    }
    syncModels()
    setInterval(syncModels, 60_000)
    window.addEventListener('focus', syncModels)
    window.luna.mcp.status().then((mcp) => set({ mcp }))
    get().refreshTools()
    get().refreshAuth()
    window.luna.update.state().then((update) => set({ update }))
    window.luna.update.onState((update) => set({ update }))
    window.luna.browser.state().then((browser) => set({ browser }))
    get().refreshPending()
    window.luna.memory.onChanged(() => get().refreshPending())

    window.luna.agent.onEvent((ev) => {
      if (ev.type === 'message') get().applyMessage(ev.sessionId, ev.message)
      else if (ev.type === 'session') get().applySession(ev.session)
      else if (ev.type === 'turn-end') {
        if (get().current?.id === ev.sessionId) set({ running: false })
        get().refreshSessions()
      } else if (ev.type === 'open-session') get().openSession(ev.sessionId)
      else if (ev.type === 'error') console.warn('agent error', ev.error)
    })
    window.luna.mcp.onStatus((mcp) => {
      set({ mcp })
      get().refreshTools()
    })
    window.luna.browser.onState((browser) => set({ browser }))
    window.luna.browser.onAnnotateDone(async ({ action, dataUrl }) => {
      if (action === 'send') set({ pendingImage: { dataUrl, mime: 'image/png' } })
      else if (action === 'save') {
        const a = document.createElement('a')
        a.href = dataUrl
        a.download = `venus-标注-${Date.now()}.png`
        a.click()
      } else if (action === 'copy') {
        try {
          const blob = await (await fetch(dataUrl)).blob()
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
        } catch {
          /* 剪贴板不可用 */
        }
      }
    })
    window.luna.confirm.onRequest((confirm) => set({ confirm }))
    window.luna.panel.onOpen((tab) => get().setPanel(true, tab as PanelTab))
    window.luna.automation.onStarted(() => get().refreshSessions())
    window.luna.theme.onChanged(() => get().applyTheme())
  },

  async refreshSessions() {
    set({ sessions: await window.luna.sessions.list() })
  },

  async openSession(id) {
    const s = await window.luna.sessions.get(id)
    if (!s) return
    // 存下当前会话的面板状态，再恢复目标会话的（各做各的）
    const prev = get().current?.id
    if (prev && prev !== id) panelBySession.set(prev, { open: get().panelOpen, tab: get().panelTab })
    const running = await window.luna.agent.running(id)
    window.luna.browser.setSession(id) // 每个会话各有各的浏览器标签
    const saved = panelBySession.get(id)
    const panel = saved ?? (s.doc ? { open: true, tab: 'doc' as PanelTab } : { open: false, tab: get().panelTab })
    set({ current: s, running, panelOpen: panel.open, panelTab: panel.tab })
    window.luna.agent.budget(s.model || get().settings.model).then((budget) => set({ budget })).catch(() => undefined)
  },

  async newSession() {
    const cur = get().current
    // 当前会话还是空的就直接复用——但要确认主进程里它还在：「清空所有会话」会把正停着的空会话也删掉，不查就会一直指向一个不存在的 id
    if (cur && cur.messages.length === 0 && (await window.luna.sessions.get(cur.id))) return
    const s = await window.luna.sessions.create()
    // 和 openSession 一样切换主进程的浏览器会话：不切的话面板还显示旧会话的标签，agent 却在新会话里找标签，两边对不上
    if (cur) panelBySession.set(cur.id, { open: get().panelOpen, tab: get().panelTab })
    window.luna.browser.setSession(s.id)
    set({ current: s, running: false })
    await get().refreshSessions()
  },

  async deleteSession(id) {
    await window.luna.sessions.delete(id)
    await get().refreshSessions()
    if (get().current?.id === id) {
      // 当前会话已经不存在了，先置空再新建 / 切换，不依赖 newSession 的"空会话复用"早退
      set({ current: null })
      const list = get().sessions
      if (list.length) await get().openSession(list[0].id)
      else await get().newSession()
    }
  },

  async send(text, images, attachments) {
    const cur = get().current
    if (!cur) return
    set({ running: true })
    window.luna.agent.send(cur.id, text, images, { webSearch: get().searchMode === 'off' ? false : get().searchMode === 'deep' ? 'deep' : true, attachments }).catch(async (e) => {
      console.error(e)
      set({ running: false })
      // 兜底：当前会话在主进程里已经没了（比如清空所有会话之后），自动新建一个并让用户重发
      if (/会话不存在/.test(String(e?.message ?? e))) {
        set({ current: null })
        await get().newSession()
        alert('刚才那个会话已经不存在了（可能被清空或删除），已为你新建一个会话，请重新发送刚才的内容。')
      }
    })
  },

  async compact() {
    const cur = get().current
    if (!cur || get().running) return ''
    set({ running: true })
    try {
      return await window.luna.agent.compact(cur.id)
    } catch (e: any) {
      return String(e?.message ?? e)
    } finally {
      set({ running: false })
    }
  },

  async exportSession(id) {
    await window.luna.sessions.export(id)
  },

  async speak(text) {
    get().stopSpeak()
    const clean = text.replace(/```[\s\S]*?```/g, '（代码略）').replace(/[#*`>|_-]{2,}/g, ' ').slice(0, 2000)
    set({ speaking: true })
    try {
      const r = await window.luna.audio.tts(clean)
      if (r.data) {
        const audio = new Audio(`data:${r.mime};base64,${r.data}`)
        currentAudio = audio
        audio.onended = () => set({ speaking: false })
        audio.onerror = () => set({ speaking: false })
        await audio.play()
        return
      }
      if (r.error && r.error !== 'no-url') console.warn('TTS 失败，改用系统语音：', r.error)
    } catch (e) {
      console.warn('TTS 失败，改用系统语音：', e)
    }
    // 兜底：系统语音
    const u = new SpeechSynthesisUtterance(clean)
    u.lang = 'zh-CN'
    u.onend = () => set({ speaking: false })
    u.onerror = () => set({ speaking: false })
    speechSynthesis.speak(u)
  },

  stopSpeak() {
    if (currentAudio) {
      currentAudio.pause()
      currentAudio = null
    }
    speechSynthesis.cancel()
    set({ speaking: false })
  },

  async regenerate() {
    const cur = get().current
    if (!cur || get().running) return
    set({ running: true })
    window.luna.agent.regenerate(cur.id).catch((e) => {
      console.error(e)
      set({ running: false })
    })
  },

  async deleteMessage(messageId) {
    const cur = get().current
    if (!cur || get().running) return
    const s = await window.luna.sessions.deleteMessage(cur.id, messageId)
    if (s) set({ current: s })
  },

  async renameSession(id, title) {
    await window.luna.sessions.rename(id, title)
    const cur = get().current
    if (cur && cur.id === id) set({ current: { ...cur, title } })
    await get().refreshSessions()
  },

  async refreshAuth() {
    try {
      const auth = await window.luna.auth.me()
      // 登录 / 退出会改设置里的 token 和用户，顺便刷新
      const settings = await window.luna.settings.get()
      set({ auth, settings })
    } catch (e: any) {
      set({ auth: { enabled: true, user: null, error: String(e?.message ?? e) } })
    }
  },

  async refreshPending() {
    try {
      set({ pendingMemories: await window.luna.memory.pending() })
    } catch {
      /* 忽略 */
    }
  },

  async refreshTools() {
    try {
      set({ tools: await window.luna.mcp.tools() })
    } catch {
      /* 忽略 */
    }
  },

  async stop() {
    const cur = get().current
    if (cur) await window.luna.agent.stop(cur.id)
  },

  applyMessage(sessionId, m) {
    const cur = get().current
    if (!cur || cur.id !== sessionId) return
    // 模型开始写文稿时自动打开右侧文稿面板
    for (const c of m.toolCalls ?? []) {
      if (/^doc_(write|replace|append)$/.test(c.name) && !autoOpened.has('doc:' + c.id)) {
        autoOpened.add('doc:' + c.id)
        set({ panelOpen: true, panelTab: 'doc' })
      }
    }
    // Agent 开始浏览某个网址时，在右侧本机浏览器里同步打开同一网址（Agent 自己用的是 spark-b 上的浏览器）
    for (const c of m.toolCalls ?? []) {
      if (c.status !== 'running' || autoOpened.has(c.id) || !/^(browse|browser_navigate|open_login_page)$/.test(c.name)) continue
      autoOpened.add(c.id)
      let url = ''
      try {
        url = String(JSON.parse(c.arguments || '{}').url ?? '')
      } catch {
        /* 参数还没拼完整 */
      }
      if (!url) continue
      set({ panelOpen: true, panelTab: 'browser' })
      const tabs = get().browser.tabs
      if (agentTabId && tabs.some((t) => t.id === agentTabId)) window.luna.browser.navigate(agentTabId, url)
      else window.luna.browser.newTab(url).then((id) => (agentTabId = id))
    }
    const msgs = cur.messages.slice()
    const i = msgs.findIndex((x) => x.id === m.id)
    if (i >= 0) msgs[i] = m
    else msgs.push(m)
    set({ current: { ...cur, messages: msgs } })
  },

  applySession(s) {
    const cur = get().current
    if (cur && cur.id === s.id) set({ current: s })
  },

  async setSettings(patch) {
    const settings = await window.luna.settings.save(patch)
    set({ settings })
    if (patch.theme !== undefined) await get().applyTheme()
  },

  setPanel(open, tab) {
    const t = tab ?? get().panelTab
    set({ panelOpen: open, panelTab: t })
    const id = get().current?.id
    if (id) panelBySession.set(id, { open, tab: t })
  },

  showArtifact(title, html) {
    const id = String(Date.now())
    set({ artifacts: [...get().artifacts, { id, title, html }].slice(-20), artifactId: id, panelOpen: true, panelTab: 'artifact' })
  },

  closeArtifact(id) {
    const list = get().artifacts.filter((a) => a.id !== id)
    set({ artifacts: list, artifactId: get().artifactId === id ? list[list.length - 1]?.id ?? null : get().artifactId })
  },

  setSettingsOpen(v) {
    set({ settingsOpen: v })
  },

  openSettings(section) {
    set({ settingsOpen: true, settingsSection: section ?? get().settingsSection })
  },

  answerConfirm(ok) {
    const c = get().confirm
    if (c) window.luna.confirm.answer(c.id, ok)
    set({ confirm: null })
  },

  toggleSidebar() {
    set({ sidebarCollapsed: !get().sidebarCollapsed })
  },

  async applyTheme() {
    const t = get().settings.theme
    const dark = t === 'dark' || (t === 'system' && (await window.luna.theme.isDark()))
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    set({ dark })
  }
}))
