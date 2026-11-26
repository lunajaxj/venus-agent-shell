/** Venus 主进程入口：窗口、协议、IPC。 */
import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, nativeTheme, screen, shell } from 'electron'
import { basename, join } from 'path'
import { randomUUID } from 'crypto'
import type { ConsolidateAction, MemoryDraft, Rect, Settings } from '@shared/types'
import * as agent from './agent'
import * as automation from './automation'
import * as terminal from './terminal'
import * as auth from './auth'
import * as updater from './updater'
import * as confirm from './confirm'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import * as browser from './browser'
import { listModels } from './llm'
import * as mcp from './mcp'
import { installProtocol, mediaDir, registerScheme, saveMedia } from './media'
import { getSettings, saveSettings } from './settings'
import * as store from './store'
import * as docs from './docs'
import * as memory from './memory'
import * as agentLog from './agentLog'
import * as lora from './lora'
import { extractText } from './textExtract'
import { attachContextMenu } from './contextMenu'
import { importOpenWebUI } from './owuiImport'

// 开发模式下 Electron 默认把数据放在 %APPDATA%/Electron；统一到 %APPDATA%/Venus
app.setName('Venus')
// 自动测试可用 LUNA_USER_DATA 指定独立的数据目录，不碰用户真实的设置、会话和记忆
app.setPath('userData', process.env['LUNA_USER_DATA'] || join(app.getPath('appData'), 'Venus'))

// 主进程的未捕获异常：记进运行日志、给界面一条提示，不弹 Electron 的系统错误框（0.3.26 里 window.open 的 createWindow 回调抛错就是这么把整个应用弹停的）
process.on('uncaughtException', (e: any) => {
  const msg = String(e?.stack ?? e).slice(0, 2000)
  try {
    agentLog.log('main', `未捕获异常：${msg}`)
  } catch {
    /* 日志都写不了就算了 */
  }
  console.error('[uncaughtException]', e)
  try {
    win?.webContents.send('main:error', String(e?.message ?? e).slice(0, 300))
  } catch {
    /* 窗口还没建 */
  }
})
// Windows 右下角的通知要靠它认出是哪个程序（和安装包的 appId 一致）
app.setAppUserModelId('app.venus.shell')
registerScheme()

let win: BrowserWindow | null = null

function themeColors(): { color: string; symbolColor: string } {
  const s = getSettings()
  const dark = s.theme === 'dark' || (s.theme === 'system' && nativeTheme.shouldUseDarkColors)
  return dark ? { color: '#1F1E1D', symbolColor: '#ECEAE3' } : { color: '#F0EEE6', symbolColor: '#1F1E1D' }
}

