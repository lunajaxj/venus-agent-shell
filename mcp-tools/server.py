"""
Luna MCP 工具服务（部署在 Spark A 上运行）。

把 Open WebUI 里的工具（owui_tools/，源码原样）包装成 MCP 工具，以 Streamable HTTP 对外提供：
  http://<spark-a>:8800/mcp      MCP 端点
  http://<spark-a>:8800/media/x  工具产生的图片 / 视频 / 截图
  http://<spark-a>:8800/health   健康检查

桌面端（Luna）在 tools/call 的 _meta 里带 chat_id / message_id / model_id，
并用 luna_set_context 同步对话里的图片，供 generate_image / submit_video 的"参考图"逻辑使用。

启动：python server.py  （环境变量见 README）
"""
from __future__ import annotations

import os
import re
import sys
import time
from typing import Annotated, Any

# Windows 控制台默认 GBK/cp1252，中文日志会报错；统一按 UTF-8 输出
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8")
    except Exception:
        pass

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(ROOT, "shim"))
sys.path.insert(0, ROOT)

from fastmcp import Context, FastMCP  # noqa: E402
from fastmcp.tools.base import Tool, ToolResult  # noqa: E402
from mcp.types import TextContent  # noqa: E402
from pydantic import BaseModel, Field  # noqa: E402
from starlette.requests import Request  # noqa: E402
from starlette.responses import FileResponse, JSONResponse  # noqa: E402

from luna_tools import accounts, lora_hub, sub_agent, web_search  # noqa: E402
from luna_tools.registry import Registry, build_wrapper, read_meta  # noqa: E402
from open_webui import _store  # noqa: E402

HOST = os.environ.get("LUNA_MCP_HOST", "0.0.0.0")
PORT = int(os.environ.get("LUNA_MCP_PORT", "8800"))

mcp = FastMCP("Luna 工具", instructions="Spark 上的生图、视频、网页浏览、代码沙箱、本地文件、LoRA 管理、子 Agent 工具。")
registry = Registry()
registry.load_all()


class _PublicBaseMiddleware:
    """每个请求按 Host 头确定媒体文件的对外地址（桌面端用它显示图片 / 视频）。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http":
            headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers") or []}
            host = headers.get("x-forwarded-host") or headers.get("host") or f"127.0.0.1:{PORT}"
            scheme = headers.get("x-forwarded-proto") or scope.get("scheme") or "http"
            token = _store.public_base.set(f"{scheme}://{host}")
            try:
                await self.app(scope, receive, send)
            finally:
                _store.public_base.reset(token)
        else:
            await self.app(scope, receive, send)


# ---------- 原 Open WebUI 工具 ----------
for method, spec in registry.specs.items():
    mcp.add_tool(Tool.from_function(build_wrapper(registry, spec), name=method, description=spec.description, output_schema=None))


# ---------- Sub Agent（接口与 Open WebUI 的 sub_agent 工具一致） ----------
class SubAgentTaskItem(BaseModel):
    description: str = Field(description="Brief task summary shown to the user as status text, and it should be written in the user's language.")
    prompt: str = Field(description="Detailed instructions for the sub-agent; this can be written in any language that best suits the task.")


async def _status_fn(ctx: Context | None):
    n = {"i": 0}

    async def status(msg: str):
        n["i"] += 1
        if ctx is not None:
            try:
                await ctx.report_progress(progress=n["i"], total=None, message=msg)
            except Exception:
                pass

    return status


@mcp.tool(name="run_sub_agent", output_schema=None)
async def run_sub_agent(
    description: Annotated[str, Field(description="Brief task summary shown to the user as status text, and it should be written in the user's language.")],
    prompt: Annotated[str, Field(description="Detailed instructions for the sub-agent; this can be written in any language that best suits the task.")],
    ctx: Context = None,
) -> ToolResult:
    """Delegate a task to a sub-agent for autonomous completion. MANDATORY: If a task requires 3+ steps of investigation or complex analysis, you MUST NOT perform it yourself. Delegate to this tool immediately. The sub-agent can use the same web / file / code tools and reports back a complete result."""
    status = await _status_fn(ctx)
    text = await sub_agent.run_one(registry, description, prompt, ctx, read_meta(ctx), status)
    return ToolResult(content=[TextContent(type="text", text=text)], structured_content={"text": text, "tool": "sub_agent", "method": "run_sub_agent"})


@mcp.tool(name="run_parallel_sub_agents", output_schema=None)
async def run_parallel_sub_agents(
    tasks: Annotated[list[SubAgentTaskItem], Field(description="List of task objects using the SubAgentTaskItem schema.")],
    ctx: Context = None,
) -> ToolResult:
    """Run multiple independent sub-agent tasks in parallel (concurrently). Use this instead of calling run_sub_agent multiple times when you have 2 or more tasks that do NOT depend on each other's results."""
    status = await _status_fn(ctx)
    text = await sub_agent.run_parallel(registry, [t.model_dump() for t in tasks], ctx, read_meta(ctx), status)
    return ToolResult(content=[TextContent(type="text", text=text)], structured_content={"text": text, "tool": "sub_agent", "method": "run_parallel_sub_agents"})


