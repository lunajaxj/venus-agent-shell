/**
 * 让模型真的"看视频"：GLM 原生能看视频（vLLM 按每秒 2 帧抽帧），只是之前只有输入框上传这一条路。
 * 这里把本机视频文件 / 网址 / 右侧浏览器里正在放的视频，剪成不超过 20 秒、宽不超过 854 的小 mp4，
 * 由 agent 作为一段视频发给模型（下一步它就能看到连续画面）。
 *
 * 剪辑和转码靠 ffmpeg，按顺序找：环境变量 FFMPEG_PATH、PATH 里的 ffmpeg、之前自动下载的那份、pip install imageio-ffmpeg 自带的；
 * 都没有就第一次用时从 Spark 的更新服务器（/updates/ffmpeg-win-x64.exe，带 sha256 校验）下到 userData/luna/bin，以后一直用它。
 * 连不上 Spark 下不了时：20 MB 以内的 mp4 / mov 整段直接发；网页里的流媒体（blob:）退回成几张截帧。
 */
import { execFile, spawn } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import { session, type WebContents } from 'electron'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { extname, join } from 'path'
import { fileURLToPath } from 'url'
import { PassThrough } from 'stream'
import { createGunzip } from 'zlib'
import * as browser from './browser'
import { dataDir } from './settings'
import { feedUrl } from './updater'

export const MAX_SECONDS = 20
/** 不剪、整段直接发的上限 */
const RAW_MAX = 20 * 1024 * 1024
const DOWNLOAD_MAX = 300 * 1024 * 1024
const RAW_MIME: Record<string, string> = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime' }

export interface WatchResult {
  text: string
  media: { data: string; mime: string }[]
}

let ffmpegPath: string | null = null

function run(cmd: string, args: string[], timeoutMs = 15_000): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((res) => execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (e, out, err) => res({ ok: !e, out: String(out ?? ''), err: String(err ?? '') })))
}

/** Spark 更新服务器上的 ffmpeg（和 Venus 安装包放在一起），下到这里 */
const FFMPEG_NAME = 'ffmpeg-win-x64.exe'
const localFfmpeg = (): string => join(dataDir(), 'bin', FFMPEG_NAME)
/** 正在下载时，同时来的调用等同一次下载 */
let downloading: Promise<string | null> | null = null

/** 找 ffmpeg；找到就记住，没找到下次再找（用户可能刚装上、Spark 可能刚连上）。onStatus 报下载进度 */
export async function findFfmpeg(onStatus?: (msg: string) => void): Promise<string | null> {
  if (ffmpegPath) return ffmpegPath
  for (const c of [process.env.FFMPEG_PATH, 'ffmpeg', localFfmpeg()].filter(Boolean) as string[]) {
    if ((c === 'ffmpeg' || existsSync(c)) && (await run(c, ['-version'])).ok) return (ffmpegPath = c)
  }
  for (const py of ['python', 'py', 'python3']) {
    const r = await run(py, ['-c', 'import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())'])
    const p = r.out.trim()
    if (r.ok && p && existsSync(p)) return (ffmpegPath = p)
  }
  downloading ??= downloadFfmpeg(onStatus).finally(() => (downloading = null))
  const p = await downloading
  return p ? (ffmpegPath = p) : null
}

