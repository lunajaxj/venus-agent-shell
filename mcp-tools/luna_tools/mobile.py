"""
Venus 手机版的后台（挂在 luna-mcp 同一端口，页面在 /m/）。
  - 账号沿用 Venus（/auth/login 拿令牌，Bearer 令牌访问下面的接口）；
  - 对话记录存在 Spark：/app/backend/data/luna/mobile/<用户>/<会话>.json；
  - 对话逻辑在服务端：调 :8000 的模型（流式），模型要调工具时经本机 MCP（http://127.0.0.1:8800/mcp）调
    web_search / fetch_pages / image_search；读不到的网页和 YouTube 用 spark-b 的浏览器补读（browser_read）；
  - 回答一边生成一边存盘，手机用 SSE 收；手机息屏 / 断网时后台照样写完，重新打开会话能看到结果。
接口：
  GET    /m/api/status                     模型名、搜索额度
  GET    /m/api/sessions                   会话列表
  POST   /m/api/sessions                   新建 {title?}
  GET    /m/api/sessions/{id}              会话全文（running = 还在生成）
  DELETE /m/api/sessions/{id}
  POST   /m/api/sessions/{id}/send         {text, searchMode: off|on|deep, thinking: bool} → SSE 事件流
  GET    /m/api/sessions/{id}/stream       正在生成的会话重新接上事件流
  POST   /m/api/sessions/{id}/stop
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import time
import uuid
from typing import Any, AsyncIterator

import aiohttp
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response, StreamingResponse

from luna_tools import web_search

LLM_URL = os.environ.get("LUNA_MOBILE_LLM", "http://host.docker.internal:8000/v1")
LLM_KEY = os.environ.get("LUNA_MOBILE_LLM_KEY", "local-vllm")
MCP_URL = os.environ.get("LUNA_MOBILE_MCP", "http://127.0.0.1:8800/mcp")
DATA = os.environ.get("LUNA_MOBILE_DATA", "/app/backend/data/luna/mobile")
STT_URL = os.environ.get("LUNA_MOBILE_STT", "http://host.docker.internal:8890/v1/audio/transcriptions")
HEALTH_FILE = os.environ.get("LUNA_SVC_HEALTH", "/app/backend/data/svc_health.json")
WEB_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "mobile_web")
MAX_ROUNDS = 14
# 一次回答里最多搜几轮（每轮可以同时搜好几组关键词）；到了就不再给工具，让模型按已有资料回答
SEARCH_ROUNDS = {"deep": 8}
SEARCH_ROUNDS_DEFAULT = 4
TOOL_RESULT_LIMIT = 58_000
BROWSER_MARK = "〔浏览器读取〕"  # 手机界面的解析（src/shared/searchParse.ts）认这个和 Venus 的〔Venus 浏览器读取〕

# ---------------------------------------------------------------- 提示词
SEARCH_NOTES = {
    "on": "【本轮要求联网】先用 web_search 查证再回答：一次给 2～4 组不同说法的关键词（国外的事要有英文关键词）；结果不够、过时或互相矛盾就换关键词再搜；"
          "关键数字、日期用 fetch_pages 读原文核对。回答里注明来源链接。",
    "deep": "【本轮要求深度联网研究】至少搜 3 轮再回答：第 1 轮 web_search 一次给 4～6 组不同角度的关键词（中英文都要有）铺开；第 2 轮针对第 1 轮的空白、矛盾和"
            "最新进展再搜（按需用 category=news / science / it 和 time_range）；第 3 轮用 fetch_pages 读 3～6 个最关键的原始来源核对。最后先给结论，再分点给依据，"
            "每条附来源链接，标明哪些只有单一来源、哪些说法互相矛盾。",
}


def system_prompt() -> str:
    t = time.gmtime(time.time() + 8 * 3600)
    wd = "一二三四五六日"[t.tm_wday]
    return (
        f"你是 Venus，用户的个人助手，运行在用户自己的两台 DGX Spark 上。今天是 {time.strftime('%Y-%m-%d', t)}（星期{wd}），北京时间 {time.strftime('%H:%M', t)}，"
        "用户在深圳。问到「最新」「这周」「今年」时以这个日期为准。用户现在用的是手机，回答尽量简洁，少用宽表格；链接一律写成 Markdown 链接 [简短文字](网址)，不要把长网址直接贴出来（手机上会占好几行）。\n"
        "【工具】查资料、找新闻用 web_search（一次给 2～4 组不同说法的关键词，国外的事要有英文关键词；第一轮不够就换关键词再搜）；"
        "用户给了网址（网页、PDF、YouTube 视频）要看内容用 fetch_pages（YouTube 会读出标题、简介和字幕全文）；找图用 image_search，"
        "回答里不用再贴图片（手机上会自动显示缩略图），给出原图和来源链接即可。"
        "用户发来的图片要找出处、问「这是谁 / 哪部作品 / 哪个角色 / 什么地方 / 在哪买 / 原图在哪」时，用 reverse_image_search 拿图片本身去搜（Google Lens），"
        "不要先自己猜名字再用 image_search 按关键词搜——猜错了结果就全偏了；以图搜图的结果再用 fetch_pages 读来源网页核对。只是问图里有什么、写了什么字，直接看图回答，不用搜。回答注明来源链接。用户问用了什么搜索引擎时，按搜索结果里的「结果来自」和每条的「引擎」如实回答。"
        "结果里写着读不到（要登录、真人验证、付费墙）的，如实告诉用户。搜索结果末尾的 [Serper …] 那一行是给界面显示用的，不要在回答里提；只有结果里写着「额度提醒」时，才在回答末尾用一句话转告用户。同一个工具连续失败 3 次就换方法或如实告诉用户。"
    )


TOOLS = [
    {"type": "function", "function": {
        "name": "web_search",
        "description": "联网搜索（Google 的结果排在前面，再补 Bing、DuckDuckGo、Yandex、维基等免费引擎），一次可以并发搜多组关键词，并把前几十条结果的网页正文抓回来。",
        "parameters": {"type": "object", "properties": {
            "query": {"type": "string", "description": "搜索关键词；可以一次给多组，每行一组（最多 8 组）。查国外资料要有英文关键词"},
            "max_results": {"type": "integer", "description": "每组最多几条，默认 10"},
            "fetch_pages": {"type": "boolean", "description": "是否抓网页正文，默认 true"},
            "category": {"type": "string", "description": "general 网页（默认）/ news 新闻 / it 技术 / science 论文"},
            "time_range": {"type": "string", "description": "只要最近的：day / week / month / year；默认不限"}},
            "required": ["query"]}}},
    {"type": "function", "function": {
        "name": "fetch_pages",
        "description": "读已知网址的正文（网页、PDF、YouTube 视频的字幕全文）。一次可以给多个网址。",
        "parameters": {"type": "object", "properties": {
            "urls": {"type": "array", "items": {"type": "string"}, "description": "网址列表，最多 10 个"},
            "page_chars": {"type": "integer", "description": "每个网页最多保留多少字，默认 6000"}},
            "required": ["urls"]}}},
    {"type": "function", "function": {
        "name": "image_search",
        "description": "搜图片（Google 图片）。用户要找图、看某样东西长什么样、要参考图时调用。",
        "parameters": {"type": "object", "properties": {
            "query": {"type": "string", "description": "图片搜索关键词"},
            "max_results": {"type": "integer", "description": "要几张，默认 12"}},
            "required": ["query"]}}},
    {"type": "function", "function": {
        "name": "reverse_image_search",
        "description": "以图搜图（Google Lens）：拿用户发来的图片本身去搜，返回 Google 对图片的识别、完全匹配（同一张图出现在哪些网页，找出处看这个）和外观相似的图片。"
                       "比 image_search 按关键词搜准得多。每次 10～30 秒；图片会发给 Google。",
        "parameters": {"type": "object", "properties": {
            "image_id": {"type": "string", "description": "要搜的图片 id（用户消息里「[图片 id：…]」那个）；不填就用最近一张"}},
            "required": []}}},
]

# ---------------------------------------------------------------- 存储


def _user_dir(user: str) -> str:
    d = os.path.join(DATA, re.sub(r"[^\w.-]", "_", user))
    os.makedirs(d, exist_ok=True)
    return d


def _path(user: str, sid: str) -> str:
    if not re.fullmatch(r"[0-9a-f-]{8,40}", sid):
        raise ValueError("bad id")
    return os.path.join(_user_dir(user), sid + ".json")


def load(user: str, sid: str) -> dict[str, Any] | None:
    try:
        with open(_path(user, sid), encoding="utf-8") as fh:
            return json.load(fh)
    except (FileNotFoundError, ValueError):
        return None


def save(user: str, s: dict[str, Any]) -> None:
    s["updatedAt"] = int(time.time() * 1000)
    p = _path(user, s["id"])
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(s, fh, ensure_ascii=False)
    os.replace(tmp, p)


def list_sessions(user: str) -> list[dict[str, Any]]:
    out = []
    for f in os.listdir(_user_dir(user)):
        if f.endswith(".json"):
            try:
                with open(os.path.join(_user_dir(user), f), encoding="utf-8") as fh:
                    s = json.load(fh)
                out.append({"id": s["id"], "title": s.get("title") or "新对话", "updatedAt": s.get("updatedAt", 0), "running": s["id"] in RUNNING})
            except Exception:
                pass
    return sorted(out, key=lambda x: -x["updatedAt"])


# ---------------------------------------------------------------- 搜索结果后处理（和 Venus 的 pageRescueCore.ts 同一套规则）
_RESCUABLE = re.compile(r"没有可读正文|HTTP (40[13]|419|429|5\d\d)|Timeout|ClientConnector|ServerDisconnected|ClientPayload|ClientOSError|SSL|Connection", re.I)
_SKIP = re.compile(r"\.(pdf|zip|rar|7z|exe|msi|dmg|apk|mp4|mp3|jpg|jpeg|png|gif|webp)(\?|$)", re.I)
_TAIL = re.compile(r"\n*\[(?:Serper [^\]\n]+|本月 Serper 额度已用 \d+ 次)\]\s*$")


def _split_tail(t: str) -> tuple[str, str]:
    m = _TAIL.search(t)
    return (t[:m.start()], t[m.start():]) if m else (t, "")


def _block_info(tool: str, b: str) -> tuple[str, bool, str]:
    lines = b.lstrip("\n").split("\n")
    if tool == "web_search":
        f = re.search(r"（抓取失败：([\s\S]*?)）\s*$", b)
        return (lines[1].strip() if len(lines) > 1 else "", bool(f), f.group(1) if f else "")
    head = re.sub(r"^【\d+】", "", lines[0]).strip()
    if head.startswith("http") and len(lines) > 1 and lines[1].startswith("抓取失败："):
        return head, True, lines[1]
    return (lines[1].strip() if len(lines) > 1 else "", False, "")


def failed_urls(tool: str, text: str, mx: int = 6) -> list[str]:
    from luna_tools.browser_read import YT_RE

    body, _ = _split_tail(text)
    out: list[str] = []
    for b in re.split(r"\n(?=【\d+】)", body)[1:]:
        url, failed, err = _block_info(tool, b)
        if not url.startswith("http") or url in out:
            continue
        yt = bool(YT_RE.match(url)) and (failed or tool == "fetch_pages" or "\n正文：" in b)
        if yt or (failed and not _SKIP.search(url) and _RESCUABLE.search(err)):
            out.append(url)
        if len(out) >= mx:
            break
    return out


def _clip(t: str, n: int) -> str:
    t = t.strip()
    return t[:n] + f"…（全文 {len(t)} 字，已截断）" if len(t) > n else t


def apply_rescued(tool: str, text: str, got: dict[str, dict[str, Any]], page_chars: int) -> str:
    if not got:
        return text
    body, tail = _split_tail(text)
    blocks = re.split(r"\n(?=【\d+】)", body)
    n = 0
    for i in range(1, len(blocks)):
        b = blocks[i]
        url, failed, _ = _block_info(tool, b)
        page = got.get(url)
        if not page:
            continue
        if page.get("error"):
            if failed:
                blocks[i] = re.sub(r"（抓取失败：([\s\S]*?)）(\s*)$", lambda m: f"（抓取失败：{m.group(1)}；{page['error']}）{m.group(2)}", b) if tool == "web_search" \
                    else re.sub(r"^(\n*【\d+】\S+\n抓取失败：)(.*)$", lambda m: m.group(1) + m.group(2) + "；" + page["error"], b, flags=re.M)
            continue
        limit = 20000 if page.get("youtube") else page_chars
        new = BROWSER_MARK + _clip(page["text"], limit)
        trail = re.search(r"\s*$", b).group(0)
        if tool == "web_search":
            if failed:
                blocks[i] = re.sub(r"（抓取失败：[\s\S]*?）(\s*)$", lambda m: "正文：" + new + m.group(1), b)
                n += 1
            elif "\n正文：" in b:
                blocks[i] = b[:b.index("\n正文：")] + "\n正文：" + new + trail
        else:
            lead = re.match(r"^\n*", b).group(0)
            idx = (re.match(r"^【\d+】", b[len(lead):]) or [""])[0]
            blocks[i] = f"{lead}{idx}{page.get('title') or ''}\n{url}\n{new}{trail}"
            n += 1 if failed else 0
    out = "\n".join(blocks)
    if n and tool == "web_search":
        out = re.sub(r"已抓取其中 (\d+) 个网页正文", lambda m: f"已抓取其中 {int(m.group(1)) + n} 个网页正文（其中 {n} 个是用浏览器补读的）", out, count=1)
    return out + tail


def fit_result(tool: str, text: str, limit: int = TOOL_RESULT_LIMIT) -> str:
    """太长时按比例压短每篇正文，条目和额度行都保留（不能从尾部一刀切）。"""
    if len(text) <= limit or tool not in ("web_search", "fetch_pages"):
        return text[:limit] + (f"\n…（结果过长，已截断 {len(text) - limit} 字）" if len(text) > limit else "")
    body, tail = _split_tail(text)
    blocks = re.split(r"\n(?=【\d+】)", body)
    parts = []
    for i, b in enumerate(blocks):
        if i and tool == "web_search" and "\n正文：" in b:
            k = b.index("\n正文：") + 4
            parts.append([b[:k], b[k:]])
        elif i and tool == "fetch_pages" and b.lstrip("\n").count("\n") >= 2 and not b.lstrip("\n").split("\n")[1].startswith("抓取失败："):
            lead = b[:len(b) - len(b.lstrip("\n"))]
            ls = b.lstrip("\n").split("\n")
            parts.append([lead + "\n".join(ls[:2]) + "\n", "\n".join(ls[2:])])
        else:
            parts.append([b, ""])
    fixed = sum(len(p[0]) + 1 for p in parts) + len(tail)
    pages = [p for p in parts if p[1]]
    if not pages:
        return text[:limit]
    budget = max(len(pages) * 200, limit - fixed - len(pages) * 30)
    left = len(pages)
    for p in sorted(pages, key=lambda x: len(x[1])):
        share = budget // left
        if len(p[1]) > share:
            total = re.search(r"…（全文 (\d+) 字，已截断）\s*$", p[1])
            raw = re.sub(r"…（全文 \d+ 字，已截断）\s*$", "", p[1])
            p[1] = raw[:max(150, share - 20)].rstrip() + f"…（全文 {total.group(1) if total else len(raw)} 字，已截断）"
        budget -= len(p[1])
        left -= 1
    return "\n".join(a + b for a, b in parts) + tail


# ---------------------------------------------------------------- 上传（图片 / 文件）
def _need_user_late(fn):
    """和下面的 _need_user 一样（这几个接口定义在它前面）"""
    async def wrap(request: Request):
        user = _user(request)
        if not user:
            return JSONResponse({"error": "要先登录"}, status_code=401)
        return await fn(request, user)
    return wrap


MAX_UPLOAD = 25 * 1024 * 1024
FILE_CHARS = 60_000          # 一个文件最多给模型多少字（和电脑版附件一样）
IMG_EXT = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/heic": "heic"}


def _files_dir(user: str) -> str:
    d = os.path.join(_user_dir(user), "files")
    os.makedirs(d, exist_ok=True)
    return d


def _xml_text(xml: bytes, para_tag: str) -> str:
    """Word / PPT 的 XML 抽文字：每个段落一行，段内的 <w:t>/<a:t> 拼起来。"""
    import html as _h
    out = []
    for para in re.split(rf"</{para_tag}>".encode(), xml):
        ts = re.findall(rb"<(?:w|a):t(?:\s[^>]*)?>([^<]*)</(?:w|a):t>", para)
        line = "".join(_h.unescape(t.decode("utf-8", "replace")) for t in ts).strip()
        if line:
            out.append(line)
    return "\n".join(out)


def extract_text(name: str, ctype: str, data: bytes) -> str:
    """文件 → 文字。PDF（pypdf）、Word / PPT（直接读压缩包里的 XML）、Excel（openpyxl）、其余当文本（自动认 UTF-8 / GBK）。"""
    import io as _io
    import zipfile

    low = name.lower()
    if low.endswith(".pdf") or "pdf" in ctype:
        return web_search.pdf_text(data)
    if low.endswith(".docx"):
        z = zipfile.ZipFile(_io.BytesIO(data))
        parts = ["word/document.xml"] + sorted(n for n in z.namelist() if re.match(r"word/(header|footer|footnotes)\d*\.xml", n))
        return "\n".join(t for t in (_xml_text(z.read(n), "w:p") for n in parts if n in z.namelist()) if t)
    if low.endswith(".pptx"):
        z = zipfile.ZipFile(_io.BytesIO(data))
        slides = sorted((n for n in z.namelist() if re.match(r"ppt/slides/slide\d+\.xml$", n)), key=lambda n: int(re.findall(r"\d+", n)[-1]))
        return "\n\n".join(f"〔第 {i} 页〕\n{_xml_text(z.read(n), 'a:p')}" for i, n in enumerate(slides, 1))
    if low.endswith((".xlsx", ".xlsm")):
        from openpyxl import load_workbook
        wb = load_workbook(_io.BytesIO(data), read_only=True, data_only=True)
        out = []
        for ws in wb.worksheets:
            out.append(f"〔工作表：{ws.title}〕")
            for n, row in enumerate(ws.iter_rows(values_only=True)):
                if n >= 2000:
                    out.append("…（行数太多，只读了前 2000 行）")
                    break
                cells = ["" if v is None else str(v) for v in row]
                if any(cells):
                    out.append("\t".join(cells).rstrip())
        return "\n".join(out)
    if low.endswith((".doc", ".xls", ".ppt")):
        raise ValueError("这是旧版 Office 格式（.doc / .xls / .ppt），请另存为 .docx / .xlsx / .pptx 再发")
    text = web_search.decode_page(data, None)
    if "\x00" in text[:2000]:
        raise ValueError("这个文件不是文字内容，读不了")
    return text


@_need_user_late
async def api_upload(request: Request, user: str):
    """上传一个图片或文件（原始内容放在请求体里，文件名在 ?name=）。图片原样存着给模型看；文件抽出文字存成 .txt。"""
    name = os.path.basename(request.query_params.get("name") or "file")[:120]
    ctype = (request.headers.get("content-type") or "").split(";")[0].lower()
    data = await request.body()
    if not data:
        return JSONResponse({"error": "文件是空的"}, status_code=400)
    if len(data) > MAX_UPLOAD:
        return JSONResponse({"error": "文件太大了（超过 25 MB）"}, status_code=413)
    fid = uuid.uuid4().hex[:16]
    d = _files_dir(user)
    if ctype.startswith("image/"):
        ext = IMG_EXT.get(ctype, "jpg")
        with open(os.path.join(d, f"{fid}.{ext}"), "wb") as fh:
            fh.write(data)
        meta = {"id": fid, "kind": "image", "name": name, "file": f"{fid}.{ext}", "type": ctype, "size": len(data)}
    else:
        try:
            text = await asyncio.to_thread(extract_text, name, ctype, data)
        except ValueError as e:
            return JSONResponse({"error": str(e)}, status_code=400)
        except Exception as e:
            return JSONResponse({"error": f"读不出这个文件：{type(e).__name__}"}, status_code=400)
        text = text.strip()
        if not text:
            return JSONResponse({"error": "这个文件里没有读出文字（可能是扫描件或纯图片）"}, status_code=400)
        with open(os.path.join(d, f"{fid}.txt"), "w", encoding="utf-8") as fh:
            fh.write(text)
        meta = {"id": fid, "kind": "file", "name": name, "file": f"{fid}.txt", "chars": len(text), "preview": text[:200]}
    with open(os.path.join(d, f"{fid}.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False)
    return JSONResponse(meta)


def _file_meta(user: str, fid: str) -> dict[str, Any] | None:
    if not re.fullmatch(r"[0-9a-f]{16}", fid or ""):
        return None
    try:
        with open(os.path.join(_files_dir(user), fid + ".json"), encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        return None


@_need_user_late
async def api_file(request: Request, user: str):
    """取回上传的图片（对话里显示缩略图用；<img> 带不了请求头，所以也认 ?token=）。"""
    meta = _file_meta(user, request.path_params["fid"])
    if not meta or meta["kind"] != "image":
        return JSONResponse({"error": "没有这个文件"}, status_code=404)
    return FileResponse(os.path.join(_files_dir(user), meta["file"]), media_type=meta.get("type") or "image/jpeg",
                        headers={"Cache-Control": "private, max-age=31536000"})


def _image_part(user: str, att: dict[str, Any]) -> dict[str, Any] | None:
    import base64
    meta = _file_meta(user, att.get("id", ""))
    if not meta or meta["kind"] != "image":
        return None
    with open(os.path.join(_files_dir(user), meta["file"]), "rb") as fh:
        b = fh.read()
    return {"type": "image_url", "image_url": {"url": f"data:{meta.get('type') or 'image/jpeg'};base64," + base64.b64encode(b).decode()}}


def _file_text(user: str, att: dict[str, Any], limit: int) -> str:
    meta = _file_meta(user, att.get("id", ""))
    if not meta or meta["kind"] != "file":
        return f"【附件：{att.get('name', '')}】（文件已不在了）"
    with open(os.path.join(_files_dir(user), meta["file"]), encoding="utf-8") as fh:
        t = fh.read()
    more = f"\n…（附件共 {len(t)} 字，这里只给了前 {limit} 字）" if len(t) > limit else ""
    return f"【附件：{meta['name']}】\n{t[:limit]}{more}\n【附件结束】"


# ---------------------------------------------------------------- 对话逻辑
RUNNING: dict[str, "Run"] = {}


class Run:
    """一次正在进行的回答：事件广播给所有在听的手机页面（可以中途重新接上）。"""

    def __init__(self, user: str, sid: str):
        self.user, self.sid = user, sid
        self.listeners: list[asyncio.Queue] = []
        self.history: list[dict[str, Any]] = []
        self.stop = False
        self.task: asyncio.Task | None = None

    def emit(self, ev: dict[str, Any]) -> None:
        self.history.append(ev)
        for q in self.listeners:
            q.put_nowait(ev)

    async def events(self) -> AsyncIterator[str]:
        q: asyncio.Queue = asyncio.Queue()
        for ev in self.history:
            q.put_nowait(ev)
        self.listeners.append(q)
        try:
            while True:
                try:
                    ev = await asyncio.wait_for(q.get(), 20)
                except asyncio.TimeoutError:
                    yield ": ping\n\n"  # 保活，免得手机 / 代理断开
                    continue
                yield "data: " + json.dumps(ev, ensure_ascii=False) + "\n\n"
                if ev["type"] in ("done", "error"):
                    return
        finally:
            self.listeners.remove(q)


def _api_messages(s: dict[str, Any], user: str = "") -> list[dict[str, Any]]:
    """会话 → 发给模型的 messages。两轮以前的工具结果只留开头（原文还在会话记录里），省上下文。
    图片：最近两轮的图片原图给模型看，更早的换成一句说明；附件：最近两轮给全文（每个最多 6 万字），更早的只给开头 2000 字。"""
    msgs: list[dict[str, Any]] = [{"role": "system", "content": system_prompt()}]
    user_idx = [i for i, m in enumerate(s["messages"]) if m["role"] == "user"]
    old_before = user_idx[-2] if len(user_idx) >= 2 else 0
    for i, m in enumerate(s["messages"]):
        if m["role"] == "user":
            c = m["content"]
            recent = i >= old_before
            for f in m.get("files") or []:
                c += "\n\n" + _file_text(user, f, FILE_CHARS if recent else 2000)
            if m.get("searchMode") in SEARCH_NOTES and i == user_idx[-1]:
                c += "\n\n" + SEARCH_NOTES[m["searchMode"]]
            imgs = m.get("images") or []
            if imgs:
                c += "\n" + " ".join(f"[图片 id：{a['id']}]" for a in imgs)
            parts = [p for p in (_image_part(user, a) for a in imgs) if p] if recent and user else []
            if parts:
                msgs.append({"role": "user", "content": [{"type": "text", "text": c}, *parts]})
            else:
                if imgs:
                    c += f"\n\n（这条消息附了 {len(imgs)} 张图片，之前已经看过）"
                msgs.append({"role": "user", "content": c})
        elif m["role"] == "assistant":
            calls = m.get("toolCalls") or []
            a: dict[str, Any] = {"role": "assistant", "content": m.get("content") or ""}
            if calls:
                a["tool_calls"] = [{"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": c.get("arguments") or "{}"}} for c in calls]
            msgs.append(a)
            for c in calls:
                r = c.get("result") or ""
                if i < old_before and len(r) > 700:
                    r = f"[工具 {c['name']} 的结果节选，原 {len(r)} 字]\n{r[:600]}\n…（完整内容已省略）"
                msgs.append({"role": "tool", "tool_call_id": c["id"], "content": r})
    return msgs


async def _served_model(s: aiohttp.ClientSession) -> str:
    async with s.get(LLM_URL + "/models", headers={"Authorization": f"Bearer {LLM_KEY}"}, timeout=aiohttp.ClientTimeout(total=10)) as r:
        j = await r.json(content_type=None)
    return j["data"][0]["id"]


async def _call_tool(name: str, args: dict[str, Any], on_status) -> str:
    from fastmcp import Client

    async def progress(p, t, msg):
        if msg:
            await on_status(msg)

    if name == "fetch_pages":
        args = {**args, "page_chars": int(args.get("page_chars") or 6000)}
    async with Client(MCP_URL, progress_handler=progress) as c:
        r = await c.call_tool(name, args, raise_on_error=False)
    text = "\n".join(getattr(b, "text", "") for b in r.content if getattr(b, "type", "") == "text")
    if name in ("web_search", "fetch_pages") and text:
        urls = failed_urls(name, text)
        if urls:
            from luna_tools.browser_read import YT_RE, read_with_browser

            yt = sum(1 for u in urls if YT_RE.match(u))
            await on_status(f"正在用浏览器读 {yt} 个 YouTube 视频…" if yt == len(urls) else f"{len(urls)} 个网页直接读不到，正在用浏览器补读…")
            got = await read_with_browser(urls)
            await on_status(f"浏览器补读：{sum(1 for v in got.values() if not v.get('error'))} / {len(urls)} 个读到了")
            text = apply_rescued(name, text, got, int(args.get("page_chars") or 2500))
        text = fit_result(name, text)
    return text or f"[工具 {name} 没有返回内容]"


async def _reverse_search(user: str, s: dict[str, Any], args: dict[str, Any], on_status) -> str:
    from luna_tools.lens import lens_search

    fid = str(args.get("image_id") or "").strip()
    if not fid:
        for m in reversed(s["messages"]):
            if m["role"] == "user" and m.get("images"):
                fid = m["images"][-1]["id"]
                break
    meta = _file_meta(user, fid) if fid else None
    if not meta or meta["kind"] != "image":
        return "[以图搜图] 这个对话里没有找到这张图片（用户要先在输入框左边的「＋」发一张图）。"
    with open(os.path.join(_files_dir(user), meta["file"]), "rb") as fh:
        data = fh.read()
    return await lens_search(data, meta.get("type") or "image/jpeg", on_status)


async def _run(run: Run, s: dict[str, Any], thinking: bool) -> None:
    user = run.user
    asst: dict[str, Any] = {}
    last_user = next((m for m in reversed(s["messages"]) if m["role"] == "user"), {})
    max_search = SEARCH_ROUNDS.get(last_user.get("searchMode") or "", SEARCH_ROUNDS_DEFAULT)
    tool_rounds = 0
    empty = 0
    nudge = ""  # 只在这次回答里临时加给模型的系统提醒（不存进会话）
    try:
        async with aiohttp.ClientSession(trust_env=False) as http:
            model = await _served_model(http)
            for rnd in range(MAX_ROUNDS):
                asst = {"id": str(uuid.uuid4()), "role": "assistant", "content": "", "reasoning": "", "toolCalls": [], "createdAt": int(time.time() * 1000), "model": model}
                s["messages"].append(asst)
                run.emit({"type": "message", "message": {k: v for k, v in asst.items()}})
                no_tools = tool_rounds >= max_search
                if no_tools:
                    nudge = (f"（系统：这次回答已经搜了 {tool_rounds} 轮，不能再搜了。现在就根据上面已经拿到的资料回答用户："
                             "先给结论，查到的写清来源，没查到或不确定的直说没查到，不要编。）")
                api_msgs = _api_messages({"messages": s["messages"][:-1]}, user)
                if nudge:
                    api_msgs.append({"role": "user", "content": nudge})
                body = {"model": model, "messages": api_msgs, "stream": True,
                        "max_tokens": 8000, "temperature": 0.6,
                        "chat_template_kwargs": {"enable_thinking": thinking, "clear_thinking": True, "reasoning_effort": "low"}}
                if not no_tools:
                    body["tools"] = TOOLS
                calls: dict[int, dict[str, Any]] = {}
                finish = ""
                last_save = time.time()
                async with http.post(LLM_URL + "/chat/completions", json=body, headers={"Authorization": f"Bearer {LLM_KEY}"},
                                     timeout=aiohttp.ClientTimeout(total=None, sock_read=300)) as r:
                    if r.status != 200:
                        raise RuntimeError(f"模型接口 {r.status}：{(await r.text())[:200]}")
                    async for raw in r.content:
                        if run.stop:
                            break
                        line = raw.decode("utf-8", "replace").strip()
                        if not line.startswith("data:") or line == "data: [DONE]":
                            continue
                        try:
                            ch = json.loads(line[5:])["choices"][0]
                            d = ch.get("delta") or {}
                            finish = ch.get("finish_reason") or finish
                        except Exception:
                            continue
                        if d.get("reasoning_content"):
                            asst["reasoning"] += d["reasoning_content"]
                            run.emit({"type": "reasoning", "id": asst["id"], "delta": d["reasoning_content"]})
                        if d.get("content"):
                            asst["content"] += d["content"]
                            run.emit({"type": "delta", "id": asst["id"], "delta": d["content"]})
                        for tc in d.get("tool_calls") or []:
                            c = calls.setdefault(tc.get("index", 0), {"id": "", "name": "", "arguments": ""})
                            c["id"] = tc.get("id") or c["id"]
                            fn = tc.get("function") or {}
                            c["name"] += fn.get("name") or ""
                            c["arguments"] += fn.get("arguments") or ""
                        if time.time() - last_save > 2:
                            save(user, s)
                            last_save = time.time()
                if run.stop:
                    asst["content"] += "\n\n（已停止）"
                    break
                if not calls and not asst["content"].strip():
                    # 模型只思考、没回复也没调工具（工具结果很长时偶尔会这样）：提醒它两次，还不行就告诉用户
                    s["messages"].remove(asst)
                    run.emit({"type": "drop", "id": asst["id"]})
                    if empty < 2:
                        empty += 1
                        why = "思考太长被截断了" if finish == "length" else "只在思考里打了草稿，没有给出回复"
                        nudge = f"（系统：你上一步{why}。不要再长篇思考，直接把结论写出来回复用户{'' if no_tools else '，确实缺资料再调用工具'}。）"
                        continue
                    asst["content"] = f"⚠️ 模型连续 3 次没有给出回复（finish={finish or '未知'}）。回复「继续」再试，或者新开一个对话。"
                    s["messages"].append(asst)
                    run.emit({"type": "message", "message": {k: v for k, v in asst.items()}})
                    break
                if not calls:
                    break
                nudge = ""
                tool_rounds += 1
                # 执行工具：一次要调好几个时同时跑（比如读 YouTube 30 秒的同时搜图），一个出错不影响别的
                async def one(c: dict[str, Any]) -> None:
                    tc = {"id": c["id"] or "call_" + uuid.uuid4().hex[:12], "name": c["name"], "arguments": c["arguments"] or "{}",
                          "status": "running", "statusLines": [], "result": ""}
                    asst["toolCalls"].append(tc)
                    run.emit({"type": "tool_start", "id": asst["id"], "call": dict(tc)})
                    t0 = time.time()

                    async def on_status(msg: str) -> None:
                        from luna_tools.lens import CAPTCHA_MARK

                        if msg.startswith(CAPTCHA_MARK):
                            msg = msg[len(CAPTCHA_MARK):]
                            run.emit({"type": "captcha", "callId": tc["id"], "text": msg})
                        tc["statusLines"].append(msg)
                        run.emit({"type": "tool_status", "id": asst["id"], "callId": tc["id"], "line": msg})

                    try:
                        args = json.loads(tc["arguments"] or "{}")
                        if tc["name"] == "reverse_image_search":
                            tc["result"] = await _reverse_search(user, s, args, on_status)
                        elif tc["name"] not in ("web_search", "fetch_pages", "image_search"):
                            raise ValueError(f"没有这个工具：{tc['name']}")
                        else:
                            tc["result"] = await _call_tool(tc["name"], args, on_status)
                        tc["status"] = "done"
                    except Exception as e:
                        tc["result"] = f"[工具 {tc['name']} 调用失败] {type(e).__name__}: {str(e)[:300]}"
                        tc["status"] = "error"
                    tc["seconds"] = round(time.time() - t0, 1)
                    run.emit({"type": "tool_done", "id": asst["id"], "call": dict(tc)})
                    save(user, s)

                await asyncio.gather(*(one(c) for c in calls.values()))
                if run.stop:
                    asst["content"] += "（已停止）"  # 停在两轮工具之间时也让用户看得出是自己停的，不是没答完
                    run.emit({"type": "delta", "id": asst["id"], "delta": "（已停止）"})
                    break
            else:
                asst["content"] += "\n\n（到了单轮最多调用工具的次数，先停在这里）"
        run.emit({"type": "done"})
    except asyncio.CancelledError:
        if asst:
            for c in asst.get("toolCalls") or []:
                if c.get("status") == "running":
                    c["status"], c["result"] = "error", c.get("result") or "（已停止）"
                    run.emit({"type": "tool_done", "id": asst["id"], "call": dict(c)})
            asst["content"] = (asst.get("content") or "") + "（已停止）"
            if asst not in s["messages"]:
                s["messages"].append(asst)
            run.emit({"type": "delta", "id": asst["id"], "delta": "（已停止）"})
        run.emit({"type": "done"})
    except Exception as e:
        if asst is not None:
            asst["error"] = f"{type(e).__name__}: {str(e)[:300]}"
        run.emit({"type": "error", "error": f"{type(e).__name__}: {str(e)[:300]}"})
    finally:
        s["messages"] = [m for m in s["messages"] if not (m["role"] == "assistant" and not m.get("content") and not m.get("toolCalls") and not m.get("error"))]
        save(user, s)
        RUNNING.pop(run.sid, None)


# ---------------------------------------------------------------- HTTP


def _user(request: Request) -> str | None:
    from luna_tools import accounts

    u = accounts._auth(request)
    return u.get("username") if u else None


def _need_user(fn):
    async def wrap(request: Request):
        user = _user(request)
        if not user:
            return JSONResponse({"error": "要先登录"}, status_code=401)
        return await fn(request, user)
    return wrap


@_need_user
async def api_status(request: Request, user: str):
    try:
        async with aiohttp.ClientSession(trust_env=False) as http:
            model = await _served_model(http)
    except Exception:
        model = ""
    try:  # 服务守护（~/ai/bin/svc_guard.sh，每 2 分钟）写的状态
        with open(HEALTH_FILE, encoding="utf-8") as fh:
            health = json.load(fh)
    except Exception:
        health = None
    return JSONResponse({"user": user, "model": model, "credit": await web_search.credit_status(), "health": health})


@_need_user
async def api_stt(request: Request, user: str):
    """语音输入：手机录的音（webm / mp4 / wav）转给 Spark A 上的语音识别服务（SenseVoice，纯 CPU，:8890），返回文字。"""
    data = await request.body()
    if not data:
        return JSONResponse({"error": "没有收到录音"}, status_code=400)
    if len(data) > 20 * 1024 * 1024:
        return JSONResponse({"error": "录音太长了（超过 20 MB）"}, status_code=413)
    ct = (request.headers.get("content-type") or "audio/webm").split(";")[0]
    ext = {"audio/webm": "webm", "audio/mp4": "m4a", "audio/aac": "aac", "audio/ogg": "ogg", "audio/wav": "wav", "audio/x-wav": "wav"}.get(ct, "webm")
    form = aiohttp.FormData()
    form.add_field("file", data, filename=f"audio.{ext}", content_type=ct)
    form.add_field("model", "whisper-1")
    form.add_field("language", "auto")
    try:
        async with aiohttp.ClientSession(trust_env=False) as http:
            async with http.post(STT_URL, data=form, timeout=aiohttp.ClientTimeout(total=120)) as r:
                j = await r.json(content_type=None)
                if r.status != 200:
                    return JSONResponse({"error": f"语音识别出错（{r.status}）：{str(j)[:200]}"}, status_code=502)
    except Exception as e:
        return JSONResponse({"error": f"连不上语音识别服务：{type(e).__name__}"}, status_code=502)
    return JSONResponse({"text": (j.get("text") or "").strip()})


@_need_user
async def api_sessions(request: Request, user: str):
    if request.method == "POST":
        j = await request.json() if (request.headers.get("content-length") or "0") != "0" else {}
        s = {"id": str(uuid.uuid4()), "title": (j.get("title") or "新对话")[:40], "messages": [], "createdAt": int(time.time() * 1000)}
        save(user, s)
        return JSONResponse(s)
    return JSONResponse({"items": list_sessions(user)})


@_need_user
async def api_session(request: Request, user: str):
    sid = request.path_params["sid"]
    if request.method == "DELETE":
        # 会话里上传的图片 / 附件一起删掉（不然照片会一直堆在 Spark 上）
        old = load(user, sid) or {}
        for m in old.get("messages", []):
            for a in (m.get("images") or []) + (m.get("files") or []):
                meta = _file_meta(user, a.get("id", ""))
                for f in ([meta["file"]] if meta else []) + ([a["id"] + ".json"] if meta else []):
                    try:
                        os.remove(os.path.join(_files_dir(user), f))
                    except FileNotFoundError:
                        pass
        try:
            os.remove(_path(user, sid))
        except (FileNotFoundError, ValueError):
            pass
        return JSONResponse({"ok": True})
    s = load(user, sid)
    if not s:
        return JSONResponse({"error": "没有这个会话"}, status_code=404)
    return JSONResponse({**s, "running": sid in RUNNING})


def _sse(run: Run) -> StreamingResponse:
    return StreamingResponse(run.events(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@_need_user
async def api_send(request: Request, user: str):
    sid = request.path_params["sid"]
    s = load(user, sid)
    if not s:
        return JSONResponse({"error": "没有这个会话"}, status_code=404)
    if sid in RUNNING:
        return JSONResponse({"error": "上一个回答还在生成"}, status_code=409)
    j = await request.json()
    text = str(j.get("text") or "").strip()
    atts = [m for m in (_file_meta(user, str(x)) for x in (j.get("attachments") or [])[:10]) if m]
    images = [{"id": m["id"], "name": m["name"]} for m in atts if m["kind"] == "image"]
    files = [{"id": m["id"], "name": m["name"], "chars": m.get("chars", 0)} for m in atts if m["kind"] == "file"]
    if not text and not atts:
        return JSONResponse({"error": "没有内容"}, status_code=400)
    if not text:
        text = "请看图片。" if images and not files else "请看附件。"
    mode = j.get("searchMode") if j.get("searchMode") in ("on", "deep") else None
    um = {"id": str(uuid.uuid4()), "role": "user", "content": text, "createdAt": int(time.time() * 1000)}
    if images:
        um["images"] = images
    if files:
        um["files"] = files
    if mode:
        um["searchMode"] = mode
    s["messages"].append(um)
    if not any(m["role"] == "user" for m in s["messages"][:-1]):
        s["title"] = re.sub(r"\s+", " ", text)[:30]
    save(user, s)
    run = Run(user, sid)
    RUNNING[sid] = run
    run.emit({"type": "user", "message": um})
    run.task = asyncio.create_task(_run(run, s, bool(j.get("thinking", True))))
    return _sse(run)


@_need_user
async def api_stream(request: Request, user: str):
    run = RUNNING.get(request.path_params["sid"])
    if not run or run.user != user:
        return JSONResponse({"running": False})
    return _sse(run)


@_need_user
async def api_browser_control(request: Request, user: str):
    """打开 / 关闭 spark-b 浏览器实时画面的可控模式（手机上过人机验证用）。"""
    from luna_tools.lens import _vb

    on = request.query_params.get("on", "0") in ("1", "true")
    try:
        st = await _vb("POST", f"/control?on={1 if on else 0}&minutes=10")
    except Exception as e:
        return JSONResponse({"error": f"连不上 Spark 浏览器：{type(e).__name__}"}, status_code=502)
    return JSONResponse({"mode": st.get("mode"), "left": st.get("control_seconds_left", 0)})


@_need_user
async def api_stop(request: Request, user: str):
    run = RUNNING.get(request.path_params["sid"])
    if run and run.user == user:
        run.stop = True
        if run.task and not run.task.done():
            run.task.cancel()
    return JSONResponse({"ok": True})


async def page(request: Request):
    """/m/ 下的静态文件（手机页面）；找不到的路径都回 index.html（单页应用）。"""
    rel = request.path_params.get("path", "") or "index.html"
    p = os.path.normpath(os.path.join(WEB_DIR, rel))
    if not p.startswith(WEB_DIR) or not os.path.isfile(p):
        p = os.path.join(WEB_DIR, "index.html")
    if not os.path.isfile(p):
        return Response("手机版页面还没有部署", status_code=404)
    headers = {"Cache-Control": "no-cache"} if p.endswith((".html", ".webmanifest")) else {"Cache-Control": "max-age=31536000"}
    return FileResponse(p, headers=headers)


def register(mcp) -> None:
    mcp.custom_route("/m/api/status", methods=["GET"])(api_status)
    mcp.custom_route("/m/api/stt", methods=["POST"])(api_stt)
    mcp.custom_route("/m/api/upload", methods=["POST"])(api_upload)
    mcp.custom_route("/m/api/browser/control", methods=["POST"])(api_browser_control)
    mcp.custom_route("/m/api/files/{fid}", methods=["GET"])(api_file)
    mcp.custom_route("/m/api/sessions", methods=["GET", "POST"])(api_sessions)
    mcp.custom_route("/m/api/sessions/{sid}", methods=["GET", "DELETE"])(api_session)
    mcp.custom_route("/m/api/sessions/{sid}/send", methods=["POST"])(api_send)
    mcp.custom_route("/m/api/sessions/{sid}/stream", methods=["GET"])(api_stream)
    mcp.custom_route("/m/api/sessions/{sid}/stop", methods=["POST"])(api_stop)
    mcp.custom_route("/m", methods=["GET"])(lambda request: Response(status_code=307, headers={"Location": "/m/"}))
    mcp.custom_route("/m/", methods=["GET"])(page)
    mcp.custom_route("/m/{path:path}", methods=["GET"])(page)
