"""
title: 运行代码（沙箱）
author: spark
version: 0.1.1
description: 在隔离沙箱（A 上的 code-sandbox 容器）里真正运行 Python。代码里有删除、写文件、执行系统命令等操作时，先在网页上弹窗让用户确认。
"""
import ast, asyncio, base64, re, time
from typing import Any, Awaitable, Callable, Optional

from pydantic import BaseModel, Field

# ---- risk detection (only decides whether to ASK; the sandbox is the real protection) ----
_DELETE = {"os.remove", "os.unlink", "os.rmdir", "os.removedirs", "shutil.rmtree", "os.rename", "os.renames",
           "os.replace", "shutil.move", "os.truncate"}
_DELETE_ATTR = {"unlink", "rmdir", "rmtree"}
_PATHISH = re.compile(r"(path|file|dir|folder|^p$|^f$|Path\(\))", re.I)  # x.rename()/x.replace() on these = files
_WRITE = {"os.mkdir", "os.makedirs", "os.chmod", "os.chown", "os.link", "os.symlink", "os.open", "os.write",
          "shutil.copy", "shutil.copy2", "shutil.copyfile", "shutil.copytree", "shutil.copymode", "shutil.chown",
          "shutil.make_archive", "shutil.unpack_archive", "np.save", "np.savez", "np.savetxt", "numpy.save",
          "numpy.savetxt", "tempfile.mkstemp", "tempfile.mkdtemp", "urllib.request.urlretrieve"}
_WRITE_ATTR = {"write_text", "write_bytes", "touch", "mkdir", "symlink_to", "hardlink_to", "chmod", "to_csv",
               "to_excel", "to_json", "to_parquet", "to_pickle", "to_feather", "to_hdf", "to_sql", "to_html",
               "savefig", "extractall", "save"}
_SYSTEM = {"os.system", "os.popen", "os.kill", "os.killpg", "os.fork", "os.forkpty", "pty.spawn", "os.abort",
           "os.setuid", "os.setgid", "os.chroot", "signal.pthread_kill"}
_SYSTEM_PREFIX = ("subprocess.", "os.exec", "os.spawn", "os.posix_spawn", "asyncio.create_subprocess", "ctypes.",
                  "multiprocessing.")
_SYSTEM_MODULES = {"subprocess", "pty", "ctypes", "pexpect", "sh", "plumbum", "fabric", "paramiko"}
_DYNAMIC = {"eval", "exec", "compile", "__import__", "importlib.import_module", "importlib.__import__",
            "builtins.eval", "builtins.exec"}
_MAGIC_SYSTEM = re.compile(r"^\s*(!|%{1,2}\s*(bash|sh|system|sx|script|pip|conda|mamba|run|rm|mv|cp|mkdir|rmdir|"
                           r"writefile|store|env|cd|killbgscripts)\b)", re.M)


def _name(node) -> str:
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        parts.append(node.id)
    elif isinstance(node, ast.Call):
        parts.append(_name(node.func) + "()")
    return ".".join(reversed(parts))


def _open_mode(call: ast.Call) -> str:
    mode = None
    if len(call.args) >= 2:
        mode = call.args[1]
    for kw in call.keywords:
        if kw.arg == "mode":
            mode = kw.value
    if mode is None:
        return "r"
    if isinstance(mode, ast.Constant) and isinstance(mode.value, str):
        return mode.value
    return "?"  # computed mode: cannot tell


