"""
把 owui_tools/ 下原样保留的 Open WebUI 工具类包装成 MCP 工具。

做法：
1. 按文件加载模块，实例化其中的 `Tools` 类；按 valves.json / valves.local.json 覆盖阀门默认值。
2. 遍历 `Tools` 的公开 async 方法，读取签名与 docstring（Open WebUI 同样的 `:param x:` 约定），
   生成一个参数完全相同（去掉 __dunder__ 注入参数）的包装函数注册到 FastMCP。
3. 调用时注入 __event_emitter__ / __event_call__ / __user__ / __request__ / __metadata__ / __model__，
   把工具返回的字符串、过程中产生的图片 / 视频 / 内嵌页面一起打包成 MCP 结果。
"""
from __future__ import annotations

import base64
import importlib.util
import inspect
import json
import os
import re
import sys
import time
from typing import Annotated, Any, Callable

from fastmcp import Context
from fastmcp.tools.base import ToolResult
from mcp.types import ImageContent, TextContent
from pydantic import Field

from luna_tools.context import EventCollector, FakeRequest, current_collector

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS_DIR = os.path.join(ROOT, "owui_tools")
SHIM_DIR = os.path.join(ROOT, "shim")
if SHIM_DIR not in sys.path:
    sys.path.insert(0, SHIM_DIR)

# 原样加载的工具文件（sub_agent 与 Open WebUI 内核深度耦合，由 luna_tools/sub_agent.py 以同样接口重写；生图工具不在公开版里）
TOOL_FILES = ["browse", "browser_window", "local_files", "lora_manager", "run_code", "video_gen"]

USER = {"id": "luna", "name": "Luna 用户", "role": "admin", "email": "luna@local"}

_PARAM_RE = re.compile(r"^\s*:param\s+(\w+)\s*:\s*(.*)$")


def load_valves_overrides() -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for fn in ("valves.json", "valves.local.json"):
        p = os.path.join(ROOT, fn)
        if os.path.exists(p):
            with open(p, encoding="utf-8") as fh:
                for k, v in (json.load(fh) or {}).items():
                    if isinstance(v, dict):  # 跳过 "_说明" 这类注释项
                        out.setdefault(k, {}).update(v)
    return out


