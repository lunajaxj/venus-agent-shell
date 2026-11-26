/**
 * Spark 抓不到的网页由 Venus 在后台用隐藏窗口补读：和右侧内嵌浏览器共用同一个会话（PARTITION），所以用户在那个浏览器里
 * 登录过的站（知乎等）这里也是登录状态，代理设置也一样。窗口不显示、静音、不让弹窗。
 * YouTube 视频页单独处理：从页面源码（ytInitialPlayerResponse）取标题、频道、时长、简介和字幕全文；
 * 字幕接口拿不到时点开页面上的「文字稿」面板读。
 */
import { BrowserWindow } from 'electron'
import { PARTITION } from './browser'
import { applyRescued, failedUrls, YT_RE, type Rescued } from './pageRescueCore'
import { blockedHint, blockKind, isPaywalled } from './pageBlock'

const EXTRACT_JS = `(() => {
  const pick = (sel) => { const e = document.querySelector(sel); return e ? e.innerText : '' };
  let t = '';
  for (const s of ['article', 'main', '[role=main]']) { const x = pick(s); if (x && x.trim().length >= 400) { t = x; break } }
  if (!t) t = document.body ? document.body.innerText : '';
  return { title: document.title || '', text: t.replace(/\\n{3,}/g, '\\n\\n').slice(0, 60000) };
})()`

/** 源码里的播放信息 + 字幕（优先人工中文 → 人工英文 → 其它人工 → 自动生成中文 → 自动生成英文 → 第一条） */
const YT_JS = `(async () => {
  let pr = window.ytInitialPlayerResponse;
  if (!pr || !pr.videoDetails) {
    const m = document.documentElement.innerHTML.match(/ytInitialPlayerResponse\\s*=\\s*(\\{.+?\\});\\s*(?:var |<\\/script)/s);
    try { pr = m ? JSON.parse(m[1]) : null } catch (e) { pr = null }
  }
  if (!pr || !pr.videoDetails) return null;
  const d = pr.videoDetails;
  const tracks = (((pr.captions || {}).playerCaptionsTracklistRenderer || {}).captionTracks) || [];
  const f = (p) => tracks.find(p);
  const t = f(x => /^zh/.test(x.languageCode) && x.kind !== 'asr') || f(x => /^en/.test(x.languageCode) && x.kind !== 'asr') || f(x => x.kind !== 'asr')
    || f(x => /^zh/.test(x.languageCode)) || f(x => /^en/.test(x.languageCode)) || tracks[0];
  let transcript = '', lang = '';
  if (t) {
    lang = ((t.name && (t.name.simpleText || (t.name.runs || []).map(r => r.text).join(''))) || t.languageCode) + (t.kind === 'asr' ? '，自动生成' : '');
    try {
      const r = await fetch(t.baseUrl + (t.baseUrl.includes('fmt=') ? '' : '&fmt=json3'), { credentials: 'include' });
      const body = await r.text();
      if (body) {
        const j = JSON.parse(body);
        transcript = (j.events || []).map(e => (e.segs || []).map(s => s.utf8 || '').join('')).join('').replace(/\\s*\\n\\s*/g, ' ').trim();
      }
    } catch (e) {}
  }
  return { videoId: d.videoId || '', title: d.title || '', author: d.author || '', seconds: Number(d.lengthSeconds) || 0, views: d.viewCount || '', desc: d.shortDescription || '',
           transcript, lang, tracks: tracks.length, live: !!d.isLiveContent };
})()`

/** 字幕接口返回空（YouTube 有时要求额外的校验参数）时：展开简介、点「文字稿 / Show transcript」，读面板里的逐句文字 */
const YT_PANEL_JS = `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const ex = document.querySelector('#description-inline-expander #expand, tp-yt-paper-button#expand, #expand');
  if (ex) { ex.click(); await sleep(800) }
  const re = /transcript|文字稿|转写|字幕记录|文字記錄|轉錄/i;
  const btn = [...document.querySelectorAll('button, ytd-button-renderer, yt-button-shape')].find(b => re.test((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')));
  if (!btn) return '';
  (btn.querySelector('button') || btn).click();
  for (let i = 0; i < 24; i++) {
    await sleep(500);
    const segs = [...document.querySelectorAll('ytd-transcript-segment-renderer, transcript-segment-view-model')];
    if (segs.length) return segs.map(s => ((s.querySelector('.segment-text, yt-formatted-string, span') || s).innerText || '').trim()).filter(Boolean).join(' ');
  }
  return '';
})()`

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
/** 页面里的脚本、调试命令都可能卡住（页面还没加载、被弹窗挡住）：每一步都限时，超时当作没结果 */
function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), sleep(ms).then(() => fallback)])
}