def risks(code: str) -> list[str]:
    found = set()
    if _MAGIC_SYSTEM.search(code):
        found.add("执行系统命令（! 或 % 魔法命令）")
    src = "\n".join("pass" if re.match(r"^\s*[!%]", l) else l for l in code.splitlines())
    try:
        tree = ast.parse(src)
    except SyntaxError:
        found.add("代码无法解析，不能判断是否安全")
        return sorted(found)
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            mods = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module or ""]
            if any(m.split(".")[0] in _SYSTEM_MODULES for m in mods):
                found.add("执行系统命令（" + ", ".join(m for m in mods if m.split(".")[0] in _SYSTEM_MODULES) + "）")
            if isinstance(node, ast.ImportFrom) and node.module in ("os", "shutil"):
                names = {a.name for a in node.names}
                if names & {"remove", "unlink", "rmdir", "removedirs", "rmtree", "rename", "replace", "move"}:
                    found.add("删除或移动文件")
                if names & {"system", "popen", "kill", "fork"} or any(n.startswith(("exec", "spawn")) for n in names):
                    found.add("执行系统命令")
                if "*" in names:
                    found.add("从 os/shutil 导入全部函数，不能判断是否安全")
        if not isinstance(node, ast.Call):
            continue
        n = _name(node.func)
        last = n.rsplit(".", 1)[-1]
        recv = n.rsplit(".", 1)[0] if "." in n else ""
        if n in _DELETE or (last in _DELETE_ATTR and recv) or (last in ("rename", "replace") and _PATHISH.search(recv.rsplit(".", 1)[-1])):
            found.add("删除或移动文件（" + n + "）")
        elif n in ("open", "io.open", "builtins.open", "codecs.open") or (last == "open" and "." in n and not n.startswith(("webbrowser", "Image", "PIL"))):
            m = _open_mode(node)
            if m == "?" or any(c in m for c in "wax+"):
                found.add("写文件（" + n + " 模式 " + m + "）")
        elif n in _WRITE or (last in _WRITE_ATTR and "." in n):
            found.add("写文件或改文件属性（" + n + "）")
        if n in _SYSTEM or n.startswith(_SYSTEM_PREFIX):
            found.add("执行系统命令（" + n + "）")
        if n in _DYNAMIC or (n in ("getattr", "setattr", "delattr") and node.args and _name(node.args[0]) in ("os", "shutil", "subprocess", "builtins", "sys")):
            found.add("动态执行或动态取函数（" + n + "），不能判断是否安全")
    return sorted(found)


def _fence(code: str) -> str:
    ticks = "```"
    while ticks in code:
        ticks += "`"
    return f"{ticks}python\n{code}\n{ticks}"


