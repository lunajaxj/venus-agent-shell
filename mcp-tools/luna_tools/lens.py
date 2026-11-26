"""
以图搜图：在 spark-b 的浏览器里用 Google Lens 拿图片本身去搜（不是按描述关键词搜）。
  - 上传：在 google.com 页面里造一个表单，把图片以 encoded_image 字段 POST 到 lens.google.com/v3/upload，浏览器跟着跳到结果页；
  - 结果：「全部」页的 AI 概览 + 外观匹配（相似图片），再进「完全匹配」页（同一张图出现在哪些网页）；
    结果链接是 Google 的 /goto 跳转，用同一个浏览器上下文请求一下取 Location 拿到真实网址；
  - 人机验证：Google 偶尔会跳 /sorry/ 验证页。这时在 B 的登录会话（noVNC 画面里那个窗口）打开验证页、开可控模式，
    通知用户在手机 / 电脑上的实时画面里自己完成验证；验证完保存会话（Google 的放行 Cookie 会存进登录状态），再重搜一次。
"""
from __future__ import annotations

import asyncio
import base64
import re
import time
from typing import Any, Awaitable, Callable
from urllib.parse import quote

import aiohttp

from luna_tools import browser_read as B

VB_API = "http://192.168.100.2:6081"
CAPTCHA_MARK = "[[captcha]]"   # 进度消息里带这个前缀 = 要用户去过人机验证（手机版据此显示「打开验证画面」）
CAPTCHA_WAIT = 240
LOCK = asyncio.Lock()          # 一次只搜一张，免得连续请求招来验证

UPLOAD_JS = """async ([b64, mime]) => {
  const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const fm = document.createElement('form');
  fm.method = 'POST'; fm.enctype = 'multipart/form-data';
  fm.action = 'https://lens.google.com/v3/upload?hl=zh-CN&re=df&st=' + Date.now() + '&ep=gsbubb';
  const inp = document.createElement('input'); inp.type = 'file'; inp.name = 'encoded_image';
  const dt = new DataTransfer(); dt.items.add(new File([u], 'image.jpg', {type: mime})); inp.files = dt.files;
  fm.appendChild(inp); document.body.appendChild(fm);
  setTimeout(() => fm.submit(), 50);
  return u.length;
}"""

ITEMS_JS = r"""() => {
  const seen = new Set(), out = [];
  for (const a of document.querySelectorAll('a[href]')) {
    const h = a.getAttribute('href') || '';
    let ext = false;
    try { ext = /^https?:/.test(h) && !/(^|\.)google\./.test(new URL(h).hostname) } catch (e) {}
    if (!(h.startsWith('/goto?') || ext)) continue;
    const lines = a.innerText.split('\n').map(x => x.trim()).filter(Boolean);
    if (!lines.length || seen.has(h)) continue;
    seen.add(h);
    out.push({href: new URL(h, location.href).href, lines: lines.slice(0, 4)});
  }
  const tabs = {};
  for (const a of document.querySelectorAll('a[href]')) { const t = a.innerText.trim(); if (/^(完全匹配|外观匹配)$/.test(t)) tabs[t] = a.href; }
  return {items: out, tabs, text: document.body.innerText.slice(0, 6000)};
}"""

StatusFn = Callable[[str], Awaitable[None]]
RESOLVE_MAX = 8


def _dedupe(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen, out = set(), []
    for it in items:
        k = " ".join(_clean(it["lines"]) or it["lines"])[:120]
        if k not in seen:
            seen.add(k)
            out.append(it)
    return out


async def _vb(method: str, path: str) -> dict[str, Any]:
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=40), trust_env=False) as s:
        async with s.request(method, VB_API + path) as r:
            return await r.json(content_type=None)


def _blocked(url: str, text: str) -> bool:
    return "/sorry/" in url or "unusual traffic" in text or "异常流量" in text or "我们的系统检测到" in text