# ---------- 联网搜索（SearXNG + 并发抓取网页正文） ----------
async def _with_credit(text: str) -> str:
    """末尾加 Serper 额度行（Venus 的搜索卡片读它）；额度快用完 / 快到期时在开头加一句让模型提醒用户。"""
    st = await web_search.credit_status()
    if not st:
        return text
    if st.get("warn"):
        head, sep, rest = text.partition("\n")
        text = head + f"\n（额度提醒：{st['warn']}。请在回答末尾用一句话提醒用户）" + sep + rest
    return text + "\n\n" + web_search.credit_line(st)


@mcp.tool(name="image_search", output_schema=None)
async def image_search_tool(
    query: Annotated[str, Field(description="图片搜索关键词，中英文都可以")],
    max_results: Annotated[int, Field(description="要几张，默认 12，最多 30")] = 12,
    ctx: Context = None,
) -> ToolResult:
    """搜图片（Google 图片，经 Serper；没有密钥时用免费引擎）。用户要找图、看某样东西长什么样、要参考图 / 配图时调用。返回每张图的原图地址、尺寸和所在网页，Venus 会在对话里显示缩略图；回答时用 Markdown 链接给出原图和来源网页。"""
    status = await _status_fn(ctx)
    await status(f"正在搜图「{query}」…")
    n = max(1, min(int(max_results or 12), 30))
    t0 = time.time()
    used0 = web_search.usage_this_month().get("serper", 0)
    items, used = await web_search.image_search(query.strip(), n)
    web_search.log_search({"tool": "image_search", "queries": [query], "results": len(items), "source": used,
                           "credits": web_search.usage_this_month().get("serper", 0) - used0, "seconds": round(time.time() - t0, 1)})
    if not items:
        text = f"[图片搜索] 「{query}」没有搜到图片。可以换个说法或换成英文关键词。"
    else:
        lines = [f"[图片搜索] 「{query}」共 {len(items)} 张（{used}）："]
        for i, it in enumerate(items, 1):
            size = f"{it['width']}×{it['height']}" if it.get("width") else "尺寸未知"
            lines.append(f"\n【{i}】{it['title']}\n图片：{it['image']}（{size}）\n来源网页：{it['page']}\n缩略图：{it['thumb']}")
        text = "\n".join(lines)
    text = await _with_credit(text)
    await status("搜图完成")
    return ToolResult(content=[TextContent(type="text", text=text)], structured_content={"text": text, "tool": "web_search", "method": "image_search"})
