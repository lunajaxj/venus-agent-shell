"""
Venus「LoRA 一键安装」的 Spark 端：把 LoRA 文件放进 Spark 上的 ComfyUI（桌面端用隐藏工具 luna_lora_place / luna_lora_list 调用）。

目标：
  spark-b        B 的 ComfyUI：生图 :8188 和视频 :8189 是同一份 ~/ai/apps/comfyui/ComfyUI/models/loras，经 B 的 loractl-api
                 （192.168.100.2:6083，只在 CX7 直连网线上监听）下载 / 读元数据；
  spark-a-video  A 的视频 ComfyUI（~/ai/apps/comfyui-video/models/loras，只在 video 模式运行），容器里挂在 /spark/a-video-loras。
来源：
  url              桌面端用用户的 Civitai 登录态 / API token 换来的签名下载地址，或任意 https 直链；
  civitai_version  没有 url 时，用 B 上存的 Civitai key（~/.civitai_header）换签名地址。
签名地址本身不含 key，但仍然只记主机名、不写进日志。
"""
from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import struct
import time
from typing import Any, Awaitable, Callable
from urllib.parse import urlparse

import aiohttp
from starlette.requests import Request
from starlette.responses import JSONResponse

LORACTL = os.environ.get("LUNA_LORACTL_URL", "http://192.168.100.2:6083")
B_COMFY = os.environ.get("LUNA_B_COMFY_URL", "http://192.168.100.2:8188")
A_VIDEO_DIR = os.environ.get("LUNA_A_VIDEO_LORAS", "/spark/a-video-loras")
# B 自己没有常驻代理：下载时经 CX7 用 A 上的代理（与 civitai-dl.sh 一致）
B_PROXY = os.environ.get("LUNA_B_PROXY", "http://192.168.100.1:7890")
NAME_OK = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-]{0,120}\.safetensors$")
TARGETS = ("spark-b", "spark-a-video")
# A 上的 luna 用户（ComfyUI 以它运行），容器里是 root 写的文件
A_UID = int(os.environ.get("LUNA_A_UID", "1000"))
# 用户本机的文件（Civitai 上查不到原版本时）先 PUT /lora/upload 传到这里，再分发；B 经 CX7 用一次性地址来取
STAGE_DIR = os.path.join(os.environ.get("LUNA_DATA_DIR", "/app/backend/data/luna"), "lora-staging")
SELF_CX7 = os.environ.get("LUNA_SELF_CX7_URL", "http://192.168.100.1:8800")
_stage_tokens: dict[str, tuple[str, float]] = {}

Status = Callable[[str], Awaitable[None]]


def _header(path: str) -> dict[str, Any]:
    """safetensors 头：元数据 + 键名（判断底模用）。"""
    with open(path, "rb") as f:
        n = struct.unpack("<Q", f.read(8))[0]
        if n > 50 * 1024 * 1024:
            raise ValueError("不是 safetensors 文件（头部长度异常）")
        h = json.loads(f.read(n))
    md = h.pop("__metadata__", None) or {}
    return {"metadata": {k: str(v)[:300] for k, v in md.items() if k.startswith(("ss_base", "ss_sd_model", "modelspec.", "ss_network_dim", "ss_network_alpha", "ss_output_name"))},
            "keys": len(h), "sample_keys": list(h)[:6]}


async def _download(s: aiohttp.ClientSession, url: str, out: str, status: Status) -> int:
    """断点续传下载到 out（先写 .part），返回字节数。"""
    part = out + ".part"
    have = os.path.getsize(part) if os.path.exists(part) else 0
    headers = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36"}
    if have:
        headers["Range"] = f"bytes={have}-"
    async with s.get(url, headers=headers, timeout=aiohttp.ClientTimeout(total=3600, sock_read=120)) as r:
        if r.status not in (200, 206):
            raise RuntimeError(f"下载失败 HTTP {r.status}")
        if r.status == 200:
            have = 0
        total = have + int(r.headers.get("Content-Length") or 0)
        last = 0
        with open(part, "ab" if have else "wb") as f:
            async for chunk in r.content.iter_chunked(1 << 20):
                f.write(chunk)
                have += len(chunk)
                if total and have - last > total / 10:
                    last = have
                    await status(f"A 视频目录下载中 {have * 100 // total}%（{have >> 20} / {total >> 20} MB）")
    os.replace(part, out)
    try:
        os.chown(out, A_UID, A_UID)
    except Exception:
        pass
    return have