function hidden(): BrowserWindow {
  const w = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  })
  w.webContents.setAudioMuted(true)
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  return w
}

function fmtTime(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

/** 让播放器自己去取字幕：静音播放、跳过广告、打开字幕（CC），再切到中文 / 英文轨。播放器的字幕请求带着它现场算的校验参数，
 * 我们直接去取会拿到空内容，所以由 readYouTube 用调试接口截获播放器收到的字幕响应。返回诊断文字。 */
const YT_CC_JS = `(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const p = document.getElementById('movie_player');
  if (!p) return 'no player';
  try { p.mute() } catch (e) {}
  const v = document.querySelector('video');
  if (v) { v.muted = true; v.play().catch(() => {}) }
  try { p.playVideo() } catch (e) {}
  await sleep(1500);
  for (let i = 0; i < 15 && document.querySelector('.ad-showing'); i++) {
    const sk = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern');
    if (sk) sk.click();
    await sleep(1000);
  }
  try { p.loadModule('captions') } catch (e) {}
  const b = document.querySelector('.ytp-subtitles-button');
  if (b && b.getAttribute('aria-pressed') !== 'true') b.click();
  await sleep(800);
  let list = [];
  try { list = p.getOption('captions', 'tracklist') || [] } catch (e) {}
  const f = (q) => list.find(q);
  const want = f(t => /^zh/.test(t.languageCode) && !t.kind) || f(t => /^en/.test(t.languageCode) && !t.kind) || f(t => /^zh/.test(t.languageCode)) || f(t => /^en/.test(t.languageCode));
  if (want) { try { p.setOption('captions', 'track', want) } catch (e) {} }
  return 'cc=' + !!b + ' ad=' + !!document.querySelector('.ad-showing') + ' tracks=' + list.map(t => t.languageCode + (t.kind ? '/' + t.kind : '')).join(',') + ' want=' + (want ? want.languageCode : '');
})()`

const SKIP_AD_JS = `(() => { const s = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern'); if (s) s.click(); const v = document.querySelector('video'); if (v && v.paused) v.play().catch(() => {}); return !!document.querySelector('.ad-showing') })()`

/** 字幕响应（json3 / srv3 XML / vtt）转成连续文字 */
export function parseCaption(body: string): string {
  const t = (body || '').trim()
  if (!t) return ''
  if (t.startsWith('{')) {
    try {
      const j = JSON.parse(t) as { events?: { segs?: { utf8?: string }[] }[] }
      // 每个事件是一行字幕，行与行之间补空格（不然英文会粘成 "it.Uh"）；中文多出的空格无伤大雅
      return (j.events ?? []).map((e) => (e.segs ?? []).map((x) => x.utf8 ?? '').join('')).join(' ').replace(/\s+/g, ' ').trim()
    } catch {
      return ''
    }
  }
  if (t.startsWith('WEBVTT')) return t.split('\n').filter((l) => l && !/-->|^WEBVTT|^\d+$|^(Kind|Language):/.test(l)).join(' ').replace(/<[^>]+>/g, '').trim()
  return t
    .replace(/<\/(p|text)>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

async function readYouTube(url: string, timeoutMs: number, diag: string[] = []): Promise<Rescued | null> {
  const w = hidden()
  const wc = w.webContents
  // 截获播放器自己发的字幕请求的响应
  // 每条字幕响应记下网址：广告也有字幕，只要网址里 v= 是这个视频的
  const captions: { url: string; body: string }[] = []
  const pending = new Map<string, string>()
  // 先开始加载再挂调试接口（空白页上发调试命令会一直等）
  const loading = w.loadURL(url).catch(() => undefined)
  try {
    wc.debugger.attach('1.3')
    await within(wc.debugger.sendCommand('Network.enable'), 5000, undefined)
    wc.debugger.on('message', (_e, method: string, params: any) => {
      if (method === 'Network.responseReceived' && /\/api\/timedtext/.test(params?.response?.url ?? '')) {
        pending.set(params.requestId, params.response.url)
        diag.push(`字幕请求 ${params.response.status}${/[?&]pot=/.test(params.response.url) ? '（带校验参数）' : ''}`)
      }
      if (method === 'Network.loadingFinished' && pending.has(params?.requestId)) {
        const u = pending.get(params.requestId) ?? ''
        pending.delete(params.requestId)
        wc.debugger
          .sendCommand('Network.getResponseBody', { requestId: params.requestId })
          .then((r: any) => captions.push({ url: u, body: r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body }))
          .catch(() => undefined)
      }
    })
  } catch (e) {
    diag.push('调试接口不可用：' + String(e))
  }
  try {
    await Promise.race([loading, sleep(timeoutMs)])
    let info: any = null
    for (let i = 0; i < 6 && !info; i++) {
      info = await within(wc.executeJavaScript(YT_JS, true), 12_000, null)
      if (!info) await sleep(1000)
    }
    if (!info) {
      diag.push('页面里没有播放信息（ytInitialPlayerResponse）')
      return null
    }
    diag.push(`源码：${info.title}，字幕轨 ${info.tracks} 条，直接取字幕 ${info.transcript ? info.transcript.length + ' 字' : '为空'}`)
    let transcript: string = info.transcript || ''
    let how = info.lang ? `字幕（${info.lang}）` : '字幕'
    if (!transcript && info.tracks) {
      diag.push('播放器：' + String(await within(wc.executeJavaScript(YT_CC_JS, true), 30_000, '超时')))
      const vid = String(info.videoId || '')
      const mine = (u: string): boolean => !vid || new URL(u, 'https://www.youtube.com').searchParams.get('v') === vid
      // 先等 8 秒正片字幕；没等到（多半在放广告）就去读页面上的文字稿；还没有再接着等到 30 秒。等的时候每秒试着点"跳过广告"
      const waitCaptions = async (ticks: number): Promise<string> => {
        for (let i = 0; i < ticks; i++) {
          await sleep(500)
          if (i % 2 === 0) await within(wc.executeJavaScript(SKIP_AD_JS, true), 3000, null)
          const best = captions.filter((c) => mine(c.url)).map((c) => parseCaption(c.body)).sort((x, y) => y.length - x.length)[0] ?? ''
          if (best.length > 50 && i >= 3) return best
        }
        return ''
      }
      transcript = await waitCaptions(16)
      if (transcript) how = '字幕（播放器加载的）'
      if (!transcript) {
        transcript = String((await within(wc.executeJavaScript(YT_PANEL_JS, true), 20_000, '')) || '')
        diag.push(`文字稿面板：${transcript ? transcript.length + ' 字' : '没读到'}`)
        if (transcript) how = '字幕（页面上的文字稿）'
      }
      if (!transcript) {
        transcript = await waitCaptions(30)
        if (transcript) how = '字幕（播放器加载的）'
      }
    }
    const lines = [
      `YouTube 视频：${info.title}`,
      `频道：${info.author}${info.seconds ? ` · 时长 ${fmtTime(info.seconds)}` : ''}${info.views ? ` · 播放 ${Number(info.views).toLocaleString('en-US')} 次` : ''}${info.live ? ' · 直播' : ''}`,
      info.desc ? `简介：${String(info.desc).slice(0, 2000)}` : '',
      transcript
        ? `${how}全文：\n${transcript}`
        : info.tracks
          ? '（这个视频有字幕，但这次没取到；需要画面或原话时可以用 video_watch 看视频）'
          : '（这个视频没有字幕，上面只有标题和简介；要知道视频里讲了什么，用 video_watch 看视频）'
    ].filter(Boolean)
    // 字幕给得比普通网页多：一个 20 分钟的视频字幕大约一两万字
    return { title: `${info.title} - YouTube`, text: lines.join('\n'), limit: transcript ? 30_000 : undefined }
  } catch (e) {
    diag.push('出错：' + String(e))
    return null
  } finally {
    try {
      wc.debugger.detach()
    } catch {
      /* 没挂上 */
    }
    if (!w.isDestroyed()) w.destroy()
  }
}

/** 调试用（测试脚本经 "[YT] 网址" 触发）：跑一次 YouTube 读取，返回诊断和结果开头结尾 */
export async function debugYouTube(url: string): Promise<unknown> {
  const diag: string[] = []
  const t0 = Date.now()
  const r = await readYouTube(url, 25_000, diag)
  return { seconds: Math.round((Date.now() - t0) / 100) / 10, diag, title: r?.title, chars: r?.text.length, head: r?.text.slice(0, 300), tail: r?.text.slice(-400) }
}

async function readOne(url: string, timeoutMs: number): Promise<Rescued | null> {
  if (YT_RE.test(url)) return readYouTube(url, timeoutMs)
  const w = hidden()
  try {
    // loadURL 遇到跳转、部分资源失败也会 reject，不当回事：超时或失败后照样读页面上已有的文字
    await Promise.race([w.loadURL(url).catch(() => undefined), sleep(timeoutMs)])
    await sleep(1500) // 给页面的脚本一点时间把正文渲染出来
    const none = { title: '', text: '' }
    // 页面一直在忙（路透这类）时 executeJavaScript 会等很久：每次最多等 10 秒
    let r = (await within(w.webContents.executeJavaScript(EXTRACT_JS, true), 10_000, none)) as { title: string; text: string }
    if ((r?.text ?? '').trim().length < 300) {
      await sleep(2500)
      r = (await within(w.webContents.executeJavaScript(EXTRACT_JS, true), 10_000, none)) as { title: string; text: string }
    }
    const text = (r?.text ?? '').trim()
    const kind = blockKind(text)
    if (kind) return { title: r?.title ?? '', text: '', blocked: blockedHint(kind) }
    return { title: r.title, text: isPaywalled(text) ? `${text}\n（这是付费墙前能看到的部分，全文要订阅）` : text }
  } catch {
    return null
  } finally {
    if (!w.isDestroyed()) w.destroy()
  }
}

/** web_search / fetch_pages 的结果里有读不到的网页（或 YouTube 视频）就补读，返回改好的结果文本（没有要补的原样返回） */
export async function rescuePages(tool: string, text: string, pageChars: number, status?: (msg: string) => void): Promise<string> {
  const urls = failedUrls(tool, text)
  if (!urls.length) return text
  const yt = urls.filter((u) => YT_RE.test(u)).length
  status?.(yt === urls.length ? `正在用 Venus 浏览器读 ${yt} 个 YouTube 视频的字幕…` : `${urls.length} 个网页 Spark 读不到，正在用 Venus 浏览器补读…`)
  const got = new Map<string, Rescued>()
  let blocked = 0
  const queue = [...urls]
  const deadline = Date.now() + 45_000
  const worker = async (): Promise<void> => {
    while (queue.length && Date.now() < deadline) {
      const u = queue.shift()!
      const r = await readOne(u, Math.min(25_000, Math.max(3000, deadline - Date.now())))
      if (r) got.set(u, r)
      if (r?.blocked) blocked++
    }
  }
  await Promise.all([worker(), worker(), worker()])
  status?.(`Venus 浏览器补读：${got.size - blocked} / ${urls.length} 个读到了` + (blocked ? `，${blocked} 个要登录或过验证` : ''))
  return applyRescued(tool, text, got, pageChars)
}

/** 调试用（测试脚本经 "[YT] 网址" 触发，非 YouTube 的网址走这里）：跑一次普通网页补读 */
export async function debugRead(url: string): Promise<unknown> {
  const t0 = Date.now()
  const r = await readOne(url, 25_000)
  return { url, seconds: Math.round((Date.now() - t0) / 100) / 10, title: r?.title, chars: r?.text.length ?? 0, head: r?.text.slice(0, 200) }
}