@mcp.tool(name="web_search", output_schema=None)
async def web_search_tool(
    query: Annotated[str, Field(description="搜索关键词，中英文都可以；想精确匹配用引号。可以一次给多组关键词，每行一组（最多 8 组），会并发搜索后合并去重。查一个问题时建议一次给 2～4 组不同说法；查国外资料、技术、产品时要有英文关键词")],
    max_results: Annotated[int, Field(description="每组关键词最多返回几条结果，默认 10，最多 40；多组合并后最多 60 条")] = 10,
    fetch_pages: Annotated[bool, Field(description="是否把结果网页的正文抓回来（一次拿到几十个网页内容）。只要标题摘要时设为 false")] = True,
    max_pages: Annotated[int, Field(description="最多抓取几个网页正文，最多 40。默认：一组关键词时与 max_results 相同，多组时 16")] = 0,
    page_chars: Annotated[int, Field(description="每个网页正文最多保留多少字，默认 2500")] = 2500,
    category: Annotated[str, Field(description="搜什么：general 网页（默认）/ news 新闻 / it 代码和技术文档（GitHub、StackOverflow 等）/ science 论文")] = "general",
    time_range: Annotated[str, Field(description="只要最近的内容时用：day / week / month / year；默认不限时间")] = "",
    ctx: Context = None,
) -> ToolResult:
    """联网搜索（Google 的结果排在前面，再补上 Bing、DuckDuckGo、Yandex、维基等免费引擎的结果；Google 接口不可用时只用免费引擎），一次可以并发搜多组关键词，并把前几十条结果的网页正文抓回来。用户要查资料、找新闻、对比多个来源、"搜一下 / 查一下 / 最新的"时调用；需要读某个已知网址时用 fetch_pages。"""
    status = await _status_fn(ctx)
    queries = web_search.split_queries(query)
    if not queries:
        text = "[联网搜索] 没有给关键词。"
        return ToolResult(content=[TextContent(type="text", text=text)], structured_content={"text": text, "tool": "web_search", "method": "web_search"})
    multi = len(queries) > 1
    n = max(1, min(int(max_results or 10), 40))
    category = category if category in web_search.ENGINES and category != "general_zh" else "general"
    time_range = time_range if time_range in web_search.TIME_RANGES else ""
    await status(f"正在搜索 {len(queries)} 组关键词…" if multi else f"正在搜索「{queries[0]}」…")
    t0 = time.time()
    used0 = web_search.usage_this_month().get("serper", 0)
    groups = await web_search.search_many(queries, n, category, time_range)
    if all(g.get("error") for g in groups):
        text = f"[联网搜索失败] 连不上 SearXNG（{groups[0]['error']}）"
        web_search.log_search({"tool": "web_search", "queries": queries, "results": 0, "error": groups[0]["error"], "seconds": round(time.time() - t0, 1)})
        return ToolResult(content=[TextContent(type="text", text=text)], structured_content={"text": text, "tool": "web_search", "method": "web_search"})
    results = web_search.merge_groups(groups, 60 if multi else n + 3)  # 单组也给免费引擎独有的结果留 3 个位置
    pages = None
    if fetch_pages and results:
        k = max(1, min(int(max_pages) or (16 if multi else n), 40))
        await status(f"搜到 {len(results)} 条，正在抓取 {min(k, len(results))} 个网页正文…")
        pc = max(200, int(page_chars or 2500))
        pages = await web_search.fetch_many([r["url"] for r in results[:k]], page_chars=pc)
        bad = sum(1 for p in pages if p.get("error"))
        if bad and len(results) > k:  # 有几个抓不到（要 JS、403）就往后补几个，补一轮为止
            pages += await web_search.fetch_many([r["url"] for r in results[k:k + bad]], page_chars=pc)
    text = web_search.format_results(groups, results, pages, category, time_range)
    text = await _with_credit(text)
    eng: dict[str, int] = {}
    for r in results:
        e = (web_search.result_engines(r) or ["未知"])[0]
        eng[e] = eng.get(e, 0) + 1
    web_search.log_search({
        "tool": "web_search", "queries": queries, "category": category, "time_range": time_range, "results": len(results),
        "engines": eng, "pages_ok": len([p for p in pages or [] if not p.get("error")]), "pages_fail": len([p for p in pages or [] if p.get("error")]),
        "credits": web_search.usage_this_month().get("serper", 0) - used0, "cached": sum(1 for r in results if r.get("cached")),
        "api_error": "；".join(sorted({g["api_error"] for g in groups if g.get("api_error")})), "seconds": round(time.time() - t0, 1)})
    await status("搜索完成")
    return ToolResult(content=[TextContent(type="text", text=text)], structured_content={"text": text, "tool": "web_search", "method": "web_search", "results": results})


