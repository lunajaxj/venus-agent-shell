/**
 * 自动更新：从 Spark A 的 /updates/ 取 latest.yml（electron-updater generic 源）。
 * 规则："不更新不能用"——服务端 /updates/info 给出 minVersion，本机版本低于它时渲染层弹出不可关闭的更新框，
 * 点"更新"下载安装包并重启安装。开发模式（未打包）只提示不拦截。
 */
import { app, BrowserWindow } from 'electron'
import { autoUpdater } from 'electron-updater'
import semver from 'semver'
import { getSettings } from './settings'
import type { UpdateState } from '@shared/types'

let win: BrowserWindow | null = null
const state: UpdateState = { current: app.getVersion(), latest: '', minVersion: '', mustUpdate: false, available: false, downloading: false, percent: 0, downloaded: false, feed: '' }
let timer: NodeJS.Timeout | null = null

function emit(): void {
  win?.webContents.send('update:state', { ...state })
}

/** 更新源：取 MCP 设置里 spark 服务的主机，拼成 http://host:8800/updates/ */
export function feedUrl(): string {
  const s = getSettings()
  const spark = s.mcpServers.find((m) => m.name === 'spark') ?? s.mcpServers[0]
  if (!spark?.url) return ''
  try {
    const u = new URL(spark.url)
    return `${u.protocol}//${u.host}/updates/`
  } catch {
    return ''
  }
}

export function attach(w: BrowserWindow): void {
  win = w
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.logger = null
  autoUpdater.on('update-available', (info) => {
    state.available = true
    state.latest = info.version
    emit()
  })
  autoUpdater.on('update-not-available', () => {
    state.available = false
    emit()
  })
  autoUpdater.on('download-progress', (p) => {
    state.downloading = true
    state.percent = Math.round(p.percent)
    emit()
  })
  autoUpdater.on('update-downloaded', () => {
    state.downloading = false
    state.downloaded = true
    state.percent = 100
    emit()
  })
  autoUpdater.on('error', (e) => {
    state.error = String(e?.message ?? e).slice(0, 300)
    state.downloading = false
    emit()
  })
  check().catch(() => undefined)
  if (timer) clearInterval(timer)
  timer = setInterval(() => check().catch(() => undefined), 60 * 60 * 1000)
}

export async function check(): Promise<UpdateState> {
  state.error = undefined
  state.feed = feedUrl()
  if (!state.feed) return { ...state }
  // 1. 版本门槛：服务端 /updates/info
  try {
    const r = await fetch(state.feed + 'info', { signal: AbortSignal.timeout(8000) })
    const j = (await r.json()) as { version?: string; minVersion?: string }
    state.latest = j.version || ''
    state.minVersion = j.minVersion || ''
    const cur = semver.coerce(state.current)?.version ?? state.current
    state.mustUpdate = !!state.minVersion && semver.valid(semver.coerce(state.minVersion)) != null && semver.lt(cur, semver.coerce(state.minVersion)!.version)
    state.available = !!state.latest && semver.valid(semver.coerce(state.latest)) != null && semver.lt(cur, semver.coerce(state.latest)!.version)
  } catch (e: any) {
    state.error = `检查更新失败：${String(e?.message ?? e).slice(0, 120)}`
    emit()
    return { ...state }
  }
  // 2. 打包版才走 electron-updater（开发模式没有 app-update.yml）
  if (app.isPackaged && state.available) {
    try {
      autoUpdater.setFeedURL({ provider: 'generic', url: state.feed })
      await autoUpdater.checkForUpdates()
    } catch (e: any) {
      state.error = `更新源错误：${String(e?.message ?? e).slice(0, 160)}`
    }
  }
  emit()
  return { ...state }
}

export async function download(): Promise<UpdateState> {
  if (!app.isPackaged) {
    state.error = '开发模式不能自动更新，请重新 npm run dev'
    emit()
    return { ...state }
  }
  try {
    state.downloading = true
    state.percent = 0
    emit()
    autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl() })
    await autoUpdater.checkForUpdates()
    await autoUpdater.downloadUpdate()
  } catch (e: any) {
    state.downloading = false
    state.error = `下载失败：${String(e?.message ?? e).slice(0, 200)}`
    emit()
  }
  return { ...state }
}

export function install(): void {
  if (state.downloaded) autoUpdater.quitAndInstall(false, true)
}

export function get(): UpdateState {
  return { ...state }
}
