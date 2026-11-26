"""
联网搜索（Spark A 上的 SearXNG）+ 并发抓取网页正文。

- web_search(query, max_results, fetch_pages, max_pages)：先搜，再把前 N 条结果的网页并发抓回来，
  抽成纯文本（每页截到 page_chars 字），一次调用拿到几十个网页的内容。
- fetch_pages(urls)：直接并发抓取给定网址列表。
抓取经容器的 http(s)_proxy（A 上的代理）出网，与 Open WebUI 的网页搜索一致。
"""
from __future__ import annotations

import asyncio
import html
import json
import os
import re
import time
from html.parser import HTMLParser
from typing import Any

import aiohttp

SEARX_URL = os.environ.get("LUNA_SEARXNG_URL", "http://searxng:8080")
PROXY = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY") or None
NO_PROXY_HOSTS = {h.strip() for h in (os.environ.get("no_proxy") or "").split(",") if h.strip()}
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"

# 付费搜索接口的密钥（可选）：Spark A 的 ~/ai/secrets/search_api.json，只读挂进容器；用 ~/ai/bin/searchkey 写入。
# 形如 {"serper": "...", "tavily": "..."}。每次搜索时现读，所以填了密钥不用重启。有密钥时每组关键词先问接口
# （Serper = Google 的真实结果，约 1 美元 / 1000 次；Tavily 每月 1000 次免费），SearXNG 的免费引擎作为补充和后备。
KEY_FILE = os.environ.get("LUNA_SEARCH_KEYS", "/srv/luna/secrets/search_api.json")


# 付费接口用了多少额度（按月记，Venus 的搜索卡片显示"本月已用"）。存在 Open WebUI 的数据目录里（容器里可写、重启不丢）。
USAGE_FILE = os.environ.get("LUNA_SEARCH_USAGE", "/app/backend/data/luna/search_usage.json")


def _usage_load() -> dict[str, Any]:
    try:
        with open(USAGE_FILE, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


def _month() -> str:
    return time.strftime("%Y-%m", time.gmtime(time.time() + 8 * 3600))  # 按北京时间算月份


def count_usage(provider: str, credits: int) -> None:
    try:
        d = _usage_load()
        row = d.setdefault(_month(), {})
        row[provider] = int(row.get(provider, 0)) + credits
        day = d.setdefault("days", {}).setdefault(_day(), {})
        day[provider] = int(day.get(provider, 0)) + credits
        for k in sorted(d["days"])[:-62]:  # 按天的只留两个月
            d["days"].pop(k, None)
        os.makedirs(os.path.dirname(USAGE_FILE), exist_ok=True)
        tmp = USAGE_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(d, fh)
        os.replace(tmp, USAGE_FILE)
    except Exception:
        pass


def usage_this_month() -> dict[str, int]:
    return dict(_usage_load().get(_month(), {}))


def _day() -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(time.time() + 8 * 3600))  # 北京时间的日期


def usage_today() -> dict[str, int]:
    return dict((_usage_load().get("days") or {}).get(_day(), {}))


# ---------- 额度上限：每天 / 每月最多用多少次 Serper，超了只用免费引擎（防止模型陷入反复搜索的循环一直扣钱） ----------
QUOTA_FILE = os.environ.get("LUNA_SEARCH_QUOTA", "/app/backend/data/luna/search_quota.json")
DEFAULT_QUOTA = {"daily": 1000, "monthly": 10000}


def quota() -> dict[str, int]:
    try:
        with open(QUOTA_FILE, encoding="utf-8") as fh:
            q = json.load(fh)
        return {k: max(0, int(q.get(k, v))) for k, v in DEFAULT_QUOTA.items()}
    except Exception:
        return dict(DEFAULT_QUOTA)


def set_quota(daily: int, monthly: int) -> dict[str, int]:
    q = {"daily": max(0, int(daily)), "monthly": max(0, int(monthly))}
    os.makedirs(os.path.dirname(QUOTA_FILE), exist_ok=True)
    with open(QUOTA_FILE, "w", encoding="utf-8") as fh:
        json.dump(q, fh)
    return q


def quota_block(credits: int = 1) -> str | None:
    """再用 credits 次会不会超上限；超了返回原因（写进搜索结果给模型和用户看）。上限 0 = 不限。"""
    q = quota()
    today, month = usage_today().get("serper", 0), usage_this_month().get("serper", 0)
    if q["daily"] and today + credits > q["daily"]:
        return f"今天的 Serper 用量已到上限（{today}/{q['daily']} 次），这次只用免费引擎；上限可在 Venus 设置 → 联网搜索里改"
    if q["monthly"] and month + credits > q["monthly"]:
        return f"本月的 Serper 用量已到上限（{month}/{q['monthly']} 次），这次只用免费引擎；上限可在 Venus 设置 → 联网搜索里改"
    return None


def search_meta() -> dict[str, Any]:
    """search_api.json 里除密钥外的信息：serper_expires = 充值额度到期日（YYYY-MM-DD，searchkey expires 写入）。"""
    try:
        with open(KEY_FILE, encoding="utf-8") as fh:
            j = json.load(fh)
        return {k: v for k, v in j.items() if k not in ("serper", "tavily")}
    except Exception:
        return {}