@mcp.tool(name="fetch_pages", output_schema=None)
async def fetch_pages_tool(
    urls: Annotated[list[str], Field(description="要抓取的网址列表（一次最多 40 个）")],
    page_chars: Annotated[int, Field(description="每个网页正文最多保留多少字，默认 4000")] = 4000,
    ctx: Context = None,
) -> ToolResult:
    """并发抓取多个网址的网页正文（纯文本，不截图、不执行 JS）。已经知道网址、只要文字内容时用它，比 browse 快得多；需要看页面长什么样或登录后的页面才用 browse。"""
    status = await _status_fn(ctx)
    urls = [u for u in (urls or []) if isinstance(u, str) and u.strip()][:40]
    await status(f"正在抓取 {len(urls)} 个网页…")
    t0 = time.time()
    pages = await web_search.fetch_many(urls, page_chars=max(200, int(page_chars or 4000)))
    web_search.log_search({"tool": "fetch_pages", "urls": urls[:10], "pages_ok": len([p for p in pages if not p.get("error")]),
                           "pages_fail": len([p for p in pages if p.get("error")]), "seconds": round(time.time() - t0, 1)})
    parts = [f"[抓取 {len(urls)} 个网页]"]
    for i, p in enumerate(pages, 1):
        if p.get("error"):
            parts.append(f"\n【{i}】{p['url']}\n抓取失败：{p['error']}")
        else:
            more = f"…（全文 {p['chars']} 字，已截断）" if p["chars"] > len(p["text"]) else ""
            parts.append(f"\n【{i}】{p.get('title') or ''}\n{p['url']}\n{p['text']}{more}")
    text = "\n".join(parts)
    return ToolResult(content=[TextContent(type="text", text=text)], structured_content={"text": text, "tool": "web_search", "method": "fetch_pages"})


# ---------- 桌面端专用（名字以 luna_ 开头，桌面端不会把它们交给模型） ----------
class ContextImage(BaseModel):
    sha1: str
    content_type: str = "image/png"
    data_b64: str | None = None


class ContextMessage(BaseModel):
    id: str
    role: str = "user"
    timestamp: int = 0
    images: list[ContextImage] = []


@mcp.tool(name="luna_set_context")
async def luna_set_context(chat_id: str, messages: list[ContextMessage]) -> dict[str, Any]:
    """桌面端同步对话里的图片（供参考图逻辑使用）。返回服务端缺少数据的 sha1 列表。"""
    missing = _store.set_context(chat_id, [m.model_dump() for m in messages])
    return {"missing": missing}


@mcp.tool(name="luna_lora_place", output_schema=None)
async def luna_lora_place(file: str, targets: list[str], url: str = "", civitai_version: int = 0, staged: bool = False, ctx: Context = None) -> dict[str, Any]:
    """桌面端「LoRA 一键安装」：把 LoRA 下载进 Spark 上的 ComfyUI（targets: spark-b / spark-a-video）。url = 签名下载地址或 https 直链；没有 url 时用 civitai_version + B 上的 key；staged = 用先前 PUT /lora/upload 传上来的文件。"""
    return await lora_hub.place(file, targets, url, civitai_version, await _status_fn(ctx), staged)


@mcp.tool(name="luna_lora_list", output_schema=None)
async def luna_lora_list() -> dict[str, Any]:
    """列出 Spark B 和 A 视频 ComfyUI 的 loras 目录里的文件。"""
    return await lora_hub.listing()


@mcp.tool(name="luna_tool_list")
async def luna_tool_list() -> dict[str, Any]:
    """列出已加载的 Open WebUI 工具与阀门（调试用）。"""
    return {"tools": {m: {"tool": s.tool_id, "params": [p.name for p in s.params]} for m, s in registry.specs.items()},
            "valves": {tid: inst.valves.model_dump() if hasattr(inst, "valves") else {} for tid, inst in registry.instances.items()}}


# ---------- 账户 / 更新发布 ----------
accounts.register(mcp)
# Venus 手机版：页面在 /m/，接口在 /m/api/（luna_tools/mobile.py）
from luna_tools import mobile  # noqa: E402

mobile.register(mcp)


# ---------- HTTP 路由 ----------
@mcp.custom_route("/media/{name}", methods=["GET"])
async def media(request: Request):
    name = request.path_params["name"]
    if "/" in name or ".." in name:
        return JSONResponse({"error": "bad name"}, status_code=400)
    path = os.path.join(_store.MEDIA_DIR, name)
    if not os.path.isfile(path):
        return JSONResponse({"error": "not found"}, status_code=404)
    return FileResponse(path)


