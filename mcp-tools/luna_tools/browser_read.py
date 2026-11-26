"""
Spark 上的"用浏览器读网页"（给 Open WebUI 网页版 / 手机这类没有 Venus 浏览器的客户端用）：
  - 普通网页：直接抓不到（403、要执行 JS）时，用 spark-b 的可见浏览器（CDP，经 A 的代理 出网，带 B 上手动登录过的状态）打开读正文；
  - YouTube：从页面源码读标题 / 频道 / 时长 / 简介；字幕让播放器自己去取（它的请求带现场算的校验参数，直接取是空的），
    截获它收到的字幕；8 秒没等到（多半在放广告）就点开简介里的「文字稿」面板读。
逻辑和 Venus 的 src/main/pageRescue.ts 一致；验证页 / 登录墙 / 付费墙的判断和 src/main/pageBlock.ts 一致。
"""
from __future__ import annotations

import asyncio
import json
import re
from typing import Any

import aiohttp

CDP_URL = "http://192.168.100.2:9222"            # spark-b 可见浏览器
FALLBACK_WS = "ws://playwright:3000/"             # B 不可用时 A 上的无头浏览器
PAGE_PROXY = "http://192.168.100.1:7890"          # A 的代理（B 经 CX7 可达）
PROXY_BYPASS = "localhost,127.0.0.1,192.168.*,10.*,*.local"
LOGIN_STATE_URL = "http://192.168.100.2:6081/session/state"
YT_RE = re.compile(r"^https?://(www\.|m\.)?(youtube\.com/(watch\?|shorts/|live/)|youtu\.be/)", re.I)

EXTRACT_JS = """() => {
  const pick = (sel) => { const e = document.querySelector(sel); return e ? e.innerText : '' };
  let t = '';
  for (const s of ['article', 'main', '[role=main]']) { const x = pick(s); if (x && x.trim().length >= 400) { t = x; break } }
  if (!t) t = document.body ? document.body.innerText : '';
  return { title: document.title || '', text: t.replace(/\\n{3,}/g, '\\n\\n').slice(0, 60000) };
}"""

YT_INFO_JS = """() => {
  let pr = window.ytInitialPlayerResponse;
  if (!pr || !pr.videoDetails) {
    const m = document.documentElement.innerHTML.match(/ytInitialPlayerResponse\\s*=\\s*(\\{.+?\\});\\s*(?:var |<\\/script)/s);
    try { pr = m ? JSON.parse(m[1]) : null } catch (e) { pr = null }
  }
  if (!pr || !pr.videoDetails) return null;
  const d = pr.videoDetails;
  const tracks = (((pr.captions || {}).playerCaptionsTracklistRenderer || {}).captionTracks) || [];
  return { videoId: d.videoId || '', title: d.title || '', author: d.author || '', seconds: Number(d.lengthSeconds) || 0,
           views: d.viewCount || '', desc: d.shortDescription || '', tracks: tracks.length, live: !!d.isLiveContent };
}"""

YT_CC_JS = """async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const p = document.getElementById('movie_player');
  if (!p) return 'no player';
  try { p.mute() } catch (e) {}
  const v = document.querySelector('video');
  if (v) { v.muted = true; v.play().catch(() => {}) }
  try { p.playVideo() } catch (e) {}
  await sleep(1500);
  try { p.loadModule('captions') } catch (e) {}
  const b = document.querySelector('.ytp-subtitles-button');
  if (b && b.getAttribute('aria-pressed') !== 'true') b.click();
  await sleep(800);
  let list = [];
  try { list = p.getOption('captions', 'tracklist') || [] } catch (e) {}
  const f = (q) => list.find(q);
  const want = f(t => /^zh/.test(t.languageCode) && !t.kind) || f(t => /^en/.test(t.languageCode) && !t.kind) || f(t => /^zh/.test(t.languageCode)) || f(t => /^en/.test(t.languageCode));
  if (want) { try { p.setOption('captions', 'track', want) } catch (e) {} }
  return 'cc=' + !!b + ' ad=' + !!document.querySelector('.ad-showing');
}"""

SKIP_AD_JS = """() => { const s = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern'); if (s) s.click();
  const v = document.querySelector('video'); if (v && v.paused) v.play().catch(() => {}); return !!document.querySelector('.ad-showing') }"""