function createWindow(): void {
  const tc = themeColors()
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'Venus',
    icon: join(__dirname, '../../resources/icon.png'),
    backgroundColor: tc.color,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: tc.color, symbolColor: tc.symbolColor, height: 38 },
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: false, contextIsolation: true, nodeIntegration: false }
  })
  // 跑调试脚本时不抢焦点，免得打断用户手上的操作
  win.once('ready-to-show', () => (process.env['LUNA_DEBUG_SCRIPT'] ? win?.showInactive() : win?.show()))
  win.webContents.setWindowOpenHandler(({ url }) => {
    // 对话里的外链：开到右侧内嵌浏览器
    browser.newTab(url)
    win?.webContents.send('panel:open', 'browser')
    return { action: 'deny' }
  })
  attachContextMenu(win.webContents)
  agent.attachWindow(win)
  browser.attach(win)
  automation.start(win)
  terminal.attach(win)
  updater.attach(win)
  confirm.attach(win)
  // MCP 工具内部的确认（如沙箱危险代码）：跳过确认模式下自动允许
  // MCP 工具自己弹的确认（run_code 的危险代码等）只带省略过的说明，把当前调用的完整代码一起交给弹窗
  mcp.setConfirmHandler((message, title) => (getSettings().permissionMode === 'bypass' ? Promise.resolve(true) : confirm.ask(message, title, confirm.currentCode())))

  if (process.env['ELECTRON_RENDERER_URL']) win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  else win.loadFile(join(__dirname, '../renderer/index.html'))
  // 调试：LUNA_SCREENSHOT=<png 路径> 时，启动后定时把窗口画面存成图片（无人值守验证界面用）
  const shot = process.env['LUNA_SCREENSHOT']
  if (shot) {
    const take = async (): Promise<void> => {
      if (!win || win.isDestroyed()) return
      const img = await win.webContents.capturePage()
      const { writeFileSync } = await import('fs')
      writeFileSync(shot, img.toPNG())
    }
    setTimeout(take, 6000)
    setInterval(take, 15000)
  }
  // 调试：LUNA_DEBUG_SCRIPT=<js 文件> 时，页面加载完成后在渲染层执行该脚本（自动化验证用）
  const script = process.env['LUNA_DEBUG_SCRIPT']
  if (script) {
    win.webContents.on('console-message', (ev) => {
      console.log('[renderer]', ev.message)
      // 测试脚本打印 "[CAPTURE] <png 路径>" 时把窗口内容截下来（只截 Venus 自己的窗口，不截屏幕）
      // 相对路径存到 LUNA_USER_DATA（测试用的独立数据目录）
      const m = /^\[CAPTURE\] ([\w.-]+\.png)$/.exec(ev.message)
      const dir = process.env['LUNA_USER_DATA']
      // 测试脚本打印 "[YT] <网址>" 时单独跑一次 YouTube 读取，结果打印成 "[YTRESULT] {...}"（调试读字幕用）
      const y = /^\[YT\] (\S+)$/.exec(ev.message)
      if (y) import('./pageRescue').then((mod) => (/youtu/.test(y[1]) ? mod.debugYouTube(y[1]) : mod.debugRead(y[1]))).then((r) => console.log('[YTRESULT] ' + JSON.stringify(r).slice(0, 4000))).catch((e) => console.log('[YTRESULT] error ' + String(e)))
      if (m && win && dir) win.webContents.capturePage().then(async (img) => (await import('fs')).writeFileSync(join(dir, m[1]), img.toPNG())).catch((e) => console.error('capture', e))
    })
    win.webContents.once('did-finish-load', async () => {
      const { readFileSync } = await import('fs')
      setTimeout(() => win?.webContents.executeJavaScript(readFileSync(script, 'utf-8')).catch((e) => console.error('debug script', e)), 3000)
    })
  }
  win.on('closed', () => {
    browser.destroyAll()
    win = null
  })
}

app.whenReady().then(async () => {
  installProtocol()
  try {
    memory.migrateLegacy()
  } catch (e) {
    console.warn('旧版记忆迁移失败', e)
  }
  memory.onChanged(() => win?.webContents.send('memory:changed'))
  // Cookie 策略为"退出即清"时，启动清一次（等效于登录态不跨重启保留）
  if (getSettings().keepCookies === 'quit') browser.clearCookies().catch(() => undefined)
  createWindow()
  mcp.reconnectAll().then((st) => win?.webContents.send('mcp:status', st))
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  store.flush()
  app.quit()
})