@mcp.custom_route("/lora/upload", methods=["PUT"])
async def lora_upload(request: Request):
    """桌面端上传本机的 LoRA 文件（Civitai 上查不到原版本时），要带 Venus 账户 token。"""
    if not accounts._auth(request):
        return JSONResponse({"ok": False, "error": "要先登录 Venus 账户（设置 → 账户）才能上传文件"}, status_code=401)
    return await lora_hub.receive_upload(request)


@mcp.custom_route("/lora/staging/{token}", methods=["GET"])
async def lora_staging(request: Request):
    """B 的 loractl 经 CX7 来取暂存的上传文件（一次性地址）。"""
    path = lora_hub.staged_path(request.path_params["token"])
    if not path:
        return JSONResponse({"error": "not found"}, status_code=404)
    return FileResponse(path)


@mcp.custom_route("/search/thumb", methods=["GET"])
async def search_thumb(request: Request):
    """图片搜索的缩略图中转：Google 的缩略图（gstatic）在国内直连打不开，Venus 经这里取（走 Spark 的代理）。只转图片，最大 3 MB。"""
    import aiohttp
    from starlette.responses import Response
    u = request.query_params.get("u", "")
    if not re.match(r"^https?://", u):
        return JSONResponse({"error": "bad url"}, status_code=400)
    try:
        async with aiohttp.ClientSession(trust_env=False) as s:
            async with s.get(u, proxy=web_search._use_proxy(u), timeout=aiohttp.ClientTimeout(total=20), headers={"User-Agent": web_search.UA}) as r:
                ct = r.headers.get("Content-Type", "")
                if r.status != 200 or not ct.startswith("image/"):
                    return JSONResponse({"error": f"HTTP {r.status} {ct}"}, status_code=502)
                buf = bytearray()  # content.read(n) 只给已到的第一块，要循环读完
                async for chunk in r.content.iter_chunked(65536):
                    buf += chunk
                    if len(buf) > 3 * 1024 * 1024:
                        break
                data = bytes(buf)
        if len(data) > 3 * 1024 * 1024:
            return JSONResponse({"error": "too large"}, status_code=413)
        return Response(data, media_type=ct.split(";")[0], headers={"Cache-Control": "max-age=86400"})
    except Exception as e:
        return JSONResponse({"error": f"{type(e).__name__}"}, status_code=502)


@mcp.custom_route("/search/status", methods=["GET"])
async def search_status(request: Request):
    """Serper 余额 / 到期 / 本月用量（Venus 设置页用）。"""
    return JSONResponse(await web_search.credit_status() or {"none": True})


@mcp.custom_route("/search/quota", methods=["POST"])
async def search_quota(request: Request):
    """改 Serper 的每天 / 每月上限：{"daily": 1000, "monthly": 10000}（0 = 不限）。Venus 设置页用。"""
    try:
        j = await request.json()
        q = web_search.set_quota(int(j.get("daily", 0)), int(j.get("monthly", 0)))
    except Exception as e:
        return JSONResponse({"error": f"{type(e).__name__}: {e}"}, status_code=400)
    return JSONResponse(q)


# ---------- 给 Open WebUI 用（网页版 / 手机）：它自带的「联网搜索」开关接这两个地址 ----------
# 管理设置 → 网页搜索：引擎 external = /owui/search，网页加载 external = /owui/load。
# 读不到的网页和 YouTube 由 spark-b 的浏览器补读（Venus 自己有浏览器，不走这里）。
_RESCUABLE = re.compile(r"没有可读正文|HTTP (40[13]|419|429|5\d\d)|Timeout|ClientConnector|ServerDisconnected|ClientPayload|ClientOSError|SSL|Connection", re.I)


@mcp.custom_route("/owui/search", methods=["POST"])
async def owui_search(request: Request):
    j = await request.json()
    q = str(j.get("query") or "").strip()
    n = max(1, min(int(j.get("count") or 5), 20))
    if not q:
        return JSONResponse([])
    t0 = time.time()
    used0 = web_search.usage_this_month().get("serper", 0)
    groups = await web_search.search_many([q], max(n, 10))
    results = web_search.merge_groups(groups, n)
    web_search.log_search({"tool": "owui_search", "queries": [q], "results": len(results),
                           "credits": web_search.usage_this_month().get("serper", 0) - used0,
                           "api_error": "；".join(g["api_error"] for g in groups if g.get("api_error")), "seconds": round(time.time() - t0, 1)})
    return JSONResponse([{"link": r["url"], "title": r["title"], "snippet": r["snippet"]} for r in results])