/** 从 Spark 下载 ffmpeg：先取 .sha256，边下边算哈希，对上了才放到 userData/luna/bin */
async function downloadFfmpeg(onStatus?: (msg: string) => void): Promise<string | null> {
  const feed = feedUrl()
  if (!feed || process.platform !== 'win32') return null
  const dest = localFfmpeg()
  const part = dest + '.part'
  try {
    const want = (await (await fetch(feed + FFMPEG_NAME + '.sha256', { signal: AbortSignal.timeout(8000) })).text()).trim().split(/\s+/)[0].toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(want)) throw new Error('Spark 上没有 ffmpeg 的校验文件')
    // 优先下 gzip 版（84 MB → 30 MB，走 ZeroTier 时快得多），边下边解压；没有 .gz 就下原文件。校验的是解压后的 exe
    const timeout = AbortSignal.timeout(15 * 60_000)
    let r = await fetch(feed + FFMPEG_NAME + '.gz', { signal: timeout })
    const gz = r.ok
    if (!gz) r = await fetch(feed + FFMPEG_NAME, { signal: timeout })
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`)
    const total = Number(r.headers.get('content-length') || 0)
    mkdirSync(join(dataDir(), 'bin'), { recursive: true })
    const hash = createHash('sha256')
    const out = createWriteStream(part)
    const sink = gz ? createGunzip() : new PassThrough()
    sink.on('data', (c: Buffer) => hash.update(c))
    sink.pipe(out)
    const finished = new Promise<void>((res, rej) => {
      out.on('finish', () => res())
      out.on('error', rej)
      sink.on('error', rej)
    })
    const reader = r.body.getReader()
    let got = 0
    let shown = -1
    onStatus?.(`第一次看视频：正在从 Spark 下载 ffmpeg（${total ? Math.round(total / 1024 / 1024) + ' MB' : '约 30 MB'}，只下这一次）…`)
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      got += value.length
      if (!sink.write(value)) await new Promise<void>((res) => sink.once('drain', () => res()))
      const pct = total ? Math.floor((got / total) * 10) * 10 : -1
      if (pct > shown) {
        shown = pct
        if (pct > 0 && pct < 100) onStatus?.(`下载 ffmpeg ${pct}%`)
      }
    }
    sink.end()
    await finished
    if (hash.digest('hex') !== want) throw new Error('下载的 ffmpeg 校验不对（sha256 不一致），已丢弃')
    renameSync(part, dest)
    if (!(await run(dest, ['-version'])).ok) throw new Error('下载的 ffmpeg 运行不了')
    onStatus?.('ffmpeg 下载好了，以后不用再下')
    return dest
  } catch (e: any) {
    rmSync(part, { force: true })
    onStatus?.(`ffmpeg 自动下载失败：${String(e?.message ?? e).slice(0, 200)}`)
    console.warn('下载 ffmpeg 失败', e)
    return null
  }
}

function ffmpeg(ff: string, args: string[], timeoutMs = 180_000): Promise<{ ok: boolean; err: string }> {
  return new Promise((res) => {
    const p = spawn(ff, ['-hide_banner', '-y', ...args], { windowsHide: true })
    let err = ''
    p.stderr.on('data', (d) => (err = (err + String(d)).slice(-6000)))
    const t = setTimeout(() => p.kill(), timeoutMs)
    p.on('error', (e) => {
      clearTimeout(t)
      res({ ok: false, err: String(e) })
    })
    p.on('close', (code) => {
      clearTimeout(t)
      res({ ok: code === 0, err })
    })
  })
}

/** 用 ffmpeg -i 的输出读时长（不需要 ffprobe） */
async function duration(ff: string, file: string): Promise<number> {
  const r = await ffmpeg(ff, ['-i', file], 30_000)
  const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(r.err)
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0
}

const SCALE = "scale='trunc(min(854,iw)/2)*2':-2"
/**
 * 输出固定 16fps。不能降帧：vLLM 的 GLM 视频预处理对 30 秒内的视频按每秒 6 帧取帧，
 * 源视频低于 6fps 时会重复取同一帧再去重，占位符数对不上（"assign N multimodal tokens to 2N placeholders"），
 * 整个推理引擎直接崩溃。低帧率的源（边放边录的截帧每秒 2 张）用 fps 滤镜复制帧补齐；token 数只看时长，不看帧率。
 */
const FPS = 'fps=16'

/** 剪 [start, start+seconds)，去掉声音（模型听不到），转成小 mp4 */
async function clip(ff: string, input: string, start: number, seconds: number, out: string): Promise<string> {
  const r = await ffmpeg(ff, ['-ss', String(start), '-i', input, '-t', String(seconds), '-an', '-vf', `${SCALE},${FPS}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out])
  if (!r.ok || !existsSync(out)) throw new Error(`ffmpeg 剪辑失败：${r.err.split('\n').slice(-4).join(' ').slice(0, 300)}`)
  return out
}

const fmt = (n: number): string => (Math.round(n * 10) / 10).toString()