// ---------- IPC ----------
ipcMain.handle('settings:get', () => getSettings())
ipcMain.handle('settings:save', async (_e, patch: Partial<Settings>) => {
  const before = getSettings()
  const s = saveSettings(patch)
  if (JSON.stringify(before.mcpServers) !== JSON.stringify(s.mcpServers)) mcp.reconnectAll().then((st) => win?.webContents.send('mcp:status', st))
  if (before.proxy !== s.proxy || before.proxyBypass !== s.proxyBypass) browser.applyProxy()
  if (before.remoteBrowserUrl !== s.remoteBrowserUrl) browser.setMode('tabs')
  if (before.theme !== s.theme && win) {
    const tc = themeColors()
    win.setTitleBarOverlay({ color: tc.color, symbolColor: tc.symbolColor, height: 38 })
    win.setBackgroundColor(tc.color)
  }
  return s
})
ipcMain.handle('settings:export', async () => {
  const r = await dialog.showSaveDialog({ title: '导出设置', defaultPath: join(app.getPath('documents'), `venus-settings-${Date.now()}.json`), filters: [{ name: 'JSON', extensions: ['json'] }] })
  if (r.canceled || !r.filePath) return null
  writeFileSync(r.filePath, JSON.stringify(getSettings(), null, 2), 'utf-8')
  return r.filePath
})
ipcMain.handle('settings:import', async () => {
  const r = await dialog.showOpenDialog({ title: '导入设置', filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile'] })
  if (r.canceled || !r.filePaths[0]) return null
  try {
    const patch = JSON.parse(readFileSync(r.filePaths[0], 'utf-8'))
    if (patch && typeof patch === 'object') {
      const s = saveSettings(patch)
      browser.applyProxy()
      mcp.reconnectAll().then((st) => win?.webContents.send('mcp:status', st))
      return s
    }
  } catch (e: any) {
    return { error: String(e?.message ?? e) }
  }
  return { error: '不是合法的设置文件' }
})
ipcMain.handle('models:list', (_e, apiBase?: string, apiKey?: string) => listModels(apiBase, apiKey))
ipcMain.handle('theme:isDark', () => nativeTheme.shouldUseDarkColors)
nativeTheme.on('updated', () => {
  win?.webContents.send('theme:changed', nativeTheme.shouldUseDarkColors)
  if (win && getSettings().theme === 'system') {
    const tc = themeColors()
    win.setTitleBarOverlay({ color: tc.color, symbolColor: tc.symbolColor, height: 38 })
  }
})

ipcMain.handle('sessions:list', () => store.listSessions())
ipcMain.handle('sessions:get', (_e, id: string) => {
  const s = store.getSession(id)
  docs.refresh(s)
  return s ?? null
})
ipcMain.handle('sessions:fork', (_e, id: string, messageId: string) => store.forkSession(id, messageId) ?? null)
ipcMain.handle('sessions:create', () => store.createSession())
ipcMain.handle('sessions:delete', (_e, id: string) => {
  agent.stop(id)
  store.deleteSession(id)
})
ipcMain.handle('sessions:deleteAll', () => {
  for (const s of store.listSessions()) {
    agent.stop(s.id)
    store.deleteSession(s.id)
  }
})
ipcMain.handle('sessions:rename', (_e, id: string, title: string) => store.renameSession(id, title))
ipcMain.handle('sessions:update', (_e, id: string, patch: { model?: string; thinking?: boolean }) => {
  const s = store.getSession(id)
  if (!s) return
  if (patch.model !== undefined) s.model = patch.model
  if (patch.thinking !== undefined) s.thinking = patch.thinking
  store.saveSession(s)
})

ipcMain.handle('agent:send', (_e, sessionId: string, text: string, images: { dataUrl: string; mime: string }[], opts?: { webSearch?: boolean | 'deep'; attachments?: { name: string; chars: number; text: string }[] }) => agent.runTurn(sessionId, text, images, opts))
ipcMain.handle('agent:regenerate', (_e, sessionId: string) => agent.runTurn(sessionId, '', [], { regenerate: true }))
ipcMain.handle('agent:compact', (_e, sessionId: string) => agent.compact(sessionId, true))
ipcMain.handle('agent:budget', (_e, model: string) => agent.contextBudget(model))
ipcMain.handle('agent:breakdown', (_e, sessionId: string) => agent.breakdown(sessionId))
ipcMain.handle('doc:set', (_e, sessionId: string, doc: { title: string; content: string } | null) => {
  const s = store.getSession(sessionId)
  if (!s) return
  if (!doc) {
    docs.detach(s)
    return null
  }
  else {
    const prev = s.doc
    const history = [...(prev?.history ?? []), ...(prev && prev.content !== doc.content ? [{ content: prev.content, at: prev.updatedAt, by: 'user' as const }] : [])].slice(-20)
    s.doc = { title: doc.title, content: doc.content, updatedAt: Date.now(), history }
    docs.persist(s)
  }
  store.saveSession(s)
  return s.doc ?? null
})
ipcMain.handle('doc:list', () => docs.list())
ipcMain.handle('doc:dir', () => docs.docsDir())
ipcMain.handle('doc:info', (_e, sessionId: string) => ({ path: docs.pathOf(store.getSession(sessionId)), dir: docs.docsDir() }))
ipcMain.handle('doc:open', (_e, sessionId: string, docId: string) => {
  const s = store.getSession(sessionId)
  if (!s || !docs.open(s, docId)) return null
  return s
})
ipcMain.handle('doc:detach', (_e, sessionId: string) => {
  const s = store.getSession(sessionId)
  if (s) docs.detach(s)
  return s ?? null
})
ipcMain.handle('doc:remove', async (_e, docId: string) => {
  await docs.remove(docId)
  // 挂着这篇的会话一并解除
  for (const sum of store.listSessions()) {
    const s = store.getSession(sum.id)
    if (s?.docId === docId) {
      s.docId = undefined
      store.saveSession(s)
    }
  }
})
ipcMain.handle('doc:reveal', (_e, p: string) => {
  if (p && existsSync(p)) shell.showItemInFolder(p)
  else shell.openPath(docs.docsDir())
})
ipcMain.handle('doc:export', async (_e, sessionId: string) => {
  const s = store.getSession(sessionId)
  if (!s?.doc) return null
  const safe = (s.doc.title || '文稿').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)
  const r = await dialog.showSaveDialog({ title: '导出文稿', defaultPath: join(app.getPath('documents'), `${safe}.md`), filters: [{ name: 'Markdown', extensions: ['md'] }, { name: '文本', extensions: ['txt'] }] })
  if (r.canceled || !r.filePath) return null
  writeFileSync(r.filePath, (r.filePath.endsWith('.md') ? `# ${s.doc.title}\n\n` : '') + s.doc.content, 'utf-8')
  return r.filePath
})
ipcMain.handle('app:hostname', () => require('os').hostname())

// 记忆（memory.ts）
ipcMain.handle('memory:list', () => memory.list())
ipcMain.handle('memory:save', (_e, d: MemoryDraft, oldName?: string) => memory.save(d, 'user', oldName))
ipcMain.handle('memory:delete', (_e, name: string) => !!memory.remove(name))
ipcMain.handle('memory:pending', () => memory.pending())
ipcMain.handle('memory:confirm', (_e, id: string, edited?: MemoryDraft) => memory.confirmPending(id, edited))
ipcMain.handle('memory:dismiss', (_e, id: string) => memory.dismissPending(id))
ipcMain.handle('memory:plan', () => memory.planConsolidation())
ipcMain.handle('memory:apply', (_e, actions: ConsolidateAction[]) => memory.applyConsolidation(actions))
ipcMain.handle('memory:reveal', () => shell.openPath(memory.memDir()))
ipcMain.handle('log:reveal', () => {
  const f = agentLog.todayFile()
  if (existsSync(f)) shell.showItemInFolder(f)
  else return shell.openPath(agentLog.logDir())
})
ipcMain.handle('memory:dir', () => memory.memDir())
ipcMain.handle('memory:lastInjected', (_e, sessionId: string) => memory.lastInjected(sessionId))

// LoRA 安装（lora.ts）：模型用内置工具调用；这里给自动测试直接调用
ipcMain.handle('lora:inspect', async (_e, source: string, versionId?: number) => lora.describe(await lora.inspect(source, versionId)))
ipcMain.handle('lora:install', (_e, args: lora.InstallArgs) => lora.install(args, (s) => console.log('[lora]', s)))
ipcMain.handle('lora:list', () => lora.listAll())

// 账户
ipcMain.handle('auth:me', () => auth.me())
ipcMain.handle('auth:login', (_e, u: string, p: string) => auth.login(u, p))
ipcMain.handle('auth:logout', () => auth.logout())
ipcMain.handle('auth:password', (_e, o: string, n: string) => auth.changePassword(o, n))
ipcMain.handle('auth:users', () => auth.listUsers())
ipcMain.handle('auth:upsert', (_e, u: { username: string; password?: string; role: string; display?: string; enabled?: boolean }) => auth.upsertUser(u))
ipcMain.handle('auth:delete', (_e, name: string) => auth.deleteUser(name))

// 更新
ipcMain.handle('update:state', () => updater.get())
ipcMain.handle('update:check', () => updater.check())
ipcMain.handle('update:download', () => updater.download())
ipcMain.handle('update:install', () => updater.install())
ipcMain.handle('app:version', () => app.getVersion())

// Spark 模式（modeapi）
// 设置 → 联网搜索：取 Spark 上 luna-mcp 的搜索状态 / 记录 / 引擎检测（主进程取，不受页面跨域限制）
ipcMain.handle('search:api', async (_e, path: string, body?: unknown) => {
  if (!/^\/search\/(status|log|engines|quota)(\?[\w=&]*)?$/.test(path)) throw new Error('不支持的地址')
  const s = getSettings()
  const spark = s.mcpServers.find((m) => m.name === 'spark') ?? s.mcpServers[0]
  if (!spark?.url) throw new Error('MCP 设置里没有 spark 服务')
  const u = new URL(spark.url)
  const r = await fetch(`${u.protocol}//${u.host}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(path.includes('refresh=1') ? 180_000 : 30_000)
  })
  if (!r.ok) throw new Error(`Spark 返回 ${r.status}`)
  return await r.json()
})
ipcMain.handle('spark:status', async () => {
  const s = getSettings()
  if (!s.sparkModeUrl) return { error: '没有配置 Spark 模式接口' }
  try {
    const r = await fetch(`${s.sparkModeUrl.replace(/\/+$/, '')}/status?k=${encodeURIComponent(s.sparkModeToken)}`, { signal: AbortSignal.timeout(8000) })
    if (!r.ok) return { error: `HTTP ${r.status}：${(await r.text()).slice(0, 100)}` }
    return await r.json()
  } catch (e: any) {
    return { error: String(e?.message ?? e) }
  }
})
ipcMain.handle('spark:switch', async (_e, to: string) => {
  const s = getSettings()
  try {
    const r = await fetch(`${s.sparkModeUrl.replace(/\/+$/, '')}/switch?to=${encodeURIComponent(to)}&k=${encodeURIComponent(s.sparkModeToken)}`, { method: 'POST', signal: AbortSignal.timeout(15000) })
    return { ok: r.ok, text: (await r.text()).slice(0, 300) }
  } catch (e: any) {
    return { ok: false, text: String(e?.message ?? e) }
  }
})
// 切换日志（~/ai/logs/sparkmode.log 最后 n 行，纯文本）
ipcMain.handle('spark:log', async (_e, n: number) => {
  const s = getSettings()
  if (!s.sparkModeUrl) return { ok: false, text: '没有配置 Spark 模式接口' }
  try {
    const r = await fetch(`${s.sparkModeUrl.replace(/\/+$/, '')}/log?n=${Math.max(1, Math.min(400, Number(n) || 40))}&k=${encodeURIComponent(s.sparkModeToken)}`, { signal: AbortSignal.timeout(8000) })
    return { ok: r.ok, text: await r.text() }
  } catch (e: any) {
    return { ok: false, text: String(e?.message ?? e) }
  }
})

// 会话搜索：标题 + 消息内容
ipcMain.handle('sessions:search', (_e, q: string) => {
  const query = (q || '').trim().toLowerCase()
  if (!query) return []
  const out: { id: string; title: string; snippet: string }[] = []
  for (const sum of store.listSessions()) {
    const s = store.getSession(sum.id)
    if (!s) continue
    if (s.title.toLowerCase().includes(query)) {
      out.push({ id: s.id, title: s.title, snippet: '' })
      continue
    }
    const m = s.messages.find((x) => !x.hidden && (x.role === 'user' || x.role === 'assistant') && x.content.toLowerCase().includes(query))
    if (m) {
      const i = m.content.toLowerCase().indexOf(query)
      out.push({ id: s.id, title: s.title, snippet: m.content.slice(Math.max(0, i - 30), i + 50).replace(/\s+/g, ' ') })
    }
  }
  return out
})

// 导入 Open WebUI 导出的会话 JSON
ipcMain.handle('sessions:importOwui', async () => {
  // 自动化测试：LUNA_IMPORT_OWUI=<json 文件> 时不弹选择框
  const testFile = process.env['LUNA_IMPORT_OWUI']
  const r = testFile ? { canceled: false, filePaths: [testFile] } : await dialog.showOpenDialog({ title: '选择 Open WebUI 导出的会话文件', filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile', 'multiSelections'] })
  if (r.canceled || !r.filePaths.length) return null
  const total = { imported: 0, skipped: 0, empty: 0, errors: [] as string[] }
  for (const p of r.filePaths) {
    try {
      const n = importOpenWebUI(p)
      total.imported += n.imported
      total.skipped += n.skipped
      total.empty += n.empty
    } catch (e: any) {
      total.errors.push(`${basename(p)}：${e?.message ?? e}`)
    }
  }
  return total
})

// 导出为 Markdown
ipcMain.handle('sessions:export', async (_e, id: string) => {
  const s = store.getSession(id)
  if (!s) return null
  const safe = (s.title || '会话').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)
  const r = await dialog.showSaveDialog({ title: '导出会话', defaultPath: join(app.getPath('documents'), `${safe}.md`), filters: [{ name: 'Markdown', extensions: ['md'] }] })
  if (r.canceled || !r.filePath) return null
  const lines = [`# ${s.title}`, '', `导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })}　模型：${s.model ?? ''}`, '']
  for (const m of s.messages) {
    if (m.hidden && !m.compacted) continue
    if (m.role === 'user') {
      lines.push(`## 用户`, '', m.content, '')
      for (const a of m.attachments ?? []) lines.push(`> 附件：${a.name}（${a.chars} 字）`, '')
      for (const im of m.images ?? []) lines.push(`> 图片：${im.file}`, '')
    } else if (m.role === 'assistant') {
      lines.push(`## 助手`, '')
      if (m.reasoning) lines.push('<details><summary>思考过程</summary>', '', m.reasoning, '', '</details>', '')
      for (const t of m.toolCalls ?? []) {
        lines.push(`<details><summary>工具 ${t.name}（${t.status}${t.seconds != null ? `，${t.seconds} 秒` : ''}）</summary>`, '', '```json', t.arguments, '```', '')
        if (t.result) lines.push('```', t.result.slice(0, 4000), '```', '')
        for (const im of t.images ?? []) lines.push(`> 图片：${im.file}`, '')
        lines.push('</details>', '')
      }
      if (m.content) lines.push(m.content, '')
    }
  }
  writeFileSync(r.filePath, lines.join('\n'), 'utf-8')
  return r.filePath
})

// 附件解析：txt / md / 代码直接读，pdf 用 pdf-parse，docx 用 mammoth
ipcMain.handle('files:extract', async (_e, name: string, base64: string) => extractText(name, Buffer.from(base64, 'base64')))

// 文稿面板：选中一段 → 出改后的文字（不替换，界面上确认后再替换）

// 语音：代理到 OpenAI 兼容接口（避免渲染层跨域）
ipcMain.handle('audio:tts', async (_e, text: string) => {
  const s = getSettings()
  if (!s.ttsUrl) return { error: 'no-url' }
  try {
    const r = await fetch(s.ttsUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.apiKey || 'x'}` }, body: JSON.stringify({ model: 'tts-1', input: text.slice(0, 2000), voice: s.ttsVoice || 'default', response_format: 'wav' }), signal: AbortSignal.timeout(120_000) })
    if (!r.ok) return { error: `TTS ${r.status}：${(await r.text()).slice(0, 200)}` }
    const mime = r.headers.get('content-type') || 'audio/wav'
    return { data: Buffer.from(await r.arrayBuffer()).toString('base64'), mime }
  } catch (e: any) {
    return { error: String(e?.message ?? e) }
  }
})
ipcMain.handle('audio:stt', async (_e, base64: string, mime: string) => {
  const s = getSettings()
  if (!s.sttUrl) return { error: '设置 → 语音 里没有配置语音识别接口' }
  try {
    const form = new FormData()
    form.append('file', new Blob([Buffer.from(base64, 'base64')], { type: mime }), mime.includes('webm') ? 'audio.webm' : 'audio.wav')
    form.append('model', 'whisper-1')
    form.append('language', 'auto')
    const r = await fetch(s.sttUrl, { method: 'POST', headers: { Authorization: `Bearer ${s.apiKey || 'x'}` }, body: form, signal: AbortSignal.timeout(120_000) })
    if (!r.ok) return { error: `STT ${r.status}：${(await r.text()).slice(0, 200)}` }
    const j = (await r.json()) as { text?: string }
    return { text: j.text ?? '' }
  } catch (e: any) {
    return { error: String(e?.message ?? e) }
  }
})
ipcMain.handle('audio:voices', async () => {
  const s = getSettings()
  if (!s.ttsUrl) return []
  try {
    const r = await fetch(s.ttsUrl.replace(/\/speech\/?$/, '/voices'), { signal: AbortSignal.timeout(8000) })
    const j = (await r.json()) as any
    const list = Array.isArray(j) ? j : j.voices ?? j.data ?? []
    return list.map((v: any) => (typeof v === 'string' ? v : v.id ?? v.name ?? '')).filter(Boolean)
  } catch {
    return []
  }
})
ipcMain.handle('sessions:deleteMessage', (_e, id: string, messageId: string) => {
  const s = store.getSession(id)
  if (!s) return
  // 删一条用户消息时连同它后面到下一条用户消息之前的回复一起删
  const i = s.messages.findIndex((m) => m.id === messageId)
  if (i < 0) return
  let j = i + 1
  if (s.messages[i].role === 'user') while (j < s.messages.length && !(s.messages[j].role === 'user' && !s.messages[j].hidden)) j++
  else while (j < s.messages.length && s.messages[j].role !== 'user') j++
  s.messages.splice(i, j - i)
  store.saveSession(s)
  return s
})
ipcMain.handle('agent:stop', (_e, sessionId: string) => agent.stop(sessionId))
ipcMain.handle('agent:running', (_e, sessionId: string) => agent.isRunning(sessionId))

ipcMain.handle('mcp:status', () => mcp.status())
ipcMain.handle('mcp:reconnect', () => mcp.reconnectAll())
ipcMain.handle('mcp:tools', () => mcp.modelTools())
ipcMain.handle('mcp:call', (_e, name: string, args: Record<string, unknown>) => mcp.callTool(name, args, { chat_id: 'manual', message_id: randomUUID(), model_id: getSettings().model }))
ipcMain.handle('confirm:answer', (_e, id: string, ok: boolean | null) => confirm.answer(id, ok))

ipcMain.handle('browser:state', () => browser.state())
ipcMain.handle('browser:new', (_e, url?: string) => browser.newTab(url))
ipcMain.handle('browser:close', (_e, id: string) => browser.closeTab(id))
ipcMain.handle('browser:activate', (_e, id: string) => browser.activate(id))
ipcMain.handle('browser:navigate', (_e, id: string, url: string) => browser.navigate(id, url))
ipcMain.handle('browser:action', (_e, id: string, what: 'back' | 'forward' | 'reload' | 'stop') => browser.action(id, what))
ipcMain.handle('browser:bounds', (_e, r: Rect) => browser.setBounds(r))
ipcMain.handle('browser:visible', (_e, v: boolean) => browser.setVisible(v))
ipcMain.handle('browser:devtools', (_e, id: string) => browser.openDevTools(id))
ipcMain.handle('browser:capture', (_e, file: string) => browser.capture(file))
ipcMain.handle('media:listImages', () => {
  // 全局 Artifacts 画廊：列出媒体目录里的图片，按时间新→旧
  try {
    const dir = mediaDir()
    const out: { url: string; file: string; time: number }[] = []
    for (const f of readdirSync(dir)) {
      if (!/\.(png|jpe?g|webp|gif)$/i.test(f)) continue
      let time = 0
      try {
        time = statSync(join(dir, f)).mtimeMs
      } catch {
        /* 忽略 */
      }
      out.push({ url: `luna-media://media/${f}`, file: f, time })
    }
    return out.sort((a, b) => b.time - a.time).slice(0, 300)
  } catch {
    return []
  }
})
ipcMain.handle('browser:captureData', () => browser.captureDataUrl())
ipcMain.handle('browser:startAnnotate', () => browser.startAnnotate())
ipcMain.handle('browser:captureScreen', async () => {
  // 全屏截图：抓整个主显示器（即使浏览器面板隐藏 / 最小化也能截）
  const d = screen.getPrimaryDisplay()
  const sf = d.scaleFactor || 1
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) } })
    const s = sources[0]
    return s && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : null
  } catch {
    return null
  }
})
ipcMain.handle('browser:find', (_e, text: string) => browser.findInPage(text))
ipcMain.handle('browser:stopFind', () => browser.stopFind())
ipcMain.handle('browser:zoom', (_e, delta: number) => browser.zoom(delta))
ipcMain.handle('browser:testProxy', () => browser.testProxy())
ipcMain.handle('browser:viewport', (_e, preset: string) => browser.setViewport(preset))
ipcMain.handle('browser:clearData', () => browser.clearData())
ipcMain.handle('browser:screenshot', async () => {
  const r = await dialog.showSaveDialog({ title: '保存网页截图', defaultPath: join(app.getPath('pictures') || app.getPath('documents'), `venus-${Date.now()}.png`), filters: [{ name: 'PNG 图片', extensions: ['png'] }] })
  if (r.canceled || !r.filePath) return null
  await browser.capture(r.filePath)
  return r.filePath
})
ipcMain.handle('browser:openHtml', async () => {
  const r = await dialog.showOpenDialog({ title: '打开本地网页文件', filters: [{ name: '网页', extensions: ['html', 'htm', 'xhtml', 'svg'] }], properties: ['openFile'] })
  if (r.canceled || !r.filePaths[0]) return null
  const id = browser.newTab('file:///' + r.filePaths[0].replace(/\\/g, '/'))
  return id
})
ipcMain.handle('browser:setSession', (_e, id: string) => browser.setSession(id))
ipcMain.handle('browser:mode', (_e, m: 'tabs' | 'spark') => browser.setMode(m))
ipcMain.handle('browser:sparkReload', () => browser.reloadSpark())
ipcMain.handle('browser:sparkDevtools', () => browser.sparkDevTools())

