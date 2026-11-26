"""
账户与更新发布（Spark A 上的 HTTP 接口，挂在 MCP 服务同一端口）。

账户：
  POST /auth/login            {username, password} → {token, user:{username, role, display}}
  GET  /auth/me               Bearer token → 当前用户
  GET  /auth/users            超级管理员：列出用户
  POST /auth/users            超级管理员：新建 / 修改 {username, password?, role, display, enabled}
  DELETE /auth/users/{name}   超级管理员：删除
角色：superadmin（管理账户、发布更新）、admin（全部功能）、user（普通使用）。
数据：data/users.json（密码 PBKDF2-SHA256 加盐散列）；首次启动没有用户时自动创建 superadmin，
      初始密码写在 data/superadmin-initial-password.txt（登录后请改掉）。

更新：
  GET /updates/latest.yml、/updates/<文件>   electron-updater 的 generic 源，文件放在 data/updates/
  GET /updates/info                           {version, minVersion} 给客户端做"不更新不能用"判断
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import time
from typing import Any

from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response

from open_webui import _store

USERS_FILE = os.path.join(_store.DATA_DIR, "users.json")
INIT_PW_FILE = os.path.join(_store.DATA_DIR, "superadmin-initial-password.txt")
UPDATES_DIR = os.path.join(_store.DATA_DIR, "updates")
os.makedirs(UPDATES_DIR, exist_ok=True)

ROLES = ("superadmin", "admin", "user")
TOKEN_TTL = 90 * 86400  # 90 天


def _hash(pw: str, salt: str | None = None) -> str:
    salt = salt or secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt.encode(), 120_000)
    return f"{salt}${base64.b64encode(h).decode()}"


def _check(pw: str, stored: str) -> bool:
    try:
        salt = stored.split("$", 1)[0]
        return secrets.compare_digest(_hash(pw, salt), stored)
    except Exception:
        return False


def _load() -> dict[str, Any]:
    try:
        with open(USERS_FILE, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {"users": {}, "tokens": {}}


def _save(d: dict[str, Any]) -> None:
    tmp = USERS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(d, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, USERS_FILE)


def ensure_superadmin() -> None:
    d = _load()
    if any(u.get("role") == "superadmin" for u in d["users"].values()):
        return
    pw = secrets.token_urlsafe(9)
    d["users"]["admin"] = {"username": "admin", "display": "超级管理员", "role": "superadmin", "password": _hash(pw), "enabled": True, "created": int(time.time())}
    _save(d)
    with open(INIT_PW_FILE, "w", encoding="utf-8") as fh:
        fh.write(f"用户名: admin\n初始密码: {pw}\n登录后请在 Venus 设置 → 账户 里修改。\n")
    print(f"[accounts] 已创建超级管理员 admin，初始密码见 {INIT_PW_FILE}", flush=True)


def _public(u: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in u.items() if k != "password"}


def _auth(request: Request) -> dict[str, Any] | None:
    h = request.headers.get("authorization", "")
    tok = h[7:].strip() if h.lower().startswith("bearer ") else request.query_params.get("token", "")
    if not tok:
        return None
    d = _load()
    t = d["tokens"].get(tok)
    if not t or t["exp"] < time.time():
        return None
    u = d["users"].get(t["user"])
    if not u or not u.get("enabled", True):
        return None
    return u


async def login(request: Request) -> Response:
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "bad json"}, status_code=400)
    name = str(body.get("username", "")).strip().lower()
    pw = str(body.get("password", ""))
    d = _load()
    u = d["users"].get(name)
    if not u or not u.get("enabled", True) or not _check(pw, u["password"]):
        return JSONResponse({"error": "用户名或密码错误"}, status_code=401)
    # 清理过期 token
    now = time.time()
    d["tokens"] = {k: v for k, v in d["tokens"].items() if v["exp"] > now}
    tok = secrets.token_urlsafe(32)
    d["tokens"][tok] = {"user": name, "exp": now + TOKEN_TTL, "ua": request.headers.get("user-agent", "")[:80]}
    u["last_login"] = int(now)
    _save(d)
    return JSONResponse({"token": tok, "user": _public(u)})


async def me(request: Request) -> Response:
    u = _auth(request)
    if not u:
        return JSONResponse({"error": "未登录或登录已过期"}, status_code=401)
    return JSONResponse({"user": _public(u)})


async def change_password(request: Request) -> Response:
    u = _auth(request)
    if not u:
        return JSONResponse({"error": "未登录"}, status_code=401)
    body = await request.json()
    old, new = str(body.get("old", "")), str(body.get("new", ""))
    if len(new) < 6:
        return JSONResponse({"error": "新密码至少 6 位"}, status_code=400)
    d = _load()
    cur = d["users"][u["username"]]
    if not _check(old, cur["password"]):
        return JSONResponse({"error": "原密码不对"}, status_code=400)
    cur["password"] = _hash(new)
    _save(d)
    return JSONResponse({"ok": True})


async def list_users(request: Request) -> Response:
    u = _auth(request)
    if not u or u["role"] != "superadmin":
        return JSONResponse({"error": "需要超级管理员"}, status_code=403)
    d = _load()
    return JSONResponse({"users": [_public(x) for x in d["users"].values()]})


async def upsert_user(request: Request) -> Response:
    me_ = _auth(request)
    if not me_ or me_["role"] != "superadmin":
        return JSONResponse({"error": "需要超级管理员"}, status_code=403)
    body = await request.json()
    name = str(body.get("username", "")).strip().lower()
    if not re.fullmatch(r"[a-z0-9_.-]{2,32}", name):
        return JSONResponse({"error": "用户名只能是 2~32 位字母、数字、_ . -"}, status_code=400)
    role = str(body.get("role", "user"))
    if role not in ROLES:
        return JSONResponse({"error": "角色不合法"}, status_code=400)
    d = _load()
    u = d["users"].get(name) or {"username": name, "created": int(time.time())}
    if name == me_["username"] and role != "superadmin":
        return JSONResponse({"error": "不能降级自己"}, status_code=400)
    pw = body.get("password")
    if pw:
        if len(str(pw)) < 6:
            return JSONResponse({"error": "密码至少 6 位"}, status_code=400)
        u["password"] = _hash(str(pw))
    elif "password" not in u:
        return JSONResponse({"error": "新用户需要密码"}, status_code=400)
    u["role"] = role
    u["display"] = str(body.get("display") or u.get("display") or name)
    u["enabled"] = bool(body.get("enabled", u.get("enabled", True)))
    d["users"][name] = u
    if not u["enabled"]:  # 禁用即让其 token 失效
        d["tokens"] = {k: v for k, v in d["tokens"].items() if v["user"] != name}
    _save(d)
    return JSONResponse({"user": _public(u)})


async def delete_user(request: Request) -> Response:
    me_ = _auth(request)
    if not me_ or me_["role"] != "superadmin":
        return JSONResponse({"error": "需要超级管理员"}, status_code=403)
    name = request.path_params["name"].lower()
    if name == me_["username"]:
        return JSONResponse({"error": "不能删除自己"}, status_code=400)
    d = _load()
    if name not in d["users"]:
        return JSONResponse({"error": "用户不存在"}, status_code=404)
    del d["users"][name]
    d["tokens"] = {k: v for k, v in d["tokens"].items() if v["user"] != name}
    _save(d)
    return JSONResponse({"ok": True})


# ---------- 更新发布 ----------
def _latest_version() -> str:
    p = os.path.join(UPDATES_DIR, "latest.yml")
    try:
        with open(p, encoding="utf-8") as fh:
            m = re.search(r"^version:\s*(\S+)", fh.read(), re.M)
            return m.group(1).strip("'\"") if m else ""
    except Exception:
        return ""


async def updates_info(request: Request) -> Response:
    v = _latest_version()
    # minVersion 可在 data/updates/min-version.txt 里单独指定；没有就等于最新版（即：不更新不能用）
    try:
        with open(os.path.join(UPDATES_DIR, "min-version.txt"), encoding="utf-8") as fh:
            mv = fh.read().strip() or v
    except Exception:
        mv = v
    return JSONResponse({"version": v, "minVersion": mv})


async def updates_file(request: Request) -> Response:
    name = request.path_params["name"]
    if "/" in name or ".." in name:
        return JSONResponse({"error": "bad name"}, status_code=400)
    p = os.path.join(UPDATES_DIR, name)
    if not os.path.isfile(p):
        return JSONResponse({"error": "not found"}, status_code=404)
    return FileResponse(p)


def register(mcp) -> None:
    """把路由挂到 FastMCP 的 custom_route 上。"""
    ensure_superadmin()
    mcp.custom_route("/auth/login", methods=["POST"])(login)
    mcp.custom_route("/auth/me", methods=["GET"])(me)
    mcp.custom_route("/auth/password", methods=["POST"])(change_password)
    mcp.custom_route("/auth/users", methods=["GET"])(list_users)
    mcp.custom_route("/auth/users", methods=["POST"])(upsert_user)
    mcp.custom_route("/auth/users/{name}", methods=["DELETE"])(delete_user)
    mcp.custom_route("/updates/info", methods=["GET"])(updates_info)
    mcp.custom_route("/updates/{name}", methods=["GET"])(updates_file)
