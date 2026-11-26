/**
 * 本机媒体目录（userData/luna/media）：用户粘贴的图片、工具返回的图片都按 sha1 存一份，
 * 渲染层通过 luna-media://<file> 显示，会话 JSON 里只存引用，不存 base64。
 */
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { nativeImage, net, protocol } from 'electron'
import { pathToFileURL } from 'url'
import type { MediaRef } from '@shared/types'
import { dataDir } from './settings'

export const SCHEME = 'luna-media'

const EXT: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov' }

export function mediaDir(): string {
  const d = join(dataDir(), 'media')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

export function saveMedia(data: Buffer, mime: string, url?: string): MediaRef {
  const sha1 = createHash('sha1').update(data).digest('hex')
  const file = sha1 + (EXT[mime] ?? '.bin')
  const p = join(mediaDir(), file)
  if (!existsSync(p)) writeFileSync(p, data)
  return { sha1, mime, file, url }
}

export function saveDataUrl(dataUrl: string): MediaRef {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl)
  if (!m) throw new Error('不是 base64 data URL')
  return saveMedia(Buffer.from(m[2], 'base64'), m[1])
}

export function readMediaBase64(ref: MediaRef): string | null {
  const p = join(mediaDir(), ref.file)
  if (!existsSync(p)) return null
  return readFileSync(p).toString('base64')
}

/**
 * 给 Spark 同步参考图用的精简版：超过 1024 像素或 600KB 的图缩到 1024 像素以内、转 JPEG，
 * 避免一张 FLUX 的 PNG 就撞上 MCP 4MB 的消息上限。返回 null 表示读不到。
 */
export function readMediaForSync(ref: MediaRef): { data: string; mime: string } | null {
  const p = join(mediaDir(), ref.file)
  if (!existsSync(p)) return null
  const buf = readFileSync(p)
  if (!ref.mime.startsWith('image/') || ref.mime === 'image/gif') return { data: buf.toString('base64'), mime: ref.mime }
  try {
    let img = nativeImage.createFromBuffer(buf)
    const { width, height } = img.getSize()
    if (buf.length <= 600_000 && Math.max(width, height) <= 1024) return { data: buf.toString('base64'), mime: ref.mime }
    if (Math.max(width, height) > 1024) img = width >= height ? img.resize({ width: 1024 }) : img.resize({ height: 1024 })
    return { data: img.toJPEG(85).toString('base64'), mime: 'image/jpeg' }
  } catch {
    return { data: buf.toString('base64'), mime: ref.mime }
  }
}

export function toDataUrl(ref: MediaRef): string | null {
  const b64 = readMediaBase64(ref)
  return b64 ? `data:${ref.mime};base64,${b64}` : null
}

/** app ready 之前调用：注册为标准安全协议，才能在 <img> 里直接用 */
export function registerScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true } }
  ])
}

/** app ready 之后调用 */
export function installProtocol(): void {
  protocol.handle(SCHEME, (req) => {
    // luna-media://media/<file>（standard 协议会把第一段当 host）
    const u = new URL(req.url)
    const file = decodeURIComponent((u.pathname || '').replace(/^\/+/, '')) || u.host
    const safe = file.replace(/[^A-Za-z0-9._-]/g, '')
    const p = join(mediaDir(), safe)
    if (!existsSync(p)) return new Response('not found', { status: 404 })
    return net.fetch(pathToFileURL(p).toString())
  })
}

export function mediaSrc(ref: MediaRef): string {
  return `${SCHEME}://media/${ref.file}`
}