@mcp.custom_route("/owui/images", methods=["POST"])
async def owui_images(request: Request):
    """Open WebUI 的「联网读取」工具搜图用：{query, count} → {source, items:[{title,image,thumb,page,width,height,source}], credit}"""
    j = await request.json()
    q = str(j.get("query") or "").strip()
    n = max(1, min(int(j.get("count") or 10), 30))
    t0 = time.time()
    used0 = web_search.usage_this_month().get("serper", 0)
    items, used = await web_search.image_search(q, n) if q else ([], "")
    web_search.log_search({"tool": "owui_images", "queries": [q], "results": len(items), "source": used,
                           "credits": web_search.usage_this_month().get("serper", 0) - used0, "seconds": round(time.time() - t0, 1)})
    return JSONResponse({"source": used, "items": items, "credit": web_search.credit_line(await web_search.credit_status())})


@mcp.custom_route("/owui/load", methods=["POST"])
async def owui_load(request: Request):
    from luna_tools import browser_read

    j = await request.json()
    urls = [u for u in (j.get("urls") or []) if isinstance(u, str) and re.match(r"^https?://", u)][:20]
    t0 = time.time()
    pages = await web_search.fetch_many(urls, page_chars=12000)
    by = {p["url"]: p for p in pages}
    redo = [u for u in urls if browser_read.YT_RE.match(u) or (by[u].get("error") and _RESCUABLE.search(by[u]["error"]))]
    got = await browser_read.read_with_browser(redo) if redo else {}
    docs = []
    for u in urls:
        p = got.get(u) if u in got and not got[u].get("error") else by[u]
        if p.get("error"):
            why = (got.get(u) or {}).get("error") or ""
            content = f"（这个网页读不到：{p['error']}{'；' + why if why and why != p['error'] else ''}）"
            docs.append({"page_content": content, "metadata": {"source": u, "title": u}})
        else:
            # Open WebUI 跳过检索、把全文直接给模型：每页控制在 5000 字（YouTube 字幕 2 万），一次搜索 5 个网页约 2.5 万字
            limit = 20000 if p.get("youtube") else 5000
            docs.append({"page_content": p["text"][:limit], "metadata": {"source": u, "title": p.get("title") or u}})
    web_search.log_search({"tool": "owui_load", "urls": urls[:10], "pages_ok": sum(1 for d in docs if not d["page_content"].startswith("（这个网页读不到")),
                           "pages_fail": sum(1 for d in docs if d["page_content"].startswith("（这个网页读不到")), "browser": len(redo),
                           "seconds": round(time.time() - t0, 1)})
    return JSONResponse(docs)


@mcp.custom_route("/search/log", methods=["GET"])
async def search_log(request: Request):
    """最近的搜索记录（新的在前），?n=50。"""
    try:
        n = int(request.query_params.get("n", "50"))
    except ValueError:
        n = 50
    return JSONResponse({"items": web_search.recent_searches(n)})


@mcp.custom_route("/search/engines", methods=["GET"])
async def search_engines(request: Request):
    """免费引擎的检测结果；?refresh=1 立刻重新检测（约 20～60 秒）。"""
    if request.query_params.get("refresh") == "1":
        return JSONResponse(await web_search.check_engines())
    h = web_search.engine_health()
    if not h:
        h = await web_search.check_engines()
    return JSONResponse(h)


@mcp.custom_route("/health", methods=["GET"])
async def health(request: Request):
    return JSONResponse({"ok": True, "tools": sorted(registry.specs) + ["run_sub_agent", "run_parallel_sub_agents", "web_search", "fetch_pages", "image_search"],
                         "media_dir": _store.MEDIA_DIR})


def main():
    import uvicorn

    app = mcp.http_app(path="/mcp", stateless_http=False)
    print(f"[luna-mcp] 已加载工具：{', '.join(sorted(registry.specs))} + run_sub_agent, run_parallel_sub_agents", flush=True)
    uvicorn.run(_PublicBaseMiddleware(app), host=HOST, port=PORT, log_level=os.environ.get("LUNA_LOG_LEVEL", "info"))


if __name__ == "__main__":
    main()