YT_PANEL_JS = """async () => {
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
}"""


def block_kind(text: str) -> str | None:
    """verify = 真人验证页；login = 登录墙；empty = 几乎没字。和 Venus 的 pageBlock.ts 同一套规则。"""
    t = text.strip()
    head = t[:800]
    if re.search(r"verify you are human|are you a robot|security verification|unusual activity|checking your browser|请完成安全验证|访问验证|captcha", head, re.I):
        return "verify"
    if len(t) < 1500 and re.search(r"\b(log ?in|sign ?up|sign in)\b|登录|注册", head, re.I):
        return "login"
    if len(t) < 200:
        return "empty"
    return None


def blocked_hint(kind: str) -> str:
    if kind == "verify":
        return "浏览器打开也被拦在了真人验证页（要用户自己在浏览器里过一次验证，不要自己去点）"
    if kind == "login":
        return "浏览器打开也只看到登录页（要用户先在浏览器里登录这个网站）"
    return "浏览器打开也没有读到正文"


def is_paywalled(text: str) -> bool:
    if re.search(r"subscribe to (continue|read)|subscribers? only|already a subscriber|this article is for subscribers|continue reading your article with|"
                 r"preview view of this article|checking your access|订阅后阅读", text, re.I):
        return True
    return len(text) < 4000 and bool(re.search(r"\bsubscri(be|ption)\b", text, re.I))


def parse_caption(body: str) -> str:
    t = (body or "").strip()
    if not t:
        return ""
    if t.startswith("{"):
        try:
            j = json.loads(t)
            lines = ["".join(x.get("utf8", "") for x in (e.get("segs") or [])) for e in j.get("events") or []]
            return re.sub(r"\s+", " ", " ".join(lines)).strip()
        except Exception:
            return ""
    if t.startswith("WEBVTT"):
        return " ".join(l for l in t.split("\n") if l and "-->" not in l and not re.match(r"^(WEBVTT|\d+$|Kind:|Language:)", l))
    t = re.sub(r"</(p|text)>", " ", t)
    t = re.sub(r"<[^>]+>", "", t)
    for a, b in (("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&#39;", "'"), ("&quot;", '"')):
        t = t.replace(a, b)
    return re.sub(r"\s+", " ", t).strip()


def _fmt_time(sec: int) -> str:
    h, m, s = sec // 3600, sec % 3600 // 60, sec % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


async def _context(pw):
    """连 spark-b 的浏览器（不行就用 A 上的无头浏览器），新开一个带代理和登录状态的上下文。"""
    try:
        browser = await pw.chromium.connect_over_cdp(CDP_URL, timeout=8000)
    except Exception:
        browser = await pw.chromium.connect(FALLBACK_WS, timeout=15000)
    major = (browser.version or "148").split(".")[0]
    opts: dict[str, Any] = dict(viewport={"width": 1280, "height": 900}, locale="en-US",
                                user_agent=f"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
                                proxy={"server": PAGE_PROXY, "bypass": PROXY_BYPASS})
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5), trust_env=False) as s:
            async with s.get(LOGIN_STATE_URL) as r:
                st = await r.json(content_type=None)
        if st.get("cookies") or st.get("origins"):
            opts["storage_state"] = st
    except Exception:
        pass
    return browser, await browser.new_context(**opts)


async def _read_page(ctx, url: str) -> dict[str, Any]:
    page = await ctx.new_page()
    try:
        try:
            await page.goto(url, wait_until="domcontentloaded", timeout=20000)
        except Exception:
            pass
        await page.wait_for_timeout(1500)
        r = await asyncio.wait_for(page.evaluate(EXTRACT_JS), 10)
        if len((r or {}).get("text", "").strip()) < 300:
            await page.wait_for_timeout(2500)
            r = await asyncio.wait_for(page.evaluate(EXTRACT_JS), 10)
        text = (r or {}).get("text", "").strip()
        kind = block_kind(text)
        if kind:
            return {"url": url, "error": blocked_hint(kind)}
        if is_paywalled(text):
            text += "\n（这是付费墙前能看到的部分，全文要订阅）"
        return {"url": url, "title": r.get("title", ""), "text": text}
    except Exception as e:
        return {"url": url, "error": f"浏览器读取失败：{type(e).__name__}"}
    finally:
        await page.close()