_balance: dict[str, Any] = {"at": 0.0, "value": None}
LOW_BALANCE = 3000       # 低于这么多次就提醒
EXPIRY_WARN_DAYS = 30    # 离到期不到这么多天就提醒


async def serper_balance(key: str) -> int | None:
    """Serper 的 /account 接口（不扣额度）返回 {"balance": N, "rateLimit": 50}；5 分钟内用缓存。"""
    if time.time() - _balance["at"] < 300 and _balance["value"] is not None:
        return _balance["value"]
    try:
        async with aiohttp.ClientSession(trust_env=False) as s:
            async with s.get("https://google.serper.dev/account", proxy=PROXY, headers={"X-API-KEY": key},
                             timeout=aiohttp.ClientTimeout(total=10)) as r:
                j = await r.json(content_type=None)
        _balance.update(at=time.time(), value=int(j["balance"]))
    except Exception:
        _balance["at"] = time.time() - 240  # 失败了 1 分钟后再试
    return _balance["value"]


async def credit_status() -> dict[str, Any] | None:
    """Serper 额度：余额、到期日、剩几天、本月已用，以及该不该提醒。没有 Serper 密钥返回 None。"""
    key = api_keys().get("serper")
    if not key:
        return None
    q = quota()
    st: dict[str, Any] = {"balance": await serper_balance(key), "used_month": usage_this_month().get("serper", 0),
                          "used_today": usage_today().get("serper", 0), "daily_limit": q["daily"], "monthly_limit": q["monthly"]}
    exp = str(search_meta().get("serper_expires") or "")
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", exp):
        st["expires"] = exp
        today = time.strftime("%Y-%m-%d", time.gmtime(time.time() + 8 * 3600))
        st["days_left"] = (time.mktime(time.strptime(exp, "%Y-%m-%d")) - time.mktime(time.strptime(today, "%Y-%m-%d"))) // 86400
    warn = []
    if st["balance"] is not None and st["balance"] < LOW_BALANCE:
        warn.append(f"Serper 额度只剩 {st['balance']} 次")
    if st.get("days_left") is not None and st["days_left"] <= EXPIRY_WARN_DAYS:
        warn.append(f"Serper 额度 {st['expires']} 到期（还有 {int(st['days_left'])} 天），没用完的会作废")
    blocked = quota_block()
    if blocked:
        warn.append(blocked.split("，这次")[0])
    st["warn"] = "；".join(warn)
    return st


def credit_line(st: dict[str, Any] | None) -> str:
    """结果末尾的额度行（Venus 的搜索卡片读这一行）。"""
    if not st:
        return ""
    parts = []
    if st.get("balance") is not None:
        parts.append(f"余额 {st['balance']} 次")
    if st.get("expires"):
        parts.append(f"{st['expires']} 到期")
    parts.append(f"本月已用 {st.get('used_month', 0)} 次")
    return "[Serper " + " · ".join(parts) + "]"


def api_keys() -> dict[str, str]:
    try:
        with open(KEY_FILE, encoding="utf-8") as fh:
            j = json.load(fh)
        return {k: str(v).strip() for k, v in j.items() if k in ("serper", "tavily") and str(v or "").strip()}
    except Exception:
        return {}