/** 本机文件或下载好的临时文件 → 视频片段 */
async function fromFile(file: string, label: string, start: number, seconds: number, tmp: string, onStatus?: (msg: string) => void): Promise<WatchResult> {
  const ff = await findFfmpeg(onStatus)
  const size = statSync(file).size
  if (!ff) {
    const mime = RAW_MIME[extname(file).toLowerCase()]
    if (mime && size <= RAW_MAX && start === 0) {
      return { text: `[看视频] ${label}：这台电脑没有 ffmpeg、也没能从 Spark 自动下载，整段原样发给你了（${(size / 1024 / 1024).toFixed(1)} MB；长视频会抽帧很稀，只看得清大概）。下一步你就能看到这段视频的画面（只有画面，没有声音）。`, media: [{ data: readFileSync(file).toString('base64'), mime }] }
    }
    return { text: `[看视频] ${label}：这台电脑没有 ffmpeg，从 Spark 自动下载也失败了，没法剪辑或转码${mime ? '' : `（${extname(file) || '这种格式'}只支持 mp4 / mov 直接发）`}${size > RAW_MAX ? `，文件 ${(size / 1024 / 1024).toFixed(1)} MB 超过直接发送的 20 MB` : ''}${start ? '，也不能从中间开始看' : ''}。请告诉用户：确认能连上 Spark 后再试一次（会自动下载 ffmpeg），或者自己装 ffmpeg（加进 PATH）；或者让用户自己剪一段 20 秒内的 mp4 拖进输入框。`, media: [] }
  }
  const total = await duration(ff, file)
  if (total && start >= total) return { text: `[看视频] ${label}：视频只有 ${fmt(total)} 秒，start=${start} 超出了。`, media: [] }
  const len = Math.min(seconds, total ? total - start : seconds)
  const out = await clip(ff, file, start, len, join(tmp, 'clip.mp4'))
  const more = total && start + len < total - 0.5 ? `原视频共 ${fmt(total)} 秒，这次看的是 ${fmt(start)}–${fmt(start + len)} 秒；要看后面的，再调用一次并把 start 设为 ${fmt(start + len)}。` : total ? `原视频共 ${fmt(total)} 秒，这次从 ${fmt(start)} 秒看到结尾。` : ''
  return { text: `[看视频] ${label}：${more}已剪成小视频发给你，下一步你就能看到连续画面（只有画面，没有声音）。按时间顺序如实描述看到的内容，看不清的地方直说。`, media: [{ data: readFileSync(out).toString('base64'), mime: 'video/mp4' }] }
}

async function download(url: string, tmp: string, referer?: string): Promise<string> {
  // 用内嵌浏览器的会话下载：带上用户在右侧浏览器里的登录 cookie
  const ses = session.fromPartition(browser.PARTITION)
  const r = await ses.fetch(url, { headers: referer ? { Referer: referer } : undefined, signal: AbortSignal.timeout(180_000) })
  if (!r.ok) throw new Error(`下载失败 HTTP ${r.status}`)
  const len = Number(r.headers.get('content-length') || 0)
  if (len > DOWNLOAD_MAX) throw new Error(`文件 ${(len / 1024 / 1024).toFixed(0)} MB，太大了（上限 300 MB）`)
  const buf = Buffer.from(await r.arrayBuffer())
  if (buf.length > DOWNLOAD_MAX) throw new Error('文件太大了（上限 300 MB）')
  const ext = extname(new URL(url).pathname).toLowerCase() || '.mp4'
  const f = join(tmp, `src${ext.length <= 5 ? ext : '.mp4'}`)
  writeFileSync(f, buf)
  return f
}

interface PageVideo {
  src: string
  dur: number
  cur: number
  paused: boolean
  x: number
  y: number
  w: number
  h: number
}