async def _read_youtube(ctx, url: str) -> dict[str, Any]:
    page = await ctx.new_page()
    caps: list[tuple[str, str]] = []

    async def on_resp(resp):
        if "/api/timedtext" in resp.url:
            try:
                caps.append((resp.url, await resp.text()))
            except Exception:
                pass

    page.on("response", lambda r: asyncio.ensure_future(on_resp(r)))
    try:
        try:
            await page.goto(url, wait_until="domcontentloaded", timeout=25000)
        except Exception:
            pass
        info = None
        for _ in range(6):
            try:
                info = await asyncio.wait_for(page.evaluate(YT_INFO_JS), 12)
            except Exception:
                info = None
            if info:
                break
            await page.wait_for_timeout(1000)
        if not info:
            return {"url": url, "error": "YouTube 页面里没有播放信息"}
        transcript, how = "", "字幕"
        if info.get("tracks"):
            try:
                await asyncio.wait_for(page.evaluate(YT_CC_JS), 30)
            except Exception:
                pass
            vid = info.get("videoId") or ""

            async def wait_caps(ticks: int) -> str:
                for i in range(ticks):
                    await page.wait_for_timeout(500)
                    if i % 2 == 0:
                        try:
                            await asyncio.wait_for(page.evaluate(SKIP_AD_JS), 3)
                        except Exception:
                            pass
                    mine = [parse_caption(b) for u, b in caps if not vid or f"v={vid}" in u]
                    best = max(mine, key=len, default="")
                    if len(best) > 50 and i >= 3:
                        return best
                return ""

            transcript = await wait_caps(16)
            how = "字幕（播放器加载的）"
            if not transcript:
                try:
                    transcript = await asyncio.wait_for(page.evaluate(YT_PANEL_JS), 20) or ""
                except Exception:
                    transcript = ""
                how = "字幕（页面上的文字稿）"
            if not transcript:
                transcript = await wait_caps(30)
                how = "字幕（播放器加载的）"
        lines = [f"YouTube 视频：{info['title']}",
                 f"频道：{info['author']}" + (f" · 时长 {_fmt_time(int(info['seconds']))}" if info.get("seconds") else "")
                 + (f" · 播放 {int(info['views']):,} 次" if str(info.get("views") or "").isdigit() else "") + (" · 直播" if info.get("live") else ""),
                 f"简介：{info['desc'][:2000]}" if info.get("desc") else "",
                 f"{how}全文：\n{transcript}" if transcript else
                 ("（这个视频有字幕，但这次没取到）" if info.get("tracks") else "（这个视频没有字幕，上面只有标题和简介）")]
        return {"url": url, "title": f"{info['title']} - YouTube", "text": "\n".join(l for l in lines if l), "youtube": True}
    except Exception as e:
        return {"url": url, "error": f"YouTube 读取失败：{type(e).__name__}"}
    finally:
        await page.close()


async def read_with_browser(urls: list[str], concurrency: int = 3, deadline_s: float = 60) -> dict[str, dict[str, Any]]:
    """用浏览器读一批网址（普通网页 / YouTube）。返回 {url: {title, text} 或 {error}}；整批最多 deadline_s 秒。"""
    from playwright.async_api import async_playwright

    out: dict[str, dict[str, Any]] = {}
    if not urls:
        return out
    pw = await async_playwright().start()
    browser = ctx = None
    try:
        browser, ctx = await _context(pw)
        sem = asyncio.Semaphore(concurrency)

        async def one(u: str) -> None:
            async with sem:
                out[u] = await (_read_youtube(ctx, u) if YT_RE.match(u) else _read_page(ctx, u))

        try:
            await asyncio.wait_for(asyncio.gather(*(one(u) for u in urls)), deadline_s)
        except asyncio.TimeoutError:
            pass
    except Exception as e:
        for u in urls:
            out.setdefault(u, {"url": u, "error": f"连不上浏览器：{type(e).__name__}"})
    finally:
        try:
            if ctx:
                await ctx.close()
        except Exception:
            pass
        try:
            await pw.stop()
        except Exception:
            pass
    return out