ipcMain.handle('shell:openExternal', (_e, url: string) => shell.openExternal(url))
ipcMain.handle('dialog:pickImage', async () => {
  const r = await dialog.showOpenDialog({ title: '选择头像图片', filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }], properties: ['openFile'] })
  if (r.canceled || !r.filePaths[0]) return null
  const { readFileSync } = await import('fs')
  const p = r.filePaths[0]
  const ext = p.toLowerCase().split('.').pop()
  const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg'
  return saveMedia(readFileSync(p), mime)
})
ipcMain.handle('dialog:pickFiles', async () => {
  const r = await dialog.showOpenDialog({ title: '添加知识库文件', filters: [{ name: '文本资料', extensions: ['txt', 'md', 'markdown', 'csv', 'json', 'log', 'py', 'ts', 'js', 'cs', 'html', 'xml', 'yaml', 'yml'] }], properties: ['openFile', 'multiSelections'] })
  return r.canceled ? [] : r.filePaths
})
ipcMain.handle('automation:run', (_e, id: string) => automation.run(id))
ipcMain.handle('dialog:pickFolder', async () => {
  const r = await dialog.showOpenDialog({ title: '选择目录', properties: ['openDirectory'] })
  return r.canceled ? null : r.filePaths[0]
})

// 终端面板
ipcMain.handle('terminal:run', (_e, cmd: string) => terminal.run(cmd))
ipcMain.handle('terminal:kill', () => terminal.kill())
ipcMain.handle('terminal:cwd', () => terminal.getCwd())