async def _wait_url(page, pred, seconds: float) -> None:
    end = time.time() + seconds
    while time.time() < end and not pred(page.url):
        await page.wait_for_timeout(500)


async def _resolve(ctx, items: list[dict[str, Any]]) -> None:
    """把 Google 的 /goto 跳转换成真实网址（直接请求，取 302 的 Location）。
    一次搜索里连着请求 9 个左右 Google 就会改回「正在验证你的要求」页（200），这种就留空、只列标题。"""
    sem = asyncio.Semaphore(4)

    async def one(it: dict[str, Any]) -> None:
        it["url"] = it["href"] if "/goto?" not in it["href"] else ""
        if it["url"]:
            return
        try:
            async with sem:
                r = await ctx.request.get(it["href"], max_redirects=0, timeout=15000)
            it["url"] = r.headers.get("location") or ""
        except Exception:
            pass

    await asyncio.gather(*(one(it) for it in items))


async def _search(ctx, data: bytes, mime: str, on_status: StatusFn) -> dict[str, Any]:
    page = await ctx.new_page()
    try:
        await page.goto("https://www.google.com/?hl=zh-CN", wait_until="domcontentloaded", timeout=30000)
        if _blocked(page.url, ""):
            return {"captcha": page.url}
        await on_status("正在把图片传给 Google Lens…")
        await page.evaluate(UPLOAD_JS, [base64.b64encode(data).decode(), mime or "image/jpeg"])
        await _wait_url(page, lambda u: "/search" in u or "/sorry/" in u, 30)
        await page.wait_for_timeout(2500)
        allp = await page.evaluate(ITEMS_JS)
        if _blocked(page.url, allp["text"]):
            return {"captcha": page.url}
        if "/search" not in page.url:
            return {"error": "Google Lens 没有返回结果页（可能图片太小或格式不支持）"}
        exact: dict[str, Any] = {"items": []}
        if "完全匹配" in allp["tabs"]:
            await on_status("正在看「完全匹配」（同一张图出现在哪些网页）…")
            await page.goto(allp["tabs"]["完全匹配"], wait_until="domcontentloaded", timeout=30000)
            await page.wait_for_timeout(2000)
            exact = await page.evaluate(ITEMS_JS)
            if _blocked(page.url, exact["text"]):
                exact = {"items": []}
        visual = _dedupe(allp["items"])[:12]
        exact_items = _dedupe(exact["items"])[:10]
        # Google 的 /goto 一次搜索里连着请求 9 个左右就会弹「正在验证你的要求」，再多就要真人验证了：
        # 只解开最要紧的 8 个（完全匹配优先），其余只列标题
        pick = exact_items[:5]
        pick += visual[: RESOLVE_MAX - len(pick)]
        await _resolve(ctx, pick)
        # AI 概览：「AI 概览」之后、第一条结果之前的那段字
        t = allp["text"]
        overview = ""
        i = t.find("AI 概览")
        if i >= 0:
            seg = t[i + len("AI 概览"):]
            cut = [seg.find(x) for x in ["AI 回答可能包含错误", "外观匹配", *(v["lines"][0] for v in visual[:2])] if seg.find(x) > 0]
            overview = seg[: min(cut) if cut else 600].strip()[:800]
        return {"overview": overview, "visual": visual, "exact": exact_items}
    finally:
        await page.close()


