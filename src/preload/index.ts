/** 预加载：把主进程能力以 window.luna 暴露给渲染层。 */
import { contextBridge, ipcRenderer } from 'electron'
import type { AgentEvent, Attachment, AuthUser, BrowserState, ConfirmRequest, ConsolidateAction, DocMeta, McpStatus, MediaRef, MemoryDraft, MemoryItem, PendingMemory, Rect, Session, SessionSummary, Settings, ToolInfo, UpdateState } from '@shared/types'

type Unsub = () => void
function on<T>(channel: string, cb: (payload: T) => void): Unsub {
  const h = (_e: unknown, p: T): void => cb(p)
  ipcRenderer.on(channel, h)
  return () => ipcRenderer.removeListener(channel, h)
}

const api = {
  settings: {
    get: (): Promise<Settings> => ipcRenderer.invoke('settings:get'),
    save: (patch: Partial<Settings>): Promise<Settings> => ipcRenderer.invoke('settings:save', patch),
    export: (): Promise<string | null> => ipcRenderer.invoke('settings:export'),
    import: (): Promise<Settings | { error: string } | null> => ipcRenderer.invoke('settings:import')
  },
  models: { list: (apiBase?: string, apiKey?: string): Promise<string[]> => ipcRenderer.invoke('models:list', apiBase, apiKey) },
  theme: {
    isDark: (): Promise<boolean> => ipcRenderer.invoke('theme:isDark'),
    onChanged: (cb: (dark: boolean) => void): Unsub => on('theme:changed', cb)
  },
  sessions: {
    list: (): Promise<SessionSummary[]> => ipcRenderer.invoke('sessions:list'),
    get: (id: string): Promise<Session | null> => ipcRenderer.invoke('sessions:get', id),
    create: (): Promise<Session> => ipcRenderer.invoke('sessions:create'),
    delete: (id: string): Promise<void> => ipcRenderer.invoke('sessions:delete', id),
    deleteAll: (): Promise<void> => ipcRenderer.invoke('sessions:deleteAll'),
    rename: (id: string, title: string): Promise<void> => ipcRenderer.invoke('sessions:rename', id, title),
    update: (id: string, patch: { model?: string; thinking?: boolean }): Promise<void> => ipcRenderer.invoke('sessions:update', id, patch),
    deleteMessage: (id: string, messageId: string): Promise<Session | undefined> => ipcRenderer.invoke('sessions:deleteMessage', id, messageId),
    search: (q: string): Promise<{ id: string; title: string; snippet: string }[]> => ipcRenderer.invoke('sessions:search', q),
    export: (id: string): Promise<string | null> => ipcRenderer.invoke('sessions:export', id),
    fork: (id: string, messageId: string): Promise<Session | null> => ipcRenderer.invoke('sessions:fork', id, messageId),
    importOwui: (): Promise<{ imported: number; skipped: number; empty: number; errors: string[] } | null> => ipcRenderer.invoke('sessions:importOwui')
  },
  agent: {
    send: (sessionId: string, text: string, images: { dataUrl: string; mime: string }[], opts?: { webSearch?: boolean | 'deep'; attachments?: Attachment[] }): Promise<void> => ipcRenderer.invoke('agent:send', sessionId, text, images, opts),
    compact: (sessionId: string): Promise<string> => ipcRenderer.invoke('agent:compact', sessionId),
    budget: (model: string): Promise<{ limit: number; threshold: number }> => ipcRenderer.invoke('agent:budget', model),
    breakdown: (sessionId: string): Promise<any> => ipcRenderer.invoke('agent:breakdown', sessionId),
    regenerate: (sessionId: string): Promise<void> => ipcRenderer.invoke('agent:regenerate', sessionId),
    stop: (sessionId: string): Promise<void> => ipcRenderer.invoke('agent:stop', sessionId),
    running: (sessionId: string): Promise<boolean> => ipcRenderer.invoke('agent:running', sessionId),
    onEvent: (cb: (ev: AgentEvent) => void): Unsub => on('agent:event', cb)
  },
  mcp: {
    status: (): Promise<McpStatus[]> => ipcRenderer.invoke('mcp:status'),
    reconnect: (): Promise<McpStatus[]> => ipcRenderer.invoke('mcp:reconnect'),
    tools: (): Promise<ToolInfo[]> => ipcRenderer.invoke('mcp:tools'),
    call: (name: string, args: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke('mcp:call', name, args),
    onStatus: (cb: (st: McpStatus[]) => void): Unsub => on('mcp:status', cb)
  },
  confirm: {
    onRequest: (cb: (req: ConfirmRequest) => void): Unsub => on('confirm:request', cb),
    answer: (id: string, ok: boolean | null): Promise<void> => ipcRenderer.invoke('confirm:answer', id, ok)
  },
  browser: {
    state: (): Promise<BrowserState> => ipcRenderer.invoke('browser:state'),
    newTab: (url?: string): Promise<string> => ipcRenderer.invoke('browser:new', url),
    close: (id: string): Promise<void> => ipcRenderer.invoke('browser:close', id),
    activate: (id: string): Promise<void> => ipcRenderer.invoke('browser:activate', id),
    navigate: (id: string, url: string): Promise<void> => ipcRenderer.invoke('browser:navigate', id, url),
    action: (id: string, what: 'back' | 'forward' | 'reload' | 'stop'): Promise<void> => ipcRenderer.invoke('browser:action', id, what),
    setBounds: (r: Rect): Promise<void> => ipcRenderer.invoke('browser:bounds', r),
    setVisible: (v: boolean): Promise<void> => ipcRenderer.invoke('browser:visible', v),
    devtools: (id: string): Promise<void> => ipcRenderer.invoke('browser:devtools', id),
    capture: (file: string): Promise<string> => ipcRenderer.invoke('browser:capture', file),
    setSession: (id: string): Promise<void> => ipcRenderer.invoke('browser:setSession', id),
    setMode: (m: 'tabs' | 'spark'): Promise<void> => ipcRenderer.invoke('browser:mode', m),
    captureData: (): Promise<string | null> => ipcRenderer.invoke('browser:captureData'),
    captureScreen: (): Promise<string | null> => ipcRenderer.invoke('browser:captureScreen'),
    startAnnotate: (): Promise<string> => ipcRenderer.invoke('browser:startAnnotate'),
    onAnnotateDone: (cb: (r: { action: string; dataUrl: string }) => void): Unsub => on('browser:annotateDone', cb),
    find: (text: string): Promise<void> => ipcRenderer.invoke('browser:find', text),
    stopFind: (): Promise<void> => ipcRenderer.invoke('browser:stopFind'),
    zoom: (delta: number): Promise<number> => ipcRenderer.invoke('browser:zoom', delta),
    testProxy: (): Promise<{ ok: boolean; ms?: number; error?: string }> => ipcRenderer.invoke('browser:testProxy'),
    viewport: (preset: string): Promise<void> => ipcRenderer.invoke('browser:viewport', preset),
    clearData: (): Promise<void> => ipcRenderer.invoke('browser:clearData'),
    screenshot: (): Promise<string | null> => ipcRenderer.invoke('browser:screenshot'),
    openHtml: (): Promise<string | null> => ipcRenderer.invoke('browser:openHtml'),
    sparkReload: (): Promise<void> => ipcRenderer.invoke('browser:sparkReload'),
    sparkDevtools: (): Promise<void> => ipcRenderer.invoke('browser:sparkDevtools'),
    onState: (cb: (st: BrowserState) => void): Unsub => on('browser:state', cb),
    /** 主进程让渲染层重新量一次浏览器占位元素的矩形（窗口最大化 / 全屏 / 缩放变了） */
    onReportBounds: (cb: () => void): Unsub => on('browser:reportBounds', cb)
  },
  panel: { onOpen: (cb: (which: string) => void): Unsub => on('panel:open', cb) },
  /** 主进程未捕获异常（已记日志，应用继续跑）：界面提示一下 */
  main: { onError: (cb: (msg: string) => void): Unsub => on('main:error', cb) },
  dialog: {
    pickImage: (): Promise<MediaRef | null> => ipcRenderer.invoke('dialog:pickImage'),
    pickFiles: (): Promise<string[]> => ipcRenderer.invoke('dialog:pickFiles'),
    pickFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickFolder')
  },
  automation: {
    run: (id: string): Promise<string> => ipcRenderer.invoke('automation:run', id),
    onStarted: (cb: (p: { id: string; sessionId: string }) => void): Unsub => on('automation:started', cb)
  },
  audio: {
    tts: (text: string): Promise<{ data?: string; mime?: string; error?: string }> => ipcRenderer.invoke('audio:tts', text),
    stt: (base64: string, mime: string): Promise<{ text?: string; error?: string }> => ipcRenderer.invoke('audio:stt', base64, mime),
    voices: (): Promise<string[]> => ipcRenderer.invoke('audio:voices')
  },
  terminal: {
    run: (cmd: string): Promise<string> => ipcRenderer.invoke('terminal:run', cmd),
    kill: (): Promise<void> => ipcRenderer.invoke('terminal:kill'),
    cwd: (): Promise<string> => ipcRenderer.invoke('terminal:cwd'),
    onData: (cb: (p: { type: 'out' | 'err' | 'exit' | 'info'; data: string }) => void): Unsub => on('terminal:data', cb)
  },
  files: {
    list: (dir: string): Promise<{ name: string; dir: boolean; path: string }[] | { error: string }> => ipcRenderer.invoke('files:list', dir),
    read: (p: string): Promise<{ text?: string; image?: string; size?: number; error?: string }> => ipcRenderer.invoke('files:read', p),
    extract: (name: string, base64: string): Promise<{ text?: string; info?: string; error?: string }> => ipcRenderer.invoke('files:extract', name, base64),
    pickFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickFolder')
  },
  shell: { openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url) },
  media: { listImages: (): Promise<{ url: string; file: string; time: number }[]> => ipcRenderer.invoke('media:listImages') },
  auth: {
    me: (): Promise<{ enabled: boolean; user: AuthUser | null; error?: string }> => ipcRenderer.invoke('auth:me'),
    login: (u: string, p: string): Promise<AuthUser> => ipcRenderer.invoke('auth:login', u, p),
    logout: (): Promise<void> => ipcRenderer.invoke('auth:logout'),
    password: (o: string, n: string): Promise<void> => ipcRenderer.invoke('auth:password', o, n),
    users: (): Promise<AuthUser[]> => ipcRenderer.invoke('auth:users'),
    upsert: (u: { username: string; password?: string; role: string; display?: string; enabled?: boolean }): Promise<AuthUser> => ipcRenderer.invoke('auth:upsert', u),
    delete: (name: string): Promise<void> => ipcRenderer.invoke('auth:delete', name)
  },
  update: {
    state: (): Promise<UpdateState> => ipcRenderer.invoke('update:state'),
    check: (): Promise<UpdateState> => ipcRenderer.invoke('update:check'),
    download: (): Promise<UpdateState> => ipcRenderer.invoke('update:download'),
    install: (): Promise<void> => ipcRenderer.invoke('update:install'),
    onState: (cb: (st: UpdateState) => void): Unsub => on('update:state', cb)
  },
  app: { version: (): Promise<string> => ipcRenderer.invoke('app:version'), hostname: (): Promise<string> => ipcRenderer.invoke('app:hostname'), revealLog: (): Promise<void> => ipcRenderer.invoke('log:reveal') },
  doc: {
    set: (sessionId: string, doc: { title: string; content: string } | null): Promise<unknown> => ipcRenderer.invoke('doc:set', sessionId, doc),
    export: (sessionId: string): Promise<string | null> => ipcRenderer.invoke('doc:export', sessionId),
    list: (): Promise<(DocMeta & { exists: boolean })[]> => ipcRenderer.invoke('doc:list'),
    dir: (): Promise<string> => ipcRenderer.invoke('doc:dir'),
    info: (sessionId: string): Promise<{ path: string | null; dir: string }> => ipcRenderer.invoke('doc:info', sessionId),
    open: (sessionId: string, docId: string): Promise<Session | null> => ipcRenderer.invoke('doc:open', sessionId, docId),
    detach: (sessionId: string): Promise<Session | null> => ipcRenderer.invoke('doc:detach', sessionId),
    remove: (docId: string): Promise<void> => ipcRenderer.invoke('doc:remove', docId),
    reveal: (path: string): Promise<void> => ipcRenderer.invoke('doc:reveal', path)
  },
  memory: {
    list: (): Promise<MemoryItem[]> => ipcRenderer.invoke('memory:list'),
    save: (d: MemoryDraft, oldName?: string): Promise<MemoryItem> => ipcRenderer.invoke('memory:save', d, oldName),
    delete: (name: string): Promise<boolean> => ipcRenderer.invoke('memory:delete', name),
    pending: (): Promise<PendingMemory[]> => ipcRenderer.invoke('memory:pending'),
    confirm: (id: string, edited?: MemoryDraft): Promise<MemoryItem | null> => ipcRenderer.invoke('memory:confirm', id, edited),
    dismiss: (id: string): Promise<void> => ipcRenderer.invoke('memory:dismiss', id),
    plan: (): Promise<{ summary: string; actions: ConsolidateAction[] }> => ipcRenderer.invoke('memory:plan'),
    apply: (actions: ConsolidateAction[]): Promise<string> => ipcRenderer.invoke('memory:apply', actions),
    reveal: (): Promise<string> => ipcRenderer.invoke('memory:reveal'),
    dir: (): Promise<string> => ipcRenderer.invoke('memory:dir'),
    lastInjected: (sessionId: string): Promise<{ query: string; total: number; relevant: string[]; correction: string | null; at: number } | null> => ipcRenderer.invoke('memory:lastInjected', sessionId),
    onChanged: (cb: () => void): Unsub => on('memory:changed', cb)
  },
  lora: {
    inspect: (source: string, versionId?: number): Promise<string> => ipcRenderer.invoke('lora:inspect', source, versionId),
    install: (args: { source: string; versionId?: number; targets?: string; name?: string; aliases?: string; strength?: number }): Promise<string> => ipcRenderer.invoke('lora:install', args),
    list: (): Promise<string> => ipcRenderer.invoke('lora:list')
  },
  search: {
    /** path 形如 /search/status、/search/log?n=30、/search/engines?refresh=1 */
    api: (path: string, body?: unknown): Promise<any> => ipcRenderer.invoke('search:api', path, body)
  },
  spark: {
    status: (): Promise<any> => ipcRenderer.invoke('spark:status'),
    switch: (to: string): Promise<{ ok: boolean; text: string }> => ipcRenderer.invoke('spark:switch', to),
    log: (n = 40): Promise<{ ok: boolean; text: string }> => ipcRenderer.invoke('spark:log', n)
  }
}

export type LunaApi = typeof api
contextBridge.exposeInMainWorld('luna', api)
