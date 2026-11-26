/**
 * 账户：登录 Spark A 上的账户服务（/auth/*），token 存在设置里。
 * authUrl 为空 = 不启用账户（单机模式）。
 */
import { getSettings, saveSettings } from './settings'
import type { AuthUser } from '@shared/types'

export function authBase(): string {
  const s = getSettings()
  if (s.authUrl?.trim()) return s.authUrl.trim().replace(/\/+$/, '')
  const spark = s.mcpServers.find((m) => m.name === 'spark') ?? s.mcpServers[0]
  if (!spark?.url) return ''
  try {
    const u = new URL(spark.url)
    return `${u.protocol}//${u.host}`
  } catch {
    return ''
  }
}

function headers(): Record<string, string> {
  const t = getSettings().authToken
  return { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}) }
}

async function call(path: string, init?: RequestInit): Promise<any> {
  const base = authBase()
  if (!base) throw new Error('没有配置账户服务地址')
  const r = await fetch(base + path, { ...init, headers: { ...headers(), ...(init?.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(10_000) })
  const j: any = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
  return j
}

export async function login(username: string, password: string): Promise<AuthUser> {
  const j = await call('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) })
  saveSettings({ authToken: j.token, authUser: j.user })
  return j.user
}

export function logout(): void {
  saveSettings({ authToken: '', authUser: null })
}

/** 启动时校验 token；返回 null 表示需要登录（账户功能启用时） */
export async function me(): Promise<{ enabled: boolean; user: AuthUser | null; error?: string }> {
  const s = getSettings()
  if (!s.authEnabled) return { enabled: false, user: null }
  if (!s.authToken) return { enabled: true, user: null }
  try {
    const j = await call('/auth/me')
    saveSettings({ authUser: j.user })
    return { enabled: true, user: j.user }
  } catch (e: any) {
    const msg = String(e?.message ?? e)
    // 服务连不上时沿用本地缓存的用户，不把人锁在外面；明确 401 才要求重新登录
    if (/401|未登录|过期/.test(msg)) {
      saveSettings({ authToken: '', authUser: null })
      return { enabled: true, user: null, error: msg }
    }
    return { enabled: true, user: s.authUser ?? null, error: `账户服务暂时连不上：${msg}` }
  }
}

export async function changePassword(oldPw: string, newPw: string): Promise<void> {
  await call('/auth/password', { method: 'POST', body: JSON.stringify({ old: oldPw, new: newPw }) })
}

export async function listUsers(): Promise<AuthUser[]> {
  return (await call('/auth/users')).users
}

export async function upsertUser(u: { username: string; password?: string; role: string; display?: string; enabled?: boolean }): Promise<AuthUser> {
  return (await call('/auth/users', { method: 'POST', body: JSON.stringify(u) })).user
}

export async function deleteUser(name: string): Promise<void> {
  await call(`/auth/users/${encodeURIComponent(name)}`, { method: 'DELETE' })
}