async def _solve_captcha(url: str, on_status: StatusFn, wait_s: int) -> bool:
    """在 B 的登录会话里打开验证页、开可控模式，等用户在实时画面里完成验证；完成后保存会话。"""
    try:
        await _vb("POST", f"/session/open?url={quote(url, safe='')}&proxy={quote(B.PAGE_PROXY, safe='')}")
        await _vb("POST", f"/control?on=1&minutes={max(2, wait_s // 60 + 1)}")
    except Exception as e:
        await on_status(f"打不开验证画面：{type(e).__name__}")
        return False
    await on_status(CAPTCHA_MARK + f"Google 要人机验证：点「打开验证画面」，在画面里点完验证（最多等 {wait_s // 60} 分钟）")
    end = time.time() + wait_s
    ok = False
    while time.time() < end:
        await asyncio.sleep(3)
        try:
            tabs = (await _vb("GET", "/tabs")).get("tabs") or []
        except Exception:
            continue
        if not any("/sorry/" in (t.get("url") or "") for t in tabs):
            ok = True
            break
    try:
        if ok:
            await _vb("POST", "/session/save")
        await _vb("POST", "/control?on=0")
    except Exception:
        pass
    return ok


_JUNK = re.compile(r"^(·|\d[\d,]*x[\d,]+|\d{4}年\d{1,2}月\d{1,2}日|\d+(\.\d)?\(\d[\d,]*\)|[\d.]+[KkMm]?\+? ?(次观看|views?))$")


def _clean(lines: list[str]) -> list[str]:
    """去掉条目里的尺寸（1,079x1,438）、日期、「·」、评分这些，只留标题和网站名"""
    return [x for x in lines if not _JUNK.match(x)]


def _fmt(r: dict[str, Any]) -> str:
    def line(n: int, title: str, site: str, url: str) -> str:
        return f"{n}. {title}" + (f" — {site}" if site and site != title else "") + (f"\n   {url}" if url else "")

    out = ["[Google Lens 以图搜图] 用图片本身搜的结果（不是按描述的关键词）。"]
    if r.get("overview"):
        out += ["", "【Google 的识别】", r["overview"]]
    if r.get("exact"):
        out += ["", "【完全匹配：同一张图出现在这些网页（找出处看这里）】"]
        for n, it in enumerate(r["exact"], 1):
            ls = _clean(it["lines"]) or it["lines"]
            title = ls[0]
            site = ls[-1] if len(ls) > 1 else ""
            out.append(line(n, title, site, it.get("url", "")))
    else:
        out += ["", "【完全匹配】没有找到同一张图（可能是新图、AI 生成的图，或只发在不公开的地方）。"]
    if r.get("visual"):
        out += ["", "【外观匹配：长得像的图片】"]
        for n, it in enumerate(r["visual"], 1):
            ls = _clean(it["lines"]) or it["lines"]
            site, title = (ls[0], ls[1]) if len(ls) > 1 else ("", ls[0])
            out.append(line(n, title, site, it.get("url", "")))
    out += ["", "（需要细节时用 fetch_pages 读上面带网址的网页；没给网址的条目可以拿标题用 web_search 搜。回答里用 Markdown 链接给出来源。）"]
    return "\n".join(out)


async def lens_search(data: bytes, mime: str, on_status: StatusFn, captcha_wait: int = CAPTCHA_WAIT) -> str:
    from playwright.async_api import async_playwright

    if LOCK.locked():
        await on_status("前面还有一张图在搜，排队中…")
    async with LOCK:
        for attempt in range(2):
            pw = await async_playwright().start()
            ctx = None
            try:
                _, ctx = await B._context(pw)
                r = await _search(ctx, data, mime, on_status)
            except Exception as e:
                r = {"error": f"浏览器出错：{type(e).__name__}: {str(e)[:200]}"}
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
            if r.get("captcha"):
                if attempt == 0 and await _solve_captcha(r["captcha"], on_status, captcha_wait):
                    await on_status("验证完成，重新搜…")
                    continue
                return ("[以图搜图] Google 要求人机验证，没有在时限内完成，这次没搜成。"
                        "如实告诉用户：可以稍后再试，或者直接让我描述图片、用关键词搜。")
            if r.get("error"):
                return f"[以图搜图失败] {r['error']}"
            await on_status(f"以图搜图完成：完全匹配 {len(r['exact'])} 条，外观匹配 {len(r['visual'])} 条")
            return _fmt(r)
    return "[以图搜图] 没有结果"
