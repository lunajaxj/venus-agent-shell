"""
媒体与聊天上下文存储（所有替身模块共用）。

- 媒体文件：data/media/<sha1>.<ext>，由 HTTP 路由 /media/<name> 对外提供
- 聊天上下文：data/chats/<chat_id>.json，结构模仿 Open WebUI 的
  chat.history.messages，供 image_gen / video_gen 的"找参考图"逻辑使用
"""
from __future__ import annotations

import base64
import hashlib
import json
import mimetypes
import os
import threading
import time
from contextvars import ContextVar
from typing import Any

_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA_DIR = os.environ.get("LUNA_DATA_DIR") or os.path.join(_ROOT, "data")
MEDIA_DIR = os.path.join(DATA_DIR, "media")
CHAT_DIR = os.path.join(DATA_DIR, "chats")
os.makedirs(MEDIA_DIR, exist_ok=True)
os.makedirs(CHAT_DIR, exist_ok=True)

_lock = threading.RLock()

# 当前请求的对外基址（如 http://10.0.0.11:8800），由 server.py 在每次调用时设置
public_base: ContextVar[str] = ContextVar("luna_public_base", default="")

_EXT = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "video/mp4": ".mp4"}


def ext_for(content_type: str, filename: str = "") -> str:
    if content_type in _EXT:
        return _EXT[content_type]
    e = os.path.splitext(filename or "")[1]
    return e or (mimetypes.guess_extension(content_type or "") or ".bin")


def save_media(data: bytes, content_type: str, filename: str = "") -> dict[str, Any]:
    """按内容 sha1 存文件（同内容只存一份），返回文件记录。"""
    sha = hashlib.sha1(data).hexdigest()
    name = sha + ext_for(content_type, filename)
    path = os.path.join(MEDIA_DIR, name)
    with _lock:
        if not os.path.exists(path):
            tmp = path + ".tmp"
            with open(tmp, "wb") as fh:
                fh.write(data)
            os.replace(tmp, path)
    return {"id": sha, "name": name, "path": path, "content_type": content_type or "application/octet-stream", "size": len(data)}


def media_url(name: str) -> str:
    base = public_base.get() or os.environ.get("LUNA_PUBLIC_BASE", "")
    return f"{base.rstrip('/')}/media/{name}" if base else f"/media/{name}"


def find_media(file_id: str) -> dict[str, Any] | None:
    """按 id（sha1）或文件名找媒体文件。"""
    if not file_id:
        return None
    fid = str(file_id)
    with _lock:
        for n in os.listdir(MEDIA_DIR):
            if n == fid or n.startswith(fid + "."):
                p = os.path.join(MEDIA_DIR, n)
                ct = mimetypes.guess_type(n)[0] or "application/octet-stream"
                return {"id": n.split(".")[0], "name": n, "path": p, "content_type": ct, "size": os.path.getsize(p)}
    return None


# ---------- 聊天上下文 ----------

def _chat_path(chat_id: str) -> str:
    safe = "".join(c for c in str(chat_id) if c.isalnum() or c in "-_")[:80] or "default"
    return os.path.join(CHAT_DIR, safe + ".json")


def load_chat(chat_id: str) -> dict[str, Any]:
    with _lock:
        try:
            with open(_chat_path(chat_id), encoding="utf-8") as fh:
                return json.load(fh)
        except Exception:
            return {"id": chat_id, "history": {"messages": {}}}


def save_chat(chat_id: str, chat: dict[str, Any]) -> None:
    with _lock:
        with open(_chat_path(chat_id), "w", encoding="utf-8") as fh:
            json.dump(chat, fh, ensure_ascii=False)


def set_context(chat_id: str, messages: list[dict[str, Any]]) -> list[str]:
    """
    桌面端在每轮对话前同步"对话里有哪些图片"。返回服务端还没有数据的 sha1 列表。
    messages: [{id, role, timestamp, images: [{sha1, content_type, data_b64?}]}]
    """
    chat = load_chat(chat_id)
    msgs = chat.setdefault("history", {}).setdefault("messages", {})
    missing: list[str] = []
    for m in messages:
        files = []
        for im in m.get("images") or []:
            sha = str(im.get("sha1") or "")
            rec = find_media(sha) if sha else None
            if rec is None and im.get("data_b64"):
                rec = save_media(base64.b64decode(im["data_b64"]), im.get("content_type") or "image/png")
            if rec is None:
                if sha:
                    missing.append(sha)
                continue
            files.append({"type": "image", "id": rec["id"], "url": media_url(rec["name"]), "content_type": rec["content_type"]})
        old = msgs.get(m["id"]) or {}
        # 工具自己写进去的文件（生成图）保留，不被桌面端的同步覆盖掉
        known = {f2["id"] for f2 in files}
        keep = [f for f in old.get("files") or [] if f.get("id") not in known]
        msgs[m["id"]] = {"id": m["id"], "role": m.get("role", "user"), "timestamp": int(m.get("timestamp") or time.time()),
                         "files": files + keep}
    save_chat(chat_id, chat)
    return missing


def add_message_file(chat_id: str, message_id: str, file_rec: dict[str, Any], role: str = "assistant") -> None:
    if not chat_id or not message_id:
        return
    chat = load_chat(chat_id)
    msgs = chat.setdefault("history", {}).setdefault("messages", {})
    m = msgs.setdefault(message_id, {"id": message_id, "role": role, "timestamp": int(time.time()), "files": []})
    files = m.setdefault("files", [])
    if not any(f.get("id") == file_rec["id"] for f in files):
        files.append({"type": "image" if file_rec["content_type"].startswith("image/") else "file", "id": file_rec["id"],
                      "url": media_url(file_rec["name"]), "content_type": file_rec["content_type"], "name": file_rec["name"]})
    save_chat(chat_id, chat)