class _Text(HTMLParser):
    """把 HTML 抽成可读文本：跳过 script/style/nav 等，块级标签换行。"""

    SKIP = {"script", "style", "noscript", "svg", "head", "nav", "footer", "header", "aside", "form", "iframe"}
    BLOCK = {"p", "div", "br", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "section", "article", "pre", "blockquote", "td", "th"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out: list[str] = []
        self.parts: dict[str, list[str]] = {"article": [], "main": []}  # <article> / <main> 里的文字另记一份
        self.depth = {"article": 0, "main": 0}
        self.skip = 0
        self.title = ""
        self._in_title = False

    def _add(self, s: str):
        self.out.append(s)
        for k, d in self.depth.items():
            if d:
                self.parts[k].append(s)

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        if tag == "title":
            self._in_title = True
        if tag in self.depth:
            self.depth[tag] += 1
        if tag in self.BLOCK:
            self._add("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.skip:
            self.skip -= 1
        if tag == "title":
            self._in_title = False
        if tag in self.BLOCK:
            self._add("\n")
        if tag in self.depth and self.depth[tag]:
            self.depth[tag] -= 1

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        if not self.skip:
            self._add(data)


def _clean(text: str) -> str:
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    lines, last = [], None
    for ln in (x.strip() for x in text.split("\n")):
        if ln and ln != last:  # 空行和连着重复的行（文件列表、导航里常见）去掉
            lines.append(ln)
            last = ln
    return "\n".join(lines)


def html_to_text(raw: str) -> tuple[str, str]:
    """正文优先取 <article>，其次 <main>（够 400 字才算数），都没有才用整页：省得菜单、文件列表占掉 page_chars。"""
    p = _Text()
    try:
        p.feed(raw)
    except Exception:
        pass
    text = _clean("".join(p.out))
    for k in ("article", "main"):
        part = _clean("".join(p.parts[k]))
        if len(part) >= 400:
            text = part
            break
    return html.unescape(p.title.strip()), text


def _use_proxy(url: str) -> str | None:
    host = re.sub(r"^https?://", "", url).split("/")[0].split(":")[0]
    if any(host == h or host.endswith("." + h) for h in NO_PROXY_HOSTS):
        return None
    return PROXY


PDF_MAX_PAGES = 80


def pdf_text(data: bytes) -> str:
    """PDF 抽文字（pypdf）：开头一行写标题和页数；扫描件（图片 PDF）抽不出字时明说。"""
    import io as _io

    from pypdf import PdfReader

    try:
        rd = PdfReader(_io.BytesIO(data))
    except Exception as e:
        raise ValueError(f"PDF 打不开（{type(e).__name__}）")
    n = len(rd.pages)
    title = ""
    try:
        title = str((rd.metadata or {}).get("/Title") or "").strip()
    except Exception:
        pass
    parts = []
    for i, pg in enumerate(rd.pages[:PDF_MAX_PAGES]):
        try:
            t = pg.extract_text() or ""
        except Exception:
            t = ""
        if t.strip():
            parts.append(f"〔第 {i + 1} 页〕\n{t.strip()}")
    body = re.sub(r"[ \t]+", " ", "\n".join(parts))
    head = f"PDF{('《' + title + '》') if title else ''}，共 {n} 页" + (f"（只读了前 {PDF_MAX_PAGES} 页）" if n > PDF_MAX_PAGES else "")
    if len(body.strip()) < 50:
        raise ValueError(f"{head}，抽不出文字（可能是扫描件）")
    return head + "\n" + body


_META_CHARSET = re.compile(rb"""<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)""", re.I)
_CN_ALIASES = {"gb2312", "gbk", "gb_2312-80", "x-gbk", "cp936", "gb18030"}


def decode_page(data: bytes, header_charset: str | None) -> str:
    """网页字节 → 文字。很多中文老站用 GBK，却只在网页里写 <meta charset="gbk">、服务器返回信息里不写，
    以前一律按 UTF-8 解，整页变乱码。顺序：服务器声明 → 网页里的 meta → UTF-8 → GB18030（兼容 GB2312 / GBK）。"""
    cands: list[str] = []
    if header_charset:
        cands.append(header_charset.lower())
    m = _META_CHARSET.search(data[:8192])
    if m:
        cands.append(m.group(1).decode("ascii", "ignore").lower())
    cands += ["utf-8", "gb18030"]
    for cs in dict.fromkeys("gb18030" if c in _CN_ALIASES else c for c in cands):
        try:
            return data.decode(cs)
        except (LookupError, UnicodeDecodeError):
            continue
    return data.decode("utf-8", errors="replace")


async def _get(s: aiohttp.ClientSession, url: str, timeout: int) -> tuple[str, str]:
    """返回 (Content-Type, 文本)；HTTP 出错或不是文本就抛 ValueError（内容是给模型看的原因）。"""
    async with s.get(url, proxy=_use_proxy(url), timeout=aiohttp.ClientTimeout(total=timeout), headers={"User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"}, allow_redirects=True) as r:
        ct = r.headers.get("Content-Type", "")
        if r.status >= 400:
            raise ValueError(f"HTTP {r.status}")
        if "pdf" in ct.lower() or (re.search(r"\.pdf(\?|$)", url, re.I) and "html" not in ct):
            # 论文、白皮书、官方文档常是 PDF：下载（最多 40 MB）后抽出文字
            buf = bytearray()
            async for chunk in r.content.iter_chunked(262144):
                buf += chunk
                if len(buf) > 40 * 1024 * 1024:
                    raise ValueError("PDF 超过 40 MB，没有读")
            return "text/plain; pdf", await asyncio.to_thread(pdf_text, bytes(buf))
        if "html" not in ct and "text" not in ct and "json" not in ct and "xml" not in ct:
            raise ValueError(f"不是文本内容（{ct.split(';')[0]}）")
        # content.read(n) 只返回当时已到的那一块（常常只有几 KB、还没出 <head>），所以要循环读到结束或 2 MB
        buf = bytearray()
        async for chunk in r.content.iter_chunked(65536):
            buf += chunk
            if len(buf) >= 2 * 1024 * 1024:
                break
        try:
            return ct, decode_page(bytes(buf), r.charset)
        except LookupError:  # 网页报了个不存在的编码名
            return ct, bytes(buf).decode("utf-8", errors="replace")


async def _discourse(s: aiohttp.ClientSession, url: str, timeout: int) -> str:
    """Discourse 论坛（英伟达开发者论坛等）的帖子页是 JS 应用，但同一网址加 .json 是公开接口，能拿到各楼正文。"""
    m = re.match(r"(https?://[^/]+/t/(?:[^/?#]+/)?\d+)", url)
    if not m:
        return ""
    _, raw = await _get(s, m.group(1) + ".json", timeout)
    j = json.loads(raw)
    out = [str(j.get("title") or "")]
    for p in (j.get("post_stream") or {}).get("posts") or []:
        body = html_to_text(p.get("cooked") or "")[1]
        if body:
            out.append(f"〔{p.get('username') or ''} {str(p.get('created_at') or '')[:10]}〕{body}")
    return "\n".join(out) if len(out) > 1 else ""


async def fetch_one(s: aiohttp.ClientSession, url: str, page_chars: int, timeout: int) -> dict[str, Any]:
    t0 = time.time()
    try:
        ct, raw = await _get(s, url, timeout)
    except ValueError as e:
        return {"url": url, "error": str(e)}
    except Exception as e:
        return {"url": url, "error": f"{type(e).__name__}: {str(e)[:120]}"}
    title, text = html_to_text(raw) if "html" in ct else ("", raw)
    if ct.endswith("pdf"):
        title = (re.match(r"PDF《(.+?)》", raw) or [None, ""])[1]
    if "html" in ct and re.search(r'<meta name="generator" content="Discourse', raw[:20000]):
        try:
            text = await _discourse(s, url, timeout) or text
        except Exception:
            pass
    if "html" in ct and len(text) < 80:  # Reddit、X 这类页面不执行 JS 就没有正文：明说，免得模型以为抓到了
        return {"url": url, "error": "网页没有可读正文（需要浏览器执行 JS 或登录）"}
    return {"url": url, "title": title, "chars": len(text), "text": text[:page_chars], "seconds": round(time.time() - t0, 1)}


async def fetch_many(urls: list[str], page_chars: int = 2500, concurrency: int = 8, timeout: int = 25) -> list[dict[str, Any]]:
    sem = asyncio.Semaphore(concurrency)
    async with aiohttp.ClientSession(trust_env=False) as s:

        async def one(u):
            async with sem:
                return await fetch_one(s, u, page_chars, timeout)

        return await asyncio.gather(*(one(u) for u in urls))


# 每类搜索点名用哪些引擎（SearXNG 的 engines 参数能点名没默认启用的引擎）。2026-11-19 经日本出口逐个实测：
# - Google 自己的结果页已要求执行 JS，抓不到，用 google cse；brave 对代理出口一律限流；
# - "duckduckgo" 被要求验证码，"duckduckgo web"（另一个接口）正常；维基的摘要接口 429，改用 MediaWiki 搜索接口
#   （SearXNG 设置里自己加的 "wikipedia search"）；
# - bing 只对中文关键词出结果，所以和搜狗、360 一起只在中文关键词时加（国内引擎走直连）。
# SearXNG 出网走代理的搜索专用口 7891（国外流量走「搜索出口」组：日本优先），不跟着「节点选择」变。
ENGINES = {
    "general": ["google cse", "duckduckgo web", "yandex", "wikipedia search"],
    "general_zh": ["bing", "sogou", "360search"],
    "news": ["bing news", "duckduckgo news"],
    "it": ["github", "stackoverflow", "mdn", "google cse", "duckduckgo web"],
    "science": ["semantic scholar", "arxiv", "google cse"],
}
CATEGORY_NAMES = {"general": "网页", "news": "新闻", "it": "技术", "science": "论文"}
# 结果里给人看的引擎名（Venus 的搜索卡片按这个名字显示和统计）
ENGINE_NAMES = {
    "google": "Google", "google news": "Google 新闻", "google scholar": "Google 学术", "google cse": "Google CSE",
    "duckduckgo web": "DuckDuckGo", "duckduckgo news": "DuckDuckGo", "duckduckgo": "DuckDuckGo", "yandex": "Yandex",
    "wikipedia search": "维基百科", "wikipedia": "维基百科", "bing": "Bing", "bing news": "Bing 新闻", "sogou": "搜狗",
    "360search": "360 搜索", "github": "GitHub", "stackoverflow": "Stack Overflow", "mdn": "MDN",
    "semantic scholar": "Semantic Scholar", "arxiv": "arXiv", "tavily": "Tavily",
    "bing images": "Bing 图片", "duckduckgo images": "DuckDuckGo 图片", "wikicommons.images": "维基共享资源", "pinterest": "Pinterest",
}


def engine_label(e: str) -> str:
    return ENGINE_NAMES.get((e or "").lower(), e or "未知")


def result_engines(r: dict[str, Any]) -> list[str]:
    """一条结果是哪些引擎搜到的（人看的名字，去重，主引擎在前）。"""
    out: list[str] = []
    for e in [r.get("engine") or ""] + list(r.get("engines") or []):
        n = engine_label(e)
        if e and n not in out:
            out.append(n)
    return out
TIME_RANGES = {"day": "一天内", "week": "一周内", "month": "一个月内", "year": "一年内"}
MAX_QUERIES = 8
_CJK = re.compile(r"[぀-ヿ一-鿿]")


def split_queries(query: str) -> list[str]:
    """一次调用里的多组关键词：每行一组（也认 ||），去重，最多 MAX_QUERIES 组。"""
    out: list[str] = []
    for p in re.split(r"[\r\n]+|\s*\|\|\s*", query or ""):
        p = re.sub(r"^(?:[•*·\-]|\d{1,2}[.、)])\s+", "", p.strip()).strip()  # 模型爱写成列表：去掉行首的项目符号 / 序号
        if p and p not in out:
            out.append(p)
    return out[:MAX_QUERIES]


def _norm_url(u: str) -> str:
    u = u.split("#")[0]
    u = re.sub(r"^https?://(www\.|m\.)?", "", u, flags=re.I)
    u = re.sub(r"[?&](utm_[a-z]+|spm|from|ref)=[^&]*", "", u)
    return u.rstrip("/?&").lower()


# ---------- Serper 结果缓存：1 小时内完全相同的请求不再扣额度（模型常在追问时原样重搜） ----------
CACHE_TTL = 3600
_cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}


def _cache_get(k: str) -> list[dict[str, Any]] | None:
    v = _cache.get(k)
    if v and time.time() - v[0] < CACHE_TTL:
        return v[1]
    _cache.pop(k, None)
    return None


def _cache_put(k: str, out: list[dict[str, Any]]) -> None:
    if len(_cache) > 500:  # 只留较新的一半
        for key, _ in sorted(_cache.items(), key=lambda kv: kv[1][0])[:250]:
            _cache.pop(key, None)
    _cache[k] = (time.time(), [dict(r) for r in out])


# ---------- 搜索记录：每次搜索一行 JSON，出问题时能查到当时搜了什么、几条、哪些引擎、报了什么错 ----------
SEARCH_LOG = os.environ.get("LUNA_SEARCH_LOG", "/app/backend/data/luna/search_log.jsonl")


def log_search(entry: dict[str, Any]) -> None:
    try:
        entry = {"t": time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(time.time() + 8 * 3600)), **entry}
        os.makedirs(os.path.dirname(SEARCH_LOG), exist_ok=True)
        with open(SEARCH_LOG, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
        if os.path.getsize(SEARCH_LOG) > 3 * 1024 * 1024:  # 超过 3 MB 只留后一半
            with open(SEARCH_LOG, encoding="utf-8") as fh:
                lines = fh.readlines()
            with open(SEARCH_LOG, "w", encoding="utf-8") as fh:
                fh.writelines(lines[len(lines) // 2:])
    except Exception:
        pass


def recent_searches(n: int = 50) -> list[dict[str, Any]]:
    try:
        with open(SEARCH_LOG, encoding="utf-8") as fh:
            lines = fh.readlines()[-max(1, min(n, 500)):]
        return [json.loads(x) for x in reversed(lines) if x.strip()]
    except Exception:
        return []


# ---------- 免费引擎每日检测：逐个试搜，失效的从搜索里跳过（不然要等它超时，还白占位置） ----------
HEALTH_FILE = os.environ.get("LUNA_ENGINE_HEALTH", "/app/backend/data/luna/engine_health.json")
HEALTH_TTL = 24 * 3600
_health_running = False


def _health_load() -> dict[str, Any]:
    try:
        with open(HEALTH_FILE, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


def dead_engines() -> set[str]:
    """最近一次检测（26 小时内）判定失效的引擎；检测过期了就在后台重新检测一次。"""
    h = _health_load()
    fresh = time.time() - float(h.get("at") or 0) < HEALTH_TTL + 2 * 3600
    if time.time() - float(h.get("at") or 0) > HEALTH_TTL and not _health_running:
        try:
            asyncio.get_running_loop().create_task(check_engines())
        except RuntimeError:
            pass
    if not fresh:
        return set()
    return {e for e, v in (h.get("engines") or {}).items() if not v.get("ok") and not v.get("temporary")}


def _test_query(engine: str) -> str:
    if engine in ENGINES["general_zh"]:
        return "深圳 天气"
    if engine in ENGINES["it"] and engine not in ENGINES["general"]:
        return "python asyncio gather"
    if engine in ENGINES["science"] and engine not in ENGINES["general"]:
        return "large language model quantization"
    if "images" in engine:
        return "Shenzhen Bay Park"
    if "news" in engine:
        return "Nvidia"
    return "NVIDIA DGX Spark"


async def check_engines() -> dict[str, Any]:
    """每个免费引擎单独搜一次：有结果算正常，记下耗时；没结果 / 报错算失效（原因写进去）。约 20～60 秒。"""
    global _health_running
    if _health_running:  # 已经有一次在跑（比如搜索时后台触发的）：等它跑完再返回结果
        for _ in range(120):
            await asyncio.sleep(1)
            if not _health_running:
                break
        return _health_load()
    _health_running = True
    try:
        names = list(dict.fromkeys([e for k in ("general", "general_zh", "news", "it", "science") for e in ENGINES[k]] + IMAGE_ENGINES))
        sem = asyncio.Semaphore(4)
        res: dict[str, Any] = {}
        async with aiohttp.ClientSession(trust_env=False) as s:

            async def one(e: str) -> None:
                async with sem:
                    t0 = time.time()
                    try:
                        if "images" in e:
                            params = {"q": _test_query(e), "format": "json", "categories": "images", "engines": e}
                            async with s.get(SEARX_URL.rstrip("/") + "/search", params=params, timeout=aiohttp.ClientTimeout(total=40)) as r:
                                j = await r.json(content_type=None)
                            n = len([x for x in j.get("results") or [] if (x.get("engine") or "") == e])
                            why = "；".join(f"{x[1]}" for x in j.get("unresponsive_engines") or [] if isinstance(x, (list, tuple)) and len(x) >= 2)
                        else:
                            g = await searx(_test_query(e), 5, session=s, engines=[e])
                            n = len(g["results"])
                            why = "；".join(g["failed"])
                        # SearXNG 的"Suspended"（被限流后暂停一阵）会自己恢复，被暂停时也是立刻跳过、不拖慢搜索：记为暂时，不算失效
                        temp = bool(re.search(r"Suspended|too many requests|429", why, re.I))
                        res[e] = {"ok": n > 0, "temporary": (not n) and temp, "results": n, "seconds": round(time.time() - t0, 1), "error": "" if n else (why or "没有结果")}
                    except Exception as ex:
                        res[e] = {"ok": False, "results": 0, "seconds": round(time.time() - t0, 1), "error": f"{type(ex).__name__}: {str(ex)[:80]}"}

            await asyncio.gather(*(one(e) for e in names))
        h = {"at": time.time(), "checked": time.strftime("%Y-%m-%d %H:%M", time.gmtime(time.time() + 8 * 3600)),
             "engines": {e: {**res[e], "name": engine_label(e)} for e in names}}
        os.makedirs(os.path.dirname(HEALTH_FILE), exist_ok=True)
        with open(HEALTH_FILE, "w", encoding="utf-8") as fh:
            json.dump(h, fh, ensure_ascii=False)
        return h
    finally:
        _health_running = False


def engine_health() -> dict[str, Any]:
    return _health_load()


async def searx(query: str, max_results: int, category: str = "general", time_range: str = "",
                session: aiohttp.ClientSession | None = None, engines: list[str] | None = None) -> dict[str, Any]:
    """搜一组关键词。返回 {query, results, failed}；failed = 这次没有回应的引擎和原因。
    engines 不给就按类别选；每日检测判定已失效的引擎跳过（全都失效时照旧全用，免得一条结果都没有）。"""
    cjk = bool(_CJK.search(query))
    if engines is None:
        engines = list(ENGINES.get(category) or ENGINES["general"])
        if category in ("general", "") and cjk:
            engines += ENGINES["general_zh"]
        dead = dead_engines()
        alive = [e for e in engines if e not in dead]
        engines = alive or engines
    params = {"q": query, "format": "json", "language": "zh-CN" if cjk else "en-US", "safesearch": "0", "engines": ",".join(engines)}
    if time_range in TIME_RANGES:
        params["time_range"] = time_range
    own = session is None
    s = session or aiohttp.ClientSession(trust_env=False)
    try:
        async with s.get(SEARX_URL.rstrip("/") + "/search", params=params, timeout=aiohttp.ClientTimeout(total=40)) as r:
            j = await r.json(content_type=None)
    finally:
        if own:
            await s.close()
    out = []
    seen = set()
    for it in j.get("results") or []:
        u = it.get("url")
        if not u or _norm_url(u) in seen:
            continue
        seen.add(_norm_url(u))
        out.append({"title": it.get("title") or "", "url": u, "snippet": (it.get("content") or "")[:300],
                    "engine": it.get("engine") or "", "engines": it.get("engines") or [], "date": (it.get("publishedDate") or "")[:10]})
        if len(out) >= max_results:
            break
    failed = [f"{e[0]}（{e[1]}）" for e in j.get("unresponsive_engines") or [] if isinstance(e, (list, tuple)) and len(e) >= 2]
    return {"query": query, "results": out, "failed": failed}


async def serper(s: aiohttp.ClientSession, key: str, query: str, n: int, category: str, time_range: str) -> list[dict[str, Any]]:
    """Serper.dev：Google 的真实结果。news / science 走它的新闻 / 学术接口；一次请求 1 个额度（num 超过 10 是 2 个）。"""
    cjk = bool(_CJK.search(query))
    path = {"news": "news", "science": "scholar"}.get(category, "search")
    body: dict[str, Any] = {"q": query, "num": 10 if n <= 10 else 20, "hl": "zh-cn" if cjk else "en", "gl": "cn" if cjk else "us"}
    if time_range in TIME_RANGES and path != "scholar":
        body["tbs"] = "qdr:" + time_range[0]
    ck = path + json.dumps(body, sort_keys=True, ensure_ascii=False)
    hit = _cache_get(ck)
    if hit is not None:  # 1 小时内搜过完全一样的：直接用，不扣额度
        return [{**r, "cached": True} for r in hit][:n]
    blocked = quota_block(1 if n <= 10 else 2)
    if blocked:
        raise RuntimeError(blocked)
    async with s.post(f"https://google.serper.dev/{path}", json=body, proxy=PROXY, timeout=aiohttp.ClientTimeout(total=20),
                      headers={"X-API-KEY": key, "Content-Type": "application/json"}) as r:
        j = await r.json(content_type=None)
        if r.status != 200:
            raise RuntimeError(f"HTTP {r.status} {str((j or {}).get('message') or j)[:100]}")
    count_usage("serper", 1 if n <= 10 else 2)
    eng = {"news": "google news", "scholar": "google scholar"}.get(path, "google")
    out = []
    ab = j.get("answerBox") or {}
    ans = ab.get("answer") or ab.get("snippet") or ""
    if ans and ab.get("link"):  # Google 页面顶上的直接答案（汇率、股价、定义…），放第一条
        out.append({"title": "Google 直接答案：" + (ab.get("title") or query), "url": ab["link"], "snippet": str(ans)[:300], "engine": eng,
                    "engines": [eng], "date": ""})
    for it in (j.get("news") if path == "news" else j.get("organic")) or []:
        if it.get("link") and not (out and it["link"] == out[0]["url"]):
            out.append({"title": it.get("title") or "", "url": it["link"], "snippet": (it.get("snippet") or "")[:300], "engine": eng,
                        "engines": [eng], "date": str(it.get("date") or it.get("year") or "")[:16]})
    _cache_put(ck, out)
    return out[:n]


async def tavily(s: aiohttp.ClientSession, key: str, query: str, n: int, category: str, time_range: str) -> list[dict[str, Any]]:
    """Tavily：给 AI 用的搜索接口，basic 深度一次 1 个额度，最多 20 条。"""
    body: dict[str, Any] = {"query": query, "max_results": min(n, 20), "search_depth": "basic", "topic": "news" if category == "news" else "general"}
    if time_range in TIME_RANGES:
        body["time_range"] = time_range
    async with s.post("https://api.tavily.com/search", json=body, proxy=PROXY, timeout=aiohttp.ClientTimeout(total=25),
                      headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"}) as r:
        j = await r.json(content_type=None)
        if r.status != 200:
            raise RuntimeError(f"HTTP {r.status} {str((j or {}).get('detail') or j)[:100]}")
    return [{"title": it.get("title") or "", "url": it["url"], "snippet": (it.get("content") or "")[:300], "engine": "tavily", "engines": ["tavily"],
             "date": str(it.get("published_date") or "")[:10]} for it in j.get("results") or [] if it.get("url")][:n]


IMAGE_ENGINES = ["bing images", "duckduckgo images", "wikicommons.images"]


async def image_search(query: str, n: int) -> tuple[list[dict[str, Any]], str]:
    """搜图：有 Serper 密钥用 Google 图片（num ≤ 10 扣 1 次，≤ 20 扣 2 次…），出错或没密钥用 SearXNG 的图片引擎。
    返回 ([{title, image, thumb, page, width, height, source}], 用的是什么)。"""
    key = api_keys().get("serper")
    free_note = "免费图片引擎"
    async with aiohttp.ClientSession(trust_env=False) as s:
        if key:
            try:
                num = 10 if n <= 10 else 20 if n <= 20 else 30
                ik = "images" + json.dumps([query, num], ensure_ascii=False)
                hit = _cache_get(ik)
                if hit:
                    return hit[:n], "Google 图片（1 小时内搜过，未扣额度）"
                blocked = quota_block(num // 10)
                if blocked:
                    raise RuntimeError(blocked)
                async with s.post("https://google.serper.dev/images", json={"q": query, "num": num, "hl": "zh-cn" if _CJK.search(query) else "en"},
                                  proxy=PROXY, timeout=aiohttp.ClientTimeout(total=20), headers={"X-API-KEY": key, "Content-Type": "application/json"}) as r:
                    j = await r.json(content_type=None)
                    if r.status != 200:
                        raise RuntimeError(f"HTTP {r.status}")
                count_usage("serper", int(j.get("credits") or num // 10))
                out = [{"title": it.get("title") or "", "image": it["imageUrl"], "thumb": it.get("thumbnailUrl") or it["imageUrl"],
                        "page": it.get("link") or "", "width": it.get("imageWidth"), "height": it.get("imageHeight"),
                        "source": it.get("domain") or it.get("source") or ""} for it in j.get("images") or [] if it.get("imageUrl")]
                if out:
                    _cache_put(ik, out)
                    return out[:n], "Google 图片"
            except Exception as e:
                if "上限" in str(e):
                    free_note = f"免费图片引擎（{e}）"
        params = {"q": query, "format": "json", "categories": "images", "engines": ",".join(IMAGE_ENGINES), "safesearch": "0"}
        try:
            async with s.get(SEARX_URL.rstrip("/") + "/search", params=params, timeout=aiohttp.ClientTimeout(total=40)) as r:
                j = await r.json(content_type=None)
        except Exception:
            return [], free_note
    out = []
    for it in j.get("results") or []:
        img = it.get("img_src")
        if not img:
            continue
        w = h = None
        m = re.match(r"(\d+)\s*[x×]\s*(\d+)", str(it.get("resolution") or ""))
        if m:
            w, h = int(m.group(1)), int(m.group(2))
        out.append({"title": it.get("title") or "", "image": img, "thumb": it.get("thumbnail_src") or img, "page": it.get("url") or "",
                    "width": w, "height": h, "source": engine_label(it.get("engine") or "")})
        if len(out) >= n:
            break
    return out, free_note


API_PROVIDERS = {"serper": ("Google（Serper）", serper), "tavily": ("Tavily", tavily)}


async def search_many(queries: list[str], per_query: int, category: str = "general", time_range: str = "") -> list[dict[str, Any]]:
    """
    并发搜多组关键词（SearXNG 最多 3 组同时进行，免得把免费引擎打到限流）。某一组出错不影响其它组。
    有搜索接口的密钥时，每组关键词同时问接口（先 serper 后 tavily，用第一个有密钥的）：接口的结果排在前面，
    SearXNG 的结果补在后面；接口出错（密钥失效、额度用完）就只用 SearXNG，并在该组的 api_error 里写明。
    """
    sem = asyncio.Semaphore(3)
    keys = api_keys()
    provider = next((p for p in ("serper", "tavily") if p in keys), None)
    async with aiohttp.ClientSession(trust_env=False) as s:

        async def free(q):
            async with sem:
                try:
                    return await searx(q, per_query, category, time_range, session=s)
                except Exception as e:
                    return {"query": q, "results": [], "failed": [], "error": f"{type(e).__name__}: {str(e)[:120]}"}

        async def paid(q):
            if not provider:
                return None
            try:
                return await API_PROVIDERS[provider][1](s, keys[provider], q, per_query, category, time_range)
            except Exception as e:
                return f"{type(e).__name__}: {str(e)[:140]}"

        async def one(q):
            # 2026-11-20 用户定：Serper、免费引擎都要用（模型还能用 fetch_pages / 浏览器自己上网），所以接口和 SearXNG 一起问
            g, api = await asyncio.gather(free(q), paid(q))
            if isinstance(api, str):
                g["api_error"] = f"{API_PROVIDERS[provider][0]} {api}"
            elif api is not None:
                seen = {_norm_url(r["url"]): r for r in api}
                rest = []
                for r in g["results"]:
                    hit = seen.get(_norm_url(r["url"]))
                    if hit is not None:  # 免费引擎也搜到了同一条：记到引擎列表里（几个引擎都搜到的更可信）
                        hit["engines"] = list(dict.fromkeys(list(hit.get("engines") or []) + [r.get("engine") or ""] + list(r.get("engines") or [])))
                    else:
                        rest.append(r)
                # Serper 常常一组就给满 per_query 条：免费引擎独有的结果再多留最多 3 条，不然它们永远挤不进来
                g["results"] = api[:per_query] + rest[:max(3, per_query - len(api[:per_query]))]
                g["api"] = API_PROVIDERS[provider][0]
                if api:
                    g.pop("error", None)
            return g

        return await asyncio.gather(*(one(q) for q in queries))


def merge_groups(groups: list[dict[str, Any]], total: int) -> list[dict[str, Any]]:
    """各组结果轮流取（每组的第 1 条、第 2 条…），按网址去重；同一网址被几组搜到就记下来（多组都搜到的更可信）。"""
    merged: list[dict[str, Any]] = []
    index: dict[str, dict[str, Any]] = {}
    depth = max((len(g["results"]) for g in groups), default=0)
    for i in range(depth):
        for g in groups:
            if i >= len(g["results"]):
                continue
            r = g["results"][i]
            k = _norm_url(r["url"])
            if k in index:
                if g["query"] not in index[k]["queries"]:
                    index[k]["queries"].append(g["query"])
                continue
            item = {**r, "queries": [g["query"]]}
            index[k] = item
            merged.append(item)
    return merged[:total]


def format_results(groups: list[dict[str, Any]], results: list[dict[str, Any]], pages: list[dict[str, Any]] | None,
                   category: str = "general", time_range: str = "") -> str:
    multi = len(groups) > 1
    got = len([p for p in pages or [] if not p.get("error")])
    scope = CATEGORY_NAMES.get(category, "网页") + ("，" + TIME_RANGES[time_range] if time_range in TIME_RANGES else "")
    if multi:
        head = f"[联网搜索·{scope}] {len(groups)} 组关键词，合并去重后 {len(results)} 条结果"
    else:
        head = f"[联网搜索·{scope}] 「{groups[0]['query']}」共 {len(results)} 条结果"
    lines = [head + (f"，已抓取其中 {got} 个网页正文" if pages else "") + "："]
    if multi:
        for g in groups:
            lines.append(f"- 「{g['query']}」{len(g['results'])} 条" + (f"（出错：{g['error']}）" if g.get("error") else ""))
    if results:  # 用户会问"用的什么搜索引擎"：按每条结果的主引擎统计
        cnt: dict[str, int] = {}
        for r in results:
            n = result_engines(r)[0] if result_engines(r) else "未知"
            cnt[n] = cnt.get(n, 0) + 1
        lines.append("结果来自：" + "、".join(f"{k} {v} 条" for k, v in sorted(cnt.items(), key=lambda x: -x[1])))
    api_err = sorted({g["api_error"] for g in groups if g.get("api_error")})
    if api_err:  # 密钥失效 / 额度用完要让用户知道：这时结果只来自免费引擎
        lines.append("（搜索接口出错，这次只用了免费引擎：" + "；".join(api_err) + "。请把这一点告诉用户）")
    failed = sorted({f for g in groups for f in g.get("failed") or []})
    if failed and len(results) < 5:  # 结果够用时不提：个别引擎偶尔限流是常态，写出来只会干扰回答
        lines.append("（这次没回应的搜索引擎：" + "、".join(failed) + "）")
    if not results:
        lines.append("没有搜到结果。可以换个说法、换成英文关键词，或去掉时间限制再搜。")
    by_url = {p["url"]: p for p in pages or []}
    for i, r in enumerate(results, 1):
        tags = []
        if r.get("date"):
            tags.append(r["date"])
        if multi and len(r.get("queries") or []) > 1:
            tags.append(f"{len(r['queries'])} 组关键词都搜到")
        lines.append(f"\n【{i}】{r['title']}" + (f"（{'，'.join(tags)}）" if tags else "") + f"\n{r['url']}\n引擎：{'、'.join(result_engines(r)) or '未知'}\n摘要：{r['snippet']}")
        p = by_url.get(r["url"])
        if p:
            if p.get("error"):
                lines.append(f"（抓取失败：{p['error']}）")
            else:
                more = f"…（全文 {p['chars']} 字，已截断）" if p["chars"] > len(p["text"]) else ""
                lines.append(f"正文：{p['text']}{more}")
    return "\n".join(lines)
