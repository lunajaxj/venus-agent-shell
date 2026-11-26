"""
execute_code_jupyter 替身：与 Open WebUI 同样的 Jupyter 内核协议（websocket），
连 Spark A 上的 code-sandbox（经 sandbox-gate），行为与原实现一致。
"""
import asyncio
import json
import logging
import uuid
from typing import Optional

import aiohttp
import websockets
from pydantic import BaseModel

logger = logging.getLogger(__name__)


class ResultModel(BaseModel):
    stdout: Optional[str] = ""
    stderr: Optional[str] = ""
    result: Optional[str] = ""


class JupyterCodeExecuter:
    def __init__(self, base_url: str, code: str, token: str = "", password: str = "", timeout: int = 60):
        self.base_url = base_url if base_url.endswith("/") else base_url + "/"
        self.code, self.token, self.password, self.timeout = code, token, password, timeout
        self.kernel_id = ""
        self.session = aiohttp.ClientSession(trust_env=False, base_url=self.base_url)
        self.params = {}
        self.result = ResultModel()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        if self.kernel_id:
            try:
                async with self.session.delete(f"api/kernels/{self.kernel_id}", params=self.params) as r:
                    r.raise_for_status()
            except Exception as err:
                logger.warning("关闭内核失败: %s", err)
        await self.session.close()

    async def run(self) -> ResultModel:
        try:
            if self.token:
                self.params["token"] = self.token
            async with self.session.post("api/kernels", params=self.params) as r:
                r.raise_for_status()
                self.kernel_id = (await r.json())["id"]
            await self._execute()
        except Exception as err:
            logger.exception("执行代码失败")
            self.result.stderr = f"Error: {err}"
        return self.result

    async def _execute(self):
        ws_base = self.base_url.replace("http", "ws", 1)
        q = "?" + "&".join(f"{k}={v}" for k, v in self.params.items()) if self.params else ""
        url = f"{ws_base}api/kernels/{self.kernel_id}/channels{q}"
        async with websockets.connect(url, max_size=64 * 1024 * 1024) as ws:
            msg_id = uuid.uuid4().hex
            await ws.send(json.dumps({
                "header": {"msg_id": msg_id, "msg_type": "execute_request", "username": "user",
                           "session": uuid.uuid4().hex, "date": "", "version": "5.3"},
                "parent_header": {}, "metadata": {},
                "content": {"code": self.code, "silent": False, "store_history": True, "user_expressions": {},
                            "allow_stdin": False, "stop_on_error": True},
                "channel": "shell"}))
            stdout, stderr, result = "", "", []
            while True:
                try:
                    msg = json.loads(await asyncio.wait_for(ws.recv(), self.timeout))
                except asyncio.TimeoutError:
                    stderr += "\nExecution timed out."
                    break
                if msg.get("parent_header", {}).get("msg_id") != msg_id:
                    continue
                t = msg.get("msg_type")
                if t == "stream":
                    if msg["content"]["name"] == "stdout":
                        stdout += msg["content"]["text"]
                    else:
                        stderr += msg["content"]["text"]
                elif t in ("execute_result", "display_data"):
                    data = msg["content"]["data"]
                    if "image/png" in data:
                        result.append("data:image/png;base64," + data["image/png"])
                    elif "text/plain" in data:
                        result.append(data["text/plain"])
                elif t == "error":
                    stderr += "\n".join(msg["content"]["traceback"])
                elif t == "status" and msg["content"]["execution_state"] == "idle":
                    break
            self.result.stdout, self.result.stderr = stdout.strip(), stderr.strip()
            self.result.result = "\n".join(result).strip() if result else ""


async def execute_code_jupyter(base_url: str, code: str, token: str = "", password: str = "", timeout: int = 60) -> dict:
    async with JupyterCodeExecuter(base_url, code, token, password, timeout) as ex:
        return (await ex.run()).model_dump()