/** 页面上最大的那个 <video>（只看顶层页面，iframe 里的嵌入播放器拿不到） */
const PICK_JS = `(() => {
  const area = (v) => { const r = v.getBoundingClientRect(); return r.width * r.height }
  // 标签在后台没显示时布局尺寸都是 0，这时按视频本身的分辨率挑
  const vs = [...document.querySelectorAll('video')].filter((v) => area(v) > 1600 || v.videoWidth > 40)
  vs.sort((a, b) => area(b) - area(a) || b.videoWidth * b.videoHeight - a.videoWidth * a.videoHeight)
  window.__venusVideo = vs[0] || null
  if (!vs[0]) return null
  const v = vs[0]
  v.scrollIntoView({ block: 'center', inline: 'center' })
  const r = v.getBoundingClientRect()
  return { src: v.currentSrc || v.src || '', dur: isFinite(v.duration) ? v.duration : 0, cur: v.currentTime, paused: v.paused, x: r.left, y: r.top, w: r.width, h: r.height }
})()`

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 流媒体（blob: / MSE）下载不了：边放边截视频那块区域，每秒 2 张，再拼成视频（没有 ffmpeg 就给几张截帧） */
async function record(wc: WebContents, v: PageVideo, start: number | undefined, seconds: number, tmp: string, onStatus?: (msg: string) => void): Promise<WatchResult> {
  await wc.executeJavaScript(`(async () => { const v = window.__venusVideo; if (!v) return; v.muted = true; ${start != null ? `v.currentTime = ${start};` : ''} try { await v.play() } catch {} })()`, true)
  await sleep(400)
  const z = wc.getZoomFactor()
  const rect = { x: Math.max(0, Math.round(v.x * z)), y: Math.max(0, Math.round(v.y * z)), width: Math.max(2, Math.round(v.w * z)), height: Math.max(2, Math.round(v.h * z)) }
  const frames: Buffer[] = []
  const t0 = await wc.executeJavaScript('window.__venusVideo ? window.__venusVideo.currentTime : 0', true).catch(() => 0)
  for (let i = 0; i < seconds * 2; i++) {
    const t = Date.now()
    try {
      const img = await wc.capturePage(rect)
      if (!img.isEmpty()) frames.push(img.toJPEG(80))
    } catch {
      /* 这一帧截不到 */
    }
    const ended = await wc.executeJavaScript('window.__venusVideo ? window.__venusVideo.ended : true', true).catch(() => true)
    if (ended) break
    await sleep(Math.max(0, 500 - (Date.now() - t)))
  }
  const t1 = await wc.executeJavaScript(`(() => { const v = window.__venusVideo; if (!v) return 0; ${v.paused ? 'v.pause();' : ''} return v.currentTime })()`, true).catch(() => 0)
  if (!frames.length) return { text: '[看视频] 网页里的视频截不到画面：右侧浏览器可能没显示这个会话的标签，或者视频有版权保护（截出来是黑的）。请用户切到这个会话、让视频露出来再试，或把视频文件 / 链接发过来。', media: [] }
  const same = frames.every((f) => f.equals(frames[0]))
  const span = `网页视频 ${fmt(Number(t0))}–${fmt(Number(t1))} 秒${v.dur ? `（全长 ${fmt(v.dur)} 秒）` : ''}`
  const warn = same ? '注意：截到的每一帧都一样，视频可能没在播放、在缓冲，或者右侧浏览器被挡住了。' : ''
  const ff = await findFfmpeg(onStatus)
  if (ff) {
    frames.forEach((f, i) => writeFileSync(join(tmp, `f${String(i).padStart(3, '0')}.jpg`), f))
    const out = join(tmp, 'rec.mp4')
    const r = await ffmpeg(ff, ['-framerate', '2', '-i', join(tmp, 'f%03d.jpg'), '-vf', `${SCALE},${FPS}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', out])
    if (r.ok && existsSync(out)) return { text: `[看视频] ${span}：这是流媒体，没法直接下载，我边放边录了 ${frames.length} 帧（每秒 2 帧）拼成视频发给你，下一步就能看到（只有画面，没有声音）。${warn}`, media: [{ data: readFileSync(out).toString('base64'), mime: 'video/mp4' }] }
  }
  const pick = frames.length <= 8 ? frames : Array.from({ length: 8 }, (_, i) => frames[Math.round((i * (frames.length - 1)) / 7)])
  return { text: `[看视频] ${span}：这是流媒体，没法直接下载${ff ? '，拼视频失败' : '，这台电脑也没有 ffmpeg 拼视频'}，只能给你按时间顺序均匀挑的 ${pick.length} 张截帧（从 ${frames.length} 帧里挑）。${warn}`, media: pick.map((f) => ({ data: f.toString('base64'), mime: 'image/jpeg' })) }
}

/**
 * 入口。三选一：path（本机文件，调用方已检查过允许的目录）、url（http/https）、fromPage（右侧浏览器当前页里的视频）。
 * start：从第几秒开始（默认 0；fromPage 不填就从当前播放位置录）；seconds：看多长，最多 20 秒。
 */
export async function watch(opts: { path?: string; url?: string; fromPage?: boolean; start?: number; seconds?: number; onStatus?: (msg: string) => void }): Promise<WatchResult> {
  const st = opts.onStatus
  const seconds = Math.min(MAX_SECONDS, Math.max(1, Number(opts.seconds) || MAX_SECONDS))
  const start = opts.start != null && Number.isFinite(Number(opts.start)) ? Math.max(0, Number(opts.start)) : undefined
  const tmp = join(tmpdir(), `venus-video-${randomUUID().slice(0, 8)}`)
  mkdirSync(tmp, { recursive: true })
  try {
    if (opts.path) {
      if (!existsSync(opts.path)) return { text: `[看视频] 文件不存在：${opts.path}`, media: [] }
      return await fromFile(opts.path, opts.path, start ?? 0, seconds, tmp, st)
    }
    if (opts.url) {
      if (!/^https?:\/\//i.test(opts.url)) return { text: '[看视频] url 只支持 http / https 网址；网页里正在放的视频用 from_page=true。', media: [] }
      return await fromFile(await download(opts.url, tmp), opts.url, start ?? 0, seconds, tmp, st)
    }
    if (opts.fromPage) {
      const wc = browser.toolWebContents()
      if (!wc) return { text: '[看视频] 右侧浏览器没有打开的页面。', media: [] }
      const v = (await wc.executeJavaScript(PICK_JS, true)) as PageVideo | null
      if (!v) return { text: `[看视频] 当前页面（${wc.getURL()}）顶层没找到 <video>。嵌在 iframe 里的播放器拿不到：可以先用 browser_eval 找到 iframe 的 src，用 browser_open 打开它再试。`, media: [] }
      await sleep(300)
      const fresh = ((await wc.executeJavaScript(PICK_JS, true)) as PageVideo | null) ?? v
      if (/^file:/i.test(fresh.src)) {
        const f = fileURLToPath(fresh.src)
        if (existsSync(f)) return await fromFile(f, f, start ?? (fresh.cur > 1 ? Math.floor(fresh.cur) : 0), seconds, tmp, st)
      }
      if (/^https?:/i.test(fresh.src)) {
        try {
          return await fromFile(await download(fresh.src, tmp, wc.getURL()), `网页视频 ${fresh.src.slice(0, 120)}`, start ?? (fresh.cur > 1 ? Math.floor(fresh.cur) : 0), seconds, tmp, st)
        } catch {
          /* 下载不了（防盗链、过期）就边放边录 */
        }
      }
      return await record(wc, fresh, start, seconds, tmp, st)
    }
    return { text: '[看视频] 要给 path（本机文件）、url（视频网址）或 from_page=true（右侧浏览器里正在放的视频）其中一个。', media: [] }
  } catch (e: any) {
    return { text: `[看视频] 失败：${String(e?.message ?? e).slice(0, 400)}`, media: [] }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * 用户从输入框上传的视频：统一转成 16fps、宽不超过 854 的 mp4（低于 6fps 的视频会让 GLM 引擎崩溃，见 FPS）。
 * 没有 ffmpeg 会先从 Spark 自动下载；下不了或转码失败就原样返回。
 */
export async function normalizeUpload(dataUrl: string): Promise<string> {
  const m = /^data:(video\/[^;]+);base64,(.*)$/s.exec(dataUrl)
  if (!m) return dataUrl
  const ff = await findFfmpeg()
  if (!ff) return dataUrl
  const tmp = join(tmpdir(), `venus-video-${randomUUID().slice(0, 8)}`)
  mkdirSync(tmp, { recursive: true })
  try {
    const src = join(tmp, 'in' + (m[1] === 'video/quicktime' ? '.mov' : '.mp4'))
    writeFileSync(src, Buffer.from(m[2], 'base64'))
    const out = join(tmp, 'out.mp4')
    const r = await ffmpeg(ff, ['-i', src, '-t', String(MAX_SECONDS), '-an', '-vf', `${SCALE},${FPS}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out])
    return r.ok && existsSync(out) ? 'data:video/mp4;base64,' + readFileSync(out).toString('base64') : dataUrl
  } catch {
    return dataUrl
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