// 文件面板：列目录 / 读文本（只在本机显示，不经模型）
ipcMain.handle('files:list', (_e, dir: string) => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .map((d) => ({ name: d.name, dir: d.isDirectory(), path: join(dir, d.name) }))
      .filter((x) => !x.name.startsWith('.') && x.name !== 'node_modules')
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'zh-CN'))
  } catch (e: any) {
    return { error: String(e?.message ?? e) }
  }
})
ipcMain.handle('files:read', (_e, p: string) => {
  try {
    if (!existsSync(p)) return { error: '文件不存在' }
    const st = statSync(p)
    if (st.size > 5 * 1024 * 1024) return { error: `文件太大（${(st.size / 1024 / 1024).toFixed(1)} MB）` }
    const buf = readFileSync(p)
    const ext = p.toLowerCase().split('.').pop() ?? ''
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) return { image: `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${buf.toString('base64')}` }
    let bad = 0
    for (const b of buf.subarray(0, 4000)) if (b === 0) bad++
    if (bad > 2) return { error: '二进制文件，无法预览' }
    return { text: buf.toString('utf-8').slice(0, 400_000), size: st.size }
  } catch (e: any) {
    return { error: String(e?.message ?? e) }
  }
})
ipcMain.handle('dialog:message', (_e, msg: string) => dialog.showMessageBox({ message: msg }))
