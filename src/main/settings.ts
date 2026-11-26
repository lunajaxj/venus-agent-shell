/** 设置：保存在 userData/settings.json。 */
import { app } from 'electron'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { DEFAULT_SETTINGS, SEED_SKILLS, type Settings } from '@shared/types'

let cache: Settings | null = null

export function dataDir(): string {
  const d = join(app.getPath('userData'), 'luna')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

function file(): string {
  return join(dataDir(), 'settings.json')
}

export function getSettings(): Settings {
  if (cache) return cache
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf-8'))
    cache = { ...DEFAULT_SETTINGS, ...raw }
    // 旧版本没有的 MCP 服务项补上
    if (!Array.isArray(cache!.mcpServers) || cache!.mcpServers.length === 0) cache!.mcpServers = DEFAULT_SETTINGS.mcpServers
    // 0.2.7 起 Spark A 上有了语音识别服务：旧设置里的空地址只补一次，之后用户清空就保持空
    if (!raw.sttDefaulted) {
      if (!raw.sttUrl) cache!.sttUrl = DEFAULT_SETTINGS.sttUrl
      ;(cache as any).sttDefaulted = true
    }
    // 预置的 Skill：旧设置里每个只补一次，用户删掉后不再加回
    const seen: string[] = Array.isArray(raw.seedSkillsSeen) ? raw.seedSkillsSeen : []
    const add = SEED_SKILLS.filter((k) => !seen.includes(k.name))
    if (add.length) {
      const have = new Set((cache!.skills ?? []).map((k) => k.name))
      cache!.skills = [...(cache!.skills ?? []), ...add.filter((k) => !have.has(k.name))]
      ;(cache as any).seedSkillsSeen = SEED_SKILLS.map((k) => k.name)
    }
  } catch (e) {
    // 读不出来（没有文件是正常的；有文件但 JSON 坏了）就用默认设置，坏文件先备份：否则下次保存会把它整个覆盖掉
    if (existsSync(file())) {
      try {
        copyFileSync(file(), `${file()}.bad-${Date.now()}`)
      } catch {
        /* 备份失败也继续 */
      }
      console.warn('settings.json 读取失败，已备份并改用默认设置', e)
    }
    cache = { ...DEFAULT_SETTINGS }
  }
  return cache!
}

export function saveSettings(patch: Partial<Settings>): Settings {
  cache = { ...getSettings(), ...patch }
  writeFileSync(file(), JSON.stringify(cache, null, 2), 'utf-8')
  return cache
}