class Tools:
    class Valves(BaseModel):
        jupyter_url: str = Field("http://172.17.0.1:8899", description="沙箱 Jupyter（经 sandbox-gate 中转）")
        jupyter_token: str = Field("", description="沙箱 Jupyter 的 token（A 上 ~/ai/apps/code-sandbox/.env）")
        confirm_mode: str = Field("risky", description="risky = 只有删除/写文件/系统命令才弹窗；always = 每次都弹；never = 从不弹")
        confirm_wait_s: int = Field(300, description="等用户点确认的最长秒数，超时按拒绝处理")
        timeout_s: int = Field(120, description="代码多少秒没有新输出就算超时")
        max_output_chars: int = Field(12000, description="返回给模型的输出最多多少字")

    def __init__(self):
        self.valves = self.Valves()

    async def run_code(
        self,
        code: str,
        purpose: str = "",
        __event_call__: Optional[Callable[[dict], Awaitable[Any]]] = None,
        __event_emitter__: Optional[Callable[[dict], Awaitable[None]]] = None,
        __user__: Optional[dict] = None,
        __request__: Any = None,
        __metadata__: Optional[dict] = None,
    ) -> str:
        """
        在隔离沙箱里真正运行一段 Python 代码，返回真实的输出（stdout、报错、最后一个表达式的值；matplotlib 画的图会显示给用户）。
        用户要你"运行/执行/跑一下/测试"代码、要算数据、要实际请求某个接口验证时用它；只有拿到它的返回结果，才能说代码运行了。
        沙箱说明：Python 3.12，已装 requests、httpx、beautifulsoup4、lxml、numpy、pandas、matplotlib、pillow、openpyxl、pycryptodome；
        能访问公网（国内直连、国外走代理），不能访问用户电脑、局域网和 Spark 上的服务；看不到用户电脑上的文件。
        每次调用都是全新的 Python 进程，变量不会保留到下一次；要保留的数据写到 /work 目录（会保留）。缺库可以在代码里用 %pip install 包名。
        代码里有删除、写文件、执行系统命令时，会先弹窗请用户确认，用户拒绝就不会运行。
        :param code: 要运行的完整 Python 代码
        :param purpose: 一句话说明这段代码要做什么（弹窗时给用户看）
        """
        v = self.valves
        if not v.jupyter_token:
            return "【未运行】沙箱没有配置 token（工具阀门 jupyter_token 为空），代码没有运行。请如实告诉用户。"
        found = risks(code)
        need = v.confirm_mode == "always" or (v.confirm_mode == "risky" and found)
        if need:
            if __event_call__ is None:
                return "【未运行】这段代码需要用户确认（" + "、".join(found or ["每次都确认"]) + "），但当前没有网页可以弹窗，出于安全没有运行。请如实告诉用户。"
            why = "、".join(found) if found else "每次运行都需要确认"
            msg = (f"**用途**：{purpose or '（模型没有说明）'}\n\n**需要确认的原因**：{why}\n\n{_fence(code[:6000])}"
                   + ("\n\n（代码太长，只显示前 6000 字）" if len(code) > 6000 else "")
                   + "\n\n代码在隔离沙箱里运行，碰不到你的电脑和 Spark 上的文件，最多影响沙箱自己的 /work 目录。")
            try:
                ans = await asyncio.wait_for(__event_call__({"type": "confirmation", "data": {"title": "允许运行这段代码吗？", "message": msg}}), v.confirm_wait_s)
            except asyncio.TimeoutError:
                ans = {"error": f"{v.confirm_wait_s} 秒内没有确认"}
            if isinstance(ans, dict) and ans.get("error"):
                return f"【未运行】没能拿到用户确认（{ans['error']}），出于安全没有运行。请如实告诉用户，不要编造运行结果。"
            if ans is not True:
                return "【未运行】用户在弹窗里拒绝了运行这段代码。请如实告诉用户代码没有运行，不要编造运行结果；可以问用户要不要改成不删除/不写文件的做法。"

        if __event_emitter__:
            await __event_emitter__({"type": "status", "data": {"description": "正在沙箱里运行代码…", "done": False}})
        from open_webui.utils.code_interpreter import execute_code_jupyter

        t0 = time.time()
        try:
            res = await execute_code_jupyter(v.jupyter_url, code, v.jupyter_token, "", v.timeout_s)
        except Exception as e:
            res = {"stdout": "", "stderr": f"沙箱调用失败：{e!r}", "result": ""}
        dt = time.time() - t0

        out_result, images = [], []
        for part in (res.get("result") or "").split("\n"):
            if part.startswith("data:image/png;base64,"):
                images.append(part.split(",", 1)[1])
            elif part:
                out_result.append(part)
        shown = 0
        if images and __event_emitter__ and __request__ is not None and __user__:
            try:
                from open_webui.models.users import Users
                from open_webui.routers.images import upload_image

                user = await Users.get_user_by_id(__user__["id"])
                md = __metadata__ or {}
                files = []
                for b64 in images[:8]:
                    _, info = await upload_image(__request__, base64.b64decode(b64), "image/png",
                                                 {"chat_id": md.get("chat_id"), "message_id": md.get("message_id")}, user)
                    files.append({"type": "image", "url": info["url"]})
                await __event_emitter__({"type": "files", "data": {"files": files}})
                shown = len(files)
            except Exception as e:
                out_result.append(f"（有 {len(images)} 张图，但显示失败：{e!r}）")

        stderr = res.get("stderr") or ""
        timed_out = "Execution timed out." in stderr
        lim = v.max_output_chars

        def cut(s):
            return s if len(s) <= lim else s[: lim // 2] + f"\n…（中间省略 {len(s) - lim} 字）…\n" + s[-lim // 2:]

        status = "超时" if timed_out else ("有报错" if stderr.strip() else "成功")
        if __event_emitter__:
            await __event_emitter__({"type": "status", "data": {"description": f"沙箱运行完成（{status}，{dt:.0f} 秒）", "done": True}})
        parts = [f"【沙箱实际运行结果】状态：{status}；用时 {dt:.1f} 秒" + (f"；已确认（{'、'.join(found)}）" if need else "")]
        parts.append("stdout:\n" + (cut(res.get("stdout") or "") or "（无输出）"))
        if stderr.strip():
            parts.append("stderr / 报错:\n" + cut(re.sub(r"\x1b\[[0-9;]*m", "", stderr)))
        if timed_out:
            parts.append(f"说明：超过 {v.timeout_s} 秒没有新输出。可能是代码本身运行太久（死循环、等网络），"
                         "也可能是用了超过 2 GB 内存被沙箱强制终止（这时不会有报错信息）。")
        if out_result:
            parts.append("最后一个表达式的值:\n" + cut("\n".join(out_result)))
        if images:
            parts.append(f"图片：{len(images)} 张" + (f"，已显示给用户 {shown} 张" if shown else "，没能显示"))
        parts.append("以上是真实运行输出，回答只能依据它；有报错就如实说明哪里失败。")
        return "\n\n".join(parts)
