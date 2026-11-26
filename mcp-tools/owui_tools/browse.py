"""
title: 网页浏览 browse
author: spark
version: 0.2.0
description: browse = 打开网址并回答问题；read_current_page = 读取用户在右侧浏览器里正在看的页面（文字、截图，可附 HTML/JS 源码）。browse 一次调用完成整件事：打开网页 → 等 JS 渲染 → 读结构化文本 → 截图 → 旗舰视觉读截图 → 返回文字结论；截图同时显示在对话里。
"""

import asyncio
import base64
import os
import time

import aiohttp
from pydantic import BaseModel, Field

# The container's NO_PROXY uses CIDR (192.168.0.0/16), which urllib/aiohttp/Node ignore; name the CX7 peer explicitly
# so the Playwright driver (inherits os.environ) reaches spark-b's CDP directly instead of via the web proxy.
for _k in ("NO_PROXY", "no_proxy"):
    _v = os.environ.get(_k, "")
    if "192.168.100.2" not in _v:
        os.environ[_k] = (_v + "," if _v else "") + "192.168.100.2"


class Tools:
    class Valves(BaseModel):
        cdp_url: str = Field("http://192.168.100.2:9222", description="spark-b 可见浏览器（noVNC 可看）的 CDP 地址")
        fallback_ws: str = Field("ws://playwright:3000/", description="B 不可用时的备用无头浏览器（A 上 playwright 容器）")
        page_proxy: str = Field("http://192.168.100.1:7890", description="网页流量代理（按浏览上下文设置；留空=直连）。2026-11-20 起用 A 的代理（B 经 CX7 可达），不再依赖电脑开着")
        login_state_url: str = Field("http://192.168.100.2:6081/session/state", description="用户手动登录后保存的 cookie（spark-b 登录会话）")
        proxy_bypass: str = Field("localhost,127.0.0.1,192.168.*,10.*,*.local")
        llm_url: str = Field("http://host.docker.internal:8001/v1/chat/completions")
        llm_key: str = Field("local-vllm")
        health_url: str = Field("http://host.docker.internal:8001/health")
        vision_model: str = Field("General-Flagship-Qwen3.8-Flash-Next", description="看截图用的模型（只在旗舰已加载时调用，避免触发换模型）")
        text_chars: int = Field(6000, description="交给视觉模型的页面文字上限")
        return_chars: int = Field(2500, description="返回给对话模型的页面文字节选上限")
        settle_ms: int = Field(6000, description="打开后等待网络空闲（JS 渲染）的上限")
        nav_timeout_ms: int = Field(30000)
        viewport_w: int = Field(1280)
        viewport_h: int = Field(800)
        tabs_url: str = Field("http://192.168.100.2:6081/tabs", description="浏览器网关的标签页列表（用来找用户当前在看的标签页）")
        source_chars: int = Field(16000, description="read_current_page 附带 HTML/脚本源码的总字符上限")
        fetch_scripts: int = Field(5, description="read_current_page 读取外链脚本内容的个数上限")

    def __init__(self):
        self.valves = self.Valves()

    async def browse(
        self,
        url: str,
        question: str = "概括这个网页的主要内容",
        __user__: dict = None,
        __event_emitter__=None,
        __request__=None,
        __metadata__: dict = None,
    ) -> str:
        """
        打开一个网页并回答关于它的问题。一次调用就完成全部动作：打开网址、等待 JavaScript 渲染、读取页面文字、截图、用视觉模型看截图、返回文字结论，截图会显示给用户。凡是用户要求打开/查看/读取/总结某个网址，或问“某网页上有什么、长什么样、是什么颜色”，都直接调用本工具，不需要先调用其它浏览器工具。
        :param url: 要打开的完整网址，例如 https://www.bbc.com/news
        :param question: 关于这个页面要回答的问题，尽量用用户的原话
        """
        t0 = time.time()
        v = self.valves

        async def status(msg, done=False):
            if __event_emitter__:
                await __event_emitter__({"type": "status", "data": {"description": msg, "done": done}})

        if not url.startswith(("http://", "https://")):
            url = "https://" + url.strip()
        await status(f"正在打开 {url}")

        from playwright.async_api import async_playwright

        pw = await async_playwright().start()
        browser = context = None
        backend = ""
        title = final_url = snap = ""
        shot = None
        nav_error = ""
        try:
            try:
                browser = await pw.chromium.connect_over_cdp(v.cdp_url, timeout=8000)
                backend = "spark-b 可见浏览器"
            except Exception:
                browser = await pw.chromium.connect(v.fallback_ws, timeout=15000)
                backend = "A 备用无头浏览器"
            major = (browser.version or "148").split(".")[0]
            ctx_opts = dict(
                viewport={"width": v.viewport_w, "height": v.viewport_h},
                locale="zh-CN",
                user_agent=f"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
            )
            if v.page_proxy:
                ctx_opts["proxy"] = {"server": v.page_proxy, "bypass": v.proxy_bypass}
            # reuse what the user logged into by hand (spark-b login session, auto-saved cookies)
            try:
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5), trust_env=False) as s:
                    async with s.get(v.login_state_url) as r:
                        login_state = await r.json(content_type=None)
                if login_state.get("cookies") or login_state.get("origins"):
                    ctx_opts["storage_state"] = login_state
            except Exception:
                pass
            context = await browser.new_context(**ctx_opts)
            page = await context.new_page()
            try:
                await page.bring_to_front()
            except Exception:
                pass
            try:
                await page.goto(url, wait_until="domcontentloaded", timeout=v.nav_timeout_ms)
                await status("等待页面渲染…")
                try:
                    await page.wait_for_load_state("networkidle", timeout=v.settle_ms)
                except Exception:
                    pass
                await page.wait_for_timeout(500)
            except Exception as e:
                nav_error = f"{type(e).__name__}: {str(e).splitlines()[0][:200]}"
            await status("读取页面文字并截图…")
            final_url = page.url
            try:
                title = await page.title()
            except Exception:
                pass
            try:
                snap = await page.locator("body").aria_snapshot(timeout=8000)
            except Exception:
                try:
                    snap = await page.inner_text("body", timeout=5000)
                except Exception:
                    snap = ""
            try:
                shot = await page.screenshot(type="jpeg", quality=75, timeout=15000)
            except Exception:
                shot = None
        except Exception as e:
            await status("浏览器不可用", done=True)
            return f"[browse 失败] 浏览器连接失败：{type(e).__name__}: {str(e)[:200]}"
        finally:
            for obj in (context, browser):
                try:
                    if obj:
                        await obj.close()
                except Exception:
                    pass
            try:
                await pw.stop()
            except Exception:
                pass

        # show the screenshot in the chat (stored as an Open WebUI file, like generated images)
        if shot and __event_emitter__ and __request__ is not None and __metadata__ and __metadata__.get("chat_id"):
            try:
                from open_webui.models.users import Users
                from open_webui.routers.images import upload_image

                user = await Users.get_user_by_id(__user__["id"])
                _, info = await upload_image(
                    __request__,
                    shot,
                    "image/jpeg",
                    {"chat_id": __metadata__.get("chat_id"), "message_id": __metadata__.get("message_id")},
                    user,
                )
                await __event_emitter__({"type": "files", "data": {"files": [{"type": "image", "url": info["url"]}]}})
            except Exception as e:
                await status(f"截图显示失败：{type(e).__name__}")

        answer = ""
        if shot:
            await status("视觉模型正在看截图…")
            answer = await self._vision(question, final_url, title, snap, shot, nav_error)

        dt = time.time() - t0
        await status(f"已浏览 {title or final_url}（{dt:.0f} 秒）", done=True)
        parts = [f"[browse 结果] {backend}打开了 {final_url or url}（标题：{title or '无'}；用时 {dt:.1f} 秒）。截图已显示给用户。"]
        if nav_error:
            parts.append(f"注意：页面加载出错 {nav_error}")
        if answer:
            parts.append("视觉模型看截图后的结论：\n" + answer)
        if snap:
            parts.append("页面文字节选（结构化）：\n" + snap[: v.return_chars])
        if not answer and not snap:
            parts.append("没有读到任何页面内容。")
        return "\n\n".join(parts)

    async def read_current_page(
        self,
        question: str = "概括这个网页的主要内容",
        include_source: bool = False,
        __user__: dict = None,
        __event_emitter__=None,
        __request__=None,
        __metadata__: dict = None,
    ) -> str:
        """
        读取用户在右侧浏览器抽屉（spark-b 浏览器）里当前正在看的那个标签页：网址、标题、页面文字、截图（视觉模型看截图），需要时附上页面 HTML 和 JavaScript 代码。用户说“我打开的这个页面／浏览器里这个网页／右边浏览器里／当前页面”上有什么、帮我看看、总结一下、这里的代码是什么时调用；不需要网址，也不要让用户把链接发过来。只读取，不会刷新、跳转或改动用户的页面，登录状态也保持不变。
        :param question: 关于这个页面要回答的问题，尽量用用户的原话
        :param include_source: 用户要看网页源码、HTML、JavaScript／JS 代码、脚本时设为 true：附上页面 HTML 和脚本（外链脚本给出地址并读取前几个的内容，内联脚本给出代码，过长会截断）
        """
        t0 = time.time()
        v = self.valves
        if isinstance(include_source, str):
            include_source = include_source.strip().lower() in ("true", "1", "yes", "是")

        async def status(msg, done=False):
            if __event_emitter__:
                await __event_emitter__({"type": "status", "data": {"description": msg, "done": done}})

        await status("正在读取浏览器里当前的页面…")
        active = None
        try:  # which tab the drawer shows in front (the gateway tracks it)
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8), trust_env=False) as s:
                async with s.get(v.tabs_url) as r:
                    active = (await r.json(content_type=None)).get("active")
        except Exception:
            active = None

        from playwright.async_api import async_playwright

        pw = await async_playwright().start()
        browser = None
        title = final_url = snap = html = ""
        shot, scripts, script_err = None, [], ""
        try:
            try:
                browser = await pw.chromium.connect_over_cdp(v.cdp_url, timeout=8000)
            except Exception as e:
                await status("浏览器不可用", done=True)
                return f"[读取当前页面失败] 连不上 spark-b 浏览器：{type(e).__name__}: {str(e)[:150]}。请如实告诉用户。"
            pages = [pg for c in browser.contexts for pg in c.pages]
            page = None
            for pg in pages:
                try:
                    cs = await pg.context.new_cdp_session(pg)
                    try:
                        tid = (await cs.send("Target.getTargetInfo"))["targetInfo"]["targetId"]
                    finally:
                        await cs.detach()
                except Exception:
                    tid = None
                if active and tid == active:
                    page = pg
                    break
            if page is None:  # fall back to the visible, non-blank page
                for pg in reversed(pages):
                    try:
                        if pg.url not in ("about:blank", "") and await pg.evaluate("document.visibilityState") == "visible":
                            page = pg
                            break
                    except Exception:
                        pass
            if page is None:
                real = [pg for pg in pages if pg.url not in ("about:blank", "")]
                page = real[-1] if real else None
            if page is None:
                await status("浏览器里没有打开的网页", done=True)
                return "[读取当前页面] 浏览器里现在没有打开任何网页（只有空白页）。请告诉用户先在右侧浏览器里打开要看的网页。"
            final_url = page.url
            try:
                title = await page.title()
            except Exception:
                pass
            try:
                snap = await page.locator("body").aria_snapshot(timeout=8000)
            except Exception:
                try:
                    snap = await page.inner_text("body", timeout=5000)
                except Exception:
                    snap = ""
            try:
                shot = await page.screenshot(type="jpeg", quality=75, timeout=15000)
            except Exception:
                shot = None
            if include_source:
                await status("读取页面 HTML 和脚本…")
                try:
                    html = await page.content()
                except Exception:
                    html = ""
                try:
                    scripts = await page.evaluate(
                        """async (n) => {
                          const out = [];
                          for (const s of Array.from(document.scripts)) {
                            const it = {src: s.src || "", type: s.type || "", code: ""};
                            if (!s.src) it.code = s.text;
                            else if (out.filter(x => x.src && x.code).length < n) {
                              try { const r = await fetch(s.src); it.code = (await r.text()); } catch (e) { it.code = ""; it.error = String(e); }
                            }
                            out.push(it);
                          }
                          return out;
                        }""",
                        v.fetch_scripts,
                    )
                except Exception as e:
                    scripts, script_err = [], f"{type(e).__name__}: {str(e).splitlines()[0][:160]}"
        except Exception as e:
            await status("读取失败", done=True)
            return f"[读取当前页面失败] {type(e).__name__}: {str(e)[:200]}。请如实告诉用户。"
        finally:
            try:  # only disconnects: the user's tabs, contexts and logins stay as they are
                if browser:
                    await browser.close()
            except Exception:
                pass
            try:
                await pw.stop()
            except Exception:
                pass

        if shot and __event_emitter__ and __request__ is not None and __metadata__ and __metadata__.get("chat_id"):
            try:
                from open_webui.models.users import Users
                from open_webui.routers.images import upload_image

                user = await Users.get_user_by_id(__user__["id"])
                _, info = await upload_image(__request__, shot, "image/jpeg",
                                             {"chat_id": __metadata__.get("chat_id"), "message_id": __metadata__.get("message_id")}, user)
                await __event_emitter__({"type": "files", "data": {"files": [{"type": "image", "url": info["url"]}]}})
            except Exception as e:
                await status(f"截图显示失败：{type(e).__name__}")

        answer = ""
        if shot:
            await status("视觉模型正在看截图…")
            answer = await self._vision(question, final_url, title, snap, shot, "")
        dt = time.time() - t0
        await status(f"已读取 {title or final_url}（{dt:.0f} 秒）", done=True)
        parts = [f"[当前页面] 用户在右侧浏览器里正在看：{final_url}（标题：{title or '无'}；用时 {dt:.1f} 秒）。截图已显示给用户。"]
        if answer:
            parts.append("视觉模型看截图后的结论：\n" + answer)
        if snap:
            parts.append("页面文字节选（结构化）：\n" + snap[: v.return_chars])
        if include_source:
            budget = v.source_chars
            src = []
            if html:
                h = html[: budget // 2]
                src.append(f"页面 HTML（共 {len(html)} 字符，节选前 {len(h)} 字符）：\n{h}")
                budget -= len(h)
            if scripts:
                ext = [x for x in scripts if x.get("src")]
                inl = [x for x in scripts if not x.get("src") and (x.get("code") or "").strip()]
                src.append(f"脚本：共 {len(scripts)} 个（外链 {len(ext)} 个，内联 {len(inl)} 个）。外链地址：\n" + "\n".join(x["src"] for x in ext[:40]))
                for x in scripts:
                    code = (x.get("code") or "").strip()
                    if not code or budget <= 0:
                        continue
                    piece = code[: min(len(code), max(0, budget), 6000)]
                    budget -= len(piece)
                    src.append(f"--- 脚本 {x.get('src') or '（内联）'}（共 {len(code)} 字符{'，已截断' if len(piece) < len(code) else ''}）---\n{piece}")
            if not scripts:
                src.append("脚本：没有读到 <script>（纯静态页面，或脚本读取失败" + (f"：{script_err}" if script_err else "") + "）。")
            parts.append("\n\n".join(src))
        if not answer and not snap and not include_source:
            parts.append("没有读到任何页面内容。")
        return "\n\n".join(parts)

    async def _vision(self, question, final_url, title, snap, shot, nav_error):
        v = self.valves
        timeout = aiohttp.ClientTimeout(total=150)
        hdr = {"Authorization": f"Bearer {v.llm_key}"}
        try:
            async with aiohttp.ClientSession(timeout=timeout, trust_env=False) as s:
                async with s.get(v.health_url, headers=hdr) as r:
                    h = await r.json(content_type=None)
                if "Flagship" not in str(h.get("active_model", "")) or h.get("switching"):
                    return "（当前加载的不是旗舰模型，未做截图视觉分析，以下仅有页面文字。）"
                body = {
                    "model": v.vision_model,
                    "messages": [
                        {
                            "role": "system",
                            "content": "你是网页截图阅读助手。根据网页截图（为主）和页面结构化文本（为辅）用中文简洁回答问题。"
                            "只陈述截图或文本里确实能看到的内容；看不清或页面里没有的就直说。颜色、布局、图片内容等视觉问题以截图为准。不要编造。",
                        },
                        {
                            "role": "user",
                            "content": [
                                {
                                    "type": "text",
                                    "text": f"问题：{question}\n网址：{final_url}\n标题：{title}\n"
                                    + (f"加载错误：{nav_error}\n" if nav_error else "")
                                    + f"\n页面结构化文本（节选）：\n{snap[: v.text_chars]}",
                                },
                                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(shot).decode()}},
                            ],
                        },
                    ],
                    "max_tokens": 700,
                    "temperature": 0.2,
                    "stream": False,
                    "chat_template_kwargs": {"enable_thinking": False},
                }
                async with s.post(v.llm_url, json=body, headers=hdr) as r:
                    j = await r.json(content_type=None)
                return (j["choices"][0]["message"].get("content") or "").strip()
        except Exception as e:
            return f"（视觉分析失败：{type(e).__name__}: {str(e)[:150]}）"