def load_tool_module(tool_id: str):
    path = os.path.join(TOOLS_DIR, tool_id + ".py")
    spec = importlib.util.spec_from_file_location(f"owui_tools.{tool_id}", path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def parse_doc(doc: str | None) -> tuple[str, dict[str, str]]:
    """docstring → (描述, {参数名: 说明})，与 Open WebUI 的解析方式一致。"""
    desc_lines: list[str] = []
    params: dict[str, str] = {}
    last = None
    for line in (doc or "").strip().splitlines():
        m = _PARAM_RE.match(line)
        if m:
            last = m.group(1)
            params[last] = m.group(2).strip()
        elif last and line.startswith((" ", "\t")) and line.strip():
            params[last] += " " + line.strip()
        elif not last:
            desc_lines.append(line.strip())
    return " ".join(x for x in desc_lines if x).strip(), params


class ToolSpec:
    def __init__(self, tool_id: str, instance: Any, method: str, fn: Callable, description: str, params: list[inspect.Parameter], pdesc: dict[str, str]):
        self.tool_id, self.instance, self.method, self.fn = tool_id, instance, method, fn
        self.description, self.params, self.pdesc = description, params, pdesc
        self.injected = [p for p in inspect.signature(fn).parameters if p.startswith("__")]

    def openai_schema(self) -> dict[str, Any]:
        props, req = {}, []
        for p in self.params:
            t = _json_type(p.annotation)
            props[p.name] = {"type": t, "description": self.pdesc.get(p.name, "")}
            if p.default is inspect.Parameter.empty:
                req.append(p.name)
        return {"type": "function", "function": {"name": self.method, "description": self.description,
                                                 "parameters": {"type": "object", "properties": props, "required": req}}}


def _json_type(ann) -> str:
    return {str: "string", int: "integer", float: "number", bool: "boolean", list: "array", dict: "object"}.get(ann, "string")


class Registry:
    def __init__(self):
        self.specs: dict[str, ToolSpec] = {}   # method 名 → spec（Open WebUI 里函数名全局唯一）
        self.instances: dict[str, Any] = {}

    def load_all(self) -> None:
        overrides = load_valves_overrides()
        for tid in TOOL_FILES:
            try:
                mod = load_tool_module(tid)
            except Exception as e:  # 缺依赖等情况：跳过但不影响其它工具
                print(f"[registry] 加载 {tid} 失败：{type(e).__name__}: {e}", file=sys.stderr)
                continue
            inst = mod.Tools()
            ov = overrides.get(tid) or {}
            if ov and hasattr(inst, "valves"):
                try:
                    inst.valves = inst.Valves(**{**inst.valves.model_dump(), **ov})
                except Exception as e:
                    print(f"[registry] {tid} 阀门覆盖失败：{e}", file=sys.stderr)
            self.instances[tid] = inst
            for name, fn in inspect.getmembers(inst, predicate=inspect.ismethod):
                if name.startswith("_") or not inspect.iscoroutinefunction(fn):
                    continue
                sig = inspect.signature(fn)
                params = [p for p in sig.parameters.values() if not p.name.startswith("__")]
                desc, pdesc = parse_doc(fn.__doc__)
                self.specs[name] = ToolSpec(tid, inst, name, fn, desc, params, pdesc)

    # ---------- 执行 ----------
    async def dispatch(self, method: str, args: dict[str, Any], ctx: Context | None, meta: dict[str, Any] | None = None) -> ToolResult:
        spec = self.specs[method]
        meta = meta or {}
        collector = EventCollector(ctx)
        token = current_collector.set(collector)
        t0 = time.time()
        headers = {}
        try:
            from fastmcp.server.dependencies import get_http_request

            req = get_http_request()
            headers = dict(req.headers)
        except Exception:
            pass
        metadata = {"chat_id": meta.get("chat_id") or "default", "message_id": meta.get("message_id") or f"m{int(t0)}"}
        inject = {
            "__event_emitter__": collector.emit,
            "__event_call__": collector.call,
            "__user__": dict(USER),
            "__request__": FakeRequest(headers),
            "__metadata__": metadata,
            "__model__": {"id": meta.get("model_id") or ""},
        }
        kwargs = {k: v for k, v in args.items() if k in {p.name for p in spec.params}}
        for k in spec.injected:
            if k in inject:
                kwargs[k] = inject[k]
        try:
            result = await spec.fn(**kwargs)
            is_error = False
        except Exception as e:
            result = f"[{method} 执行出错] {type(e).__name__}: {str(e)[:400]}"
            is_error = True
        finally:
            current_collector.reset(token)
        return self.pack(spec, result, collector, time.time() - t0, is_error)

    def pack(self, spec: ToolSpec, result: Any, collector: EventCollector, dt: float, is_error: bool = False) -> ToolResult:
        text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
        content: list[Any] = [TextContent(type="text", text=text)]
        files = []
        for rec in collector.produced_files:
            info = {"id": rec["id"], "name": rec["name"], "content_type": rec["content_type"], "size": rec["size"]}
            from open_webui import _store

            info["url"] = _store.media_url(rec["name"])
            files.append(info)
            # 图片随结果内联一张缩略图（给模型看、桌面端兜底显示）；完整图由桌面端按 url 下载。
            # 单条 SSE 事件有 1 MB 左右的上限，1024×1024 的 PNG 直接内联会超限。
            if rec["content_type"].startswith("image/"):
                thumb = _thumbnail(rec["path"], rec["content_type"], rec["size"])
                if thumb:
                    content.append(ImageContent(type="image", data=base64.b64encode(thumb[0]).decode(), mimeType=thumb[1]))
        structured = {"text": text, "tool": spec.tool_id, "method": spec.method, "status": collector.status,
                      "files": files, "embeds": collector.embeds, "seconds": round(dt, 1)}
        return ToolResult(content=content, structured_content=structured, meta={"luna": {k: v for k, v in structured.items() if k != "text"}}, is_error=is_error)


def _thumbnail(path: str, content_type: str, size: int, limit: int = 450 * 1024, max_side: int = 1024) -> tuple[bytes, str] | None:
    """小于 limit 的图原样返回；否则缩到 max_side 并转 JPEG（质量逐级下调直到小于 limit）。"""
    try:
        with open(path, "rb") as fh:
            raw = fh.read()
        if size <= limit:
            return raw, content_type
        import io

        from PIL import Image

        im = Image.open(io.BytesIO(raw))
        im = im.convert("RGB")
        im.thumbnail((max_side, max_side))
        for q in (85, 75, 65, 50):
            buf = io.BytesIO()
            im.save(buf, "JPEG", quality=q)
            if buf.tell() <= limit:
                return buf.getvalue(), "image/jpeg"
        im.thumbnail((640, 640))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=60)
        return buf.getvalue(), "image/jpeg"
    except Exception:
        return None


def build_wrapper(registry: Registry, spec: ToolSpec) -> Callable:
    """
    用生成源码的方式造一个签名与原方法一致的 async 函数（含 Annotated 参数说明），
    这样 FastMCP 的参数 schema 与 Open WebUI 里看到的完全一致。
    """
    parts, call_parts = [], []
    for p in spec.params:
        ann = p.annotation if p.annotation is not inspect.Parameter.empty else str
        tname = {str: "str", int: "int", float: "float", bool: "bool", list: "list", dict: "dict"}.get(ann, "str")
        d = spec.pdesc.get(p.name, "")
        a = f"Annotated[{tname}, Field(description={d!r})]"
        if p.default is inspect.Parameter.empty:
            parts.append(f"{p.name}: {a}")
        else:
            parts.append(f"{p.name}: {a} = {p.default!r}")
        call_parts.append(f"{p.name!r}: {p.name}")
    parts.append("ctx: Context = None")
    src = (f"async def {spec.method}({', '.join(parts)}) -> ToolResult:\n"
           f"    return await _dispatch({spec.method!r}, {{{', '.join(call_parts)}}}, ctx)\n")
    ns: dict[str, Any] = {"Annotated": Annotated, "Field": Field, "Context": Context, "ToolResult": ToolResult}

    async def _dispatch(method, args, ctx):
        return await registry.dispatch(method, args, ctx, read_meta(ctx))

    ns["_dispatch"] = _dispatch
    exec(src, ns)
    fn = ns[spec.method]
    fn.__doc__ = spec.description
    return fn


def read_meta(ctx: Context | None) -> dict[str, Any]:
    """桌面端通过 tools/call 的 _meta 传来 chat_id / message_id / model_id。"""
    if ctx is None:
        return {}
    try:
        rc = ctx.request_context
        m = getattr(rc, "meta", None)
        if m is None:
            return {}
        if hasattr(m, "model_dump"):
            d = m.model_dump(exclude_none=True)
            extra = getattr(m, "model_extra", None) or {}
            d.update(extra)
            return d
        return dict(m)
    except Exception:
        return {}
