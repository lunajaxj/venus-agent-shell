"""
一次工具调用的运行上下文：

- EventCollector：代替 Open WebUI 的 __event_emitter__ / __event_call__。
  status 事件 → 实时转成 MCP 进度通知（桌面端工具卡片上显示），同时记录下来；
  files / chat:message:files 事件 → 记录产生的文件（图片随结果一起返回）；
  embeds 事件 → 记录 HTML 片段（桌面端在右侧 artifact 面板里渲染）；
  confirmation 事件 → 通过 MCP elicitation 让桌面端弹确认框。
- FakeRequest：代替 FastAPI 的 __request__，只提供工具会用到的 headers / app.url_path_for。
"""
from __future__ import annotations

import asyncio
from contextvars import ContextVar
from typing import Any

# 当前调用的收集器（替身模块 upload_image 等通过它上报新文件）
current_collector: ContextVar["EventCollector | None"] = ContextVar("luna_collector", default=None)


class EventCollector:
    def __init__(self, ctx=None):
        self.ctx = ctx
        self.status: list[str] = []
        self.files: list[dict[str, Any]] = []
        self.embeds: list[str] = []
        self.produced_files: list[dict[str, Any]] = []
        self._n = 0

    def produced(self, rec: dict[str, Any]) -> None:
        """替身存储层每保存一个文件就调一次。"""
        if not any(f["id"] == rec["id"] for f in self.produced_files):
            self.produced_files.append(dict(rec))

    async def emit(self, event: dict[str, Any]) -> None:
        t = (event or {}).get("type")
        data = (event or {}).get("data") or {}
        if t == "status":
            desc = str(data.get("description") or "")
            if desc:
                self.status.append(desc)
                self._n += 1
                if self.ctx is not None:
                    try:
                        await self.ctx.report_progress(progress=self._n, total=None, message=desc)
                    except Exception:
                        pass
                    try:
                        await self.ctx.info(desc)
                    except Exception:
                        pass
        elif t in ("files", "chat:message:files"):
            for f in data.get("files") or []:
                if isinstance(f, dict) and f not in self.files:
                    self.files.append(f)
        elif t == "embeds":
            for e in data.get("embeds") or []:
                if isinstance(e, str):
                    self.embeds.append(e)
        # 其它事件类型（message、replace 等）这些工具用不到，忽略

    async def call(self, event: dict[str, Any]) -> Any:
        """__event_call__：需要客户端回应的事件。"""
        t = (event or {}).get("type")
        data = (event or {}).get("data") or {}
        if t == "confirmation":
            if self.ctx is None:
                return {"error": "没有可弹窗的客户端"}
            msg = f"{data.get('title') or '需要确认'}\n\n{data.get('message') or ''}"
            try:
                res = await self.ctx.elicit(msg, bool, response_title="允许运行", response_description="选择 true 允许，false 拒绝")
            except Exception as e:
                return {"error": f"客户端不支持确认弹窗：{type(e).__name__}: {str(e)[:120]}"}
            action = getattr(res, "action", "")
            if action == "accept":
                val = getattr(res, "data", None)
                return bool(val) if val is not None else True
            if action == "decline":
                return False
            return {"error": "用户取消了确认"}
        if t == "execute":
            # 在 Open WebUI 页面里执行 JS（浏览器抽屉）——桌面壳没有这个机制，让工具退回 embeds 方式
            return {"error": "桌面壳不支持页面脚本"}
        return None


class FakeRequest:
    """工具用到的 __request__ 子集。"""

    class _App:
        @staticmethod
        def url_path_for(name, **kw):
            fid = kw.get("id", "")
            return f"/media/{fid}"

    def __init__(self, headers: dict[str, str] | None = None):
        self.headers = {k.lower(): v for k, v in (headers or {}).items()}
        self.app = self._App()


def run_sync(coro):
    """在没有事件循环的地方同步执行协程（仅调试用）。"""
    return asyncio.get_event_loop().run_until_complete(coro)