async def receive_upload(request: Request) -> JSONResponse:
    """PUT /lora/upload?file=<name>：请求体是 .safetensors 文件，存进暂存目录（调用方已校验账户 token）。"""
    name = request.query_params.get("file", "")
    if not NAME_OK.match(name):
        return JSONResponse({"ok": False, "error": "文件名不合法"}, status_code=400)
    os.makedirs(STAGE_DIR, exist_ok=True)
    for f in os.listdir(STAGE_DIR):  # 失败后留下的暂存文件，一天后清掉
        p = os.path.join(STAGE_DIR, f)
        if time.time() - os.path.getmtime(p) > 86400:
            try:
                os.remove(p)
            except Exception:
                pass
    dest = os.path.join(STAGE_DIR, name)
    size = 0
    with open(dest + ".part", "wb") as f:
        async for chunk in request.stream():
            f.write(chunk)
            size += len(chunk)
            if size > 8 << 30:
                f.close()
                os.remove(dest + ".part")
                return JSONResponse({"ok": False, "error": "文件超过 8 GB"}, status_code=413)
    os.replace(dest + ".part", dest)
    try:
        h = _header(dest)
    except Exception as e:
        os.remove(dest)
        return JSONResponse({"ok": False, "error": f"不是有效的 safetensors 文件（{type(e).__name__}）"}, status_code=400)
    return JSONResponse({"ok": True, "file": name, "sizeMB": round(size / 1048576), "keys": h["keys"]})


def staged_path(token: str) -> str | None:
    """B 来取暂存文件：一次性地址，1 小时内有效。"""
    now = time.time()
    for k in [k for k, (_, exp) in _stage_tokens.items() if exp < now]:
        _stage_tokens.pop(k, None)
    item = _stage_tokens.get(token)
    if not item:
        return None
    p = os.path.join(STAGE_DIR, item[0])
    return p if os.path.isfile(p) else None


async def place(file: str, targets: list[str], url: str = "", civitai_version: int = 0, status: Status | None = None, staged: bool = False) -> dict[str, Any]:
    async def _nop(_m: str) -> None:
        return None

    status = status or _nop
    if not NAME_OK.match(file or ""):
        return {"ok": False, "error": "文件名不合法（只能用英文、数字、_ . -，以 .safetensors 结尾）"}
    targets = [t for t in dict.fromkeys(targets or []) if t in TARGETS]
    if not targets:
        return {"ok": False, "error": f"没有有效的目标（可选 {', '.join(TARGETS)}）"}
    if url and not url.startswith("https://"):
        return {"ok": False, "error": "只支持 https 下载地址"}
    if staged:
        return await _place_staged(file, targets, status)
    out: dict[str, Any] = {"ok": True, "file": file, "results": {}}
    async with aiohttp.ClientSession(trust_env=False) as lan:
        # 没给地址：用 B 的 key 换一个签名地址（A 视频目录要用；B 自己可以直接按版本号下）
        if not url and civitai_version and "spark-a-video" in targets:
            await status("正在用 Spark 上的 Civitai key 换下载地址…")
            async with lan.get(f"{LORACTL}/civitai/resolve", params={"version": str(int(civitai_version)), "proxy": B_PROXY}, timeout=aiohttp.ClientTimeout(total=90)) as r:
                j = await r.json(content_type=None)
            if not j.get("url"):
                return {"ok": False, "error": f"Civitai 拒绝下载（{j.get('error')}）：可能需要登录或提前访问权限", "need_login": j.get("status") in (401, 403)}
            url = j["url"]
        for t in targets:
            try:
                if t == "spark-b":
                    await status("正在下载到 Spark B 的 ComfyUI…")
                    if url:
                        req = lan.post(f"{LORACTL}/fetch", params={"url": url, "file": file, "proxy": B_PROXY}, timeout=aiohttp.ClientTimeout(total=3700))
                    elif civitai_version:
                        req = lan.post(f"{LORACTL}/download", params={"version": str(int(civitai_version)), "file": file, "proxy": B_PROXY}, timeout=aiohttp.ClientTimeout(total=3700))
                    else:
                        raise RuntimeError("没有下载地址")
                    async with req as r:
                        j = await r.json(content_type=None)
                    if not j.get("ok"):
                        raise RuntimeError((j.get("error") or j.get("log") or "下载失败")[-200:])
                    async with lan.get(f"{LORACTL}/meta", params={"file": file}, timeout=aiohttp.ClientTimeout(total=60)) as r:
                        meta = await r.json(content_type=None)
                    out["results"][t] = {"ok": True, "sizeMB": meta.get("sizeMB"), "base": meta.get("base"), "keys": meta.get("keys"),
                                         "skipped": bool(j.get("skipped")), "path": f"~/ai/apps/comfyui/ComfyUI/models/loras/{file}"}
                else:
                    if not url:
                        raise RuntimeError("没有下载地址")
                    if not os.path.isdir(A_VIDEO_DIR):
                        raise RuntimeError("容器里没有挂载 A 的视频 ComfyUI loras 目录")
                    dest = os.path.join(A_VIDEO_DIR, file)
                    # 目录里有指向 ~/aidrama 等处的符号链接（容器里是断链）：同名的一律不动
                    if os.path.islink(dest) or (os.path.exists(dest) and os.path.getsize(dest) > 0):
                        out["results"][t] = {"ok": True, "skipped": True, "path": f"~/ai/apps/comfyui-video/models/loras/{file}"}
                        continue
                    await status("正在下载到 Spark A 的视频 ComfyUI…")
                    async with aiohttp.ClientSession(trust_env=True) as wan:  # 出网走容器的代理环境变量
                        await _download(wan, url, dest, status)
                    h = _header(dest)
                    out["results"][t] = {"ok": True, "sizeMB": round(os.path.getsize(dest) / 1048576), "skipped": False, "keys": h["keys"],
                                         "metadata": h["metadata"], "path": f"~/ai/apps/comfyui-video/models/loras/{file}"}
            except Exception as e:
                out["ok"] = False
                out["results"][t] = {"ok": False, "error": f"{type(e).__name__}: {str(e)[:240]}"}
        await _refresh_b(lan, file, out)
    await status("LoRA 放置完成" if out["ok"] else "LoRA 放置有失败")
    if url:
        out["source_host"] = urlparse(url).netloc
    return out


async def _refresh_b(lan: aiohttp.ClientSession, file: str, out: dict[str, Any]) -> None:
    """刷新 B 的 LoRA 列表：ComfyUI 按目录修改时间重新扫描，请求一次 LoraLoader 的选项就能看到新文件。"""
    if not out["results"].get("spark-b", {}).get("ok"):
        return
    try:
        async with lan.get(f"{B_COMFY}/object_info/LoraLoader", timeout=aiohttp.ClientTimeout(total=20)) as r:
            j = await r.json(content_type=None)
        out["results"]["spark-b"]["comfy_listed"] = file in j["LoraLoader"]["input"]["required"]["lora_name"][0]
    except Exception:
        out["results"]["spark-b"]["comfy_listed"] = None  # B 的 ComfyUI 没在跑（glm 等模式）：下次启动自动加载


async def _place_staged(file: str, targets: list[str], status: Status) -> dict[str, Any]:
    src = os.path.join(STAGE_DIR, file)
    if not os.path.isfile(src):
        return {"ok": False, "error": "暂存目录里没有这个文件，先上传"}
    out: dict[str, Any] = {"ok": True, "file": file, "results": {}}
    async with aiohttp.ClientSession(trust_env=False) as lan:
        for t in targets:
            try:
                if t == "spark-b":
                    await status("正在把上传的文件传给 Spark B…")
                    tok = secrets.token_urlsafe(24)
                    _stage_tokens[tok] = (file, time.time() + 3600)
                    try:
                        async with lan.post(f"{LORACTL}/fetch", params={"url": f"{SELF_CX7}/lora/staging/{tok}", "file": file}, timeout=aiohttp.ClientTimeout(total=3700)) as r:
                            j = await r.json(content_type=None)
                    finally:
                        _stage_tokens.pop(tok, None)
                    if not j.get("ok"):
                        raise RuntimeError((j.get("error") or "传输失败")[-200:])
                    out["results"][t] = {"ok": True, "sizeMB": j.get("sizeMB"), "skipped": bool(j.get("skipped")), "path": f"~/ai/apps/comfyui/ComfyUI/models/loras/{file}"}
                else:
                    dest = os.path.join(A_VIDEO_DIR, file)
                    if os.path.islink(dest) or os.path.exists(dest):
                        out["results"][t] = {"ok": True, "skipped": True, "path": f"~/ai/apps/comfyui-video/models/loras/{file}"}
                        continue
                    shutil.copyfile(src, dest + ".part")
                    os.replace(dest + ".part", dest)
                    try:
                        os.chown(dest, A_UID, A_UID)
                    except Exception:
                        pass
                    out["results"][t] = {"ok": True, "sizeMB": round(os.path.getsize(dest) / 1048576), "skipped": False, "path": f"~/ai/apps/comfyui-video/models/loras/{file}"}
            except Exception as e:
                out["ok"] = False
                out["results"][t] = {"ok": False, "error": f"{type(e).__name__}: {str(e)[:240]}"}
        await _refresh_b(lan, file, out)
    if out["ok"]:  # 有失败就留着，重试时不用再上传（超过一天的在下次上传时清掉）
        try:
            os.remove(src)
        except Exception:
            pass
    await status("LoRA 放置完成" if out["ok"] else "LoRA 放置有失败")
    return out


async def listing() -> dict[str, Any]:
    out: dict[str, Any] = {}
    async with aiohttp.ClientSession(trust_env=False) as lan:
        try:
            async with lan.get(f"{LORACTL}/list", timeout=aiohttp.ClientTimeout(total=20)) as r:
                out["spark-b"] = (await r.json(content_type=None)).get("files", [])
        except Exception as e:
            out["spark-b-error"] = f"{type(e).__name__}: {str(e)[:120]}"
    if os.path.isdir(A_VIDEO_DIR):
        items = []
        for f in sorted(os.listdir(A_VIDEO_DIR)):
            if not f.endswith(".safetensors"):
                continue
            p = os.path.join(A_VIDEO_DIR, f)
            # 符号链接指向容器外（断链），大小读不到
            items.append({"file": f, "sizeMB": round(os.path.getsize(p) / 1048576) if os.path.exists(p) else None, "link": os.path.islink(p)})
        out["spark-a-video"] = items
    return out
