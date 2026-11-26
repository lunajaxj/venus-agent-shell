"""
title: 本地文件（只读）
author: spark
version: 0.2.0
description: 读取用户电脑上已授权的文件夹：列目录、按名字查找、读取内容（文本/代码/Word/PDF/Excel）、查看信息。用户的电脑上运行 spark 文件助手（授权一次、开机自启），它主动连到 spark-a 的中转服务；只读。
"""

import json

import aiohttp
from pydantic import BaseModel, Field

HOW_TO = "请告诉用户：在要读取的那台电脑上双击 spark-agent 文件夹里的 authorize.bat 授权一次（之后开机会自动连上）；已授权过的电脑要开着机、助手在运行（可用 status.bat 查看）。"


class Tools:
    class Valves(BaseModel):
        relay_url: str = Field("http://172.17.0.1:6091", description="spark-a 文件中转服务（docker 网桥）")
        tool_token: str = Field("", description="中转服务的 tool_token（~/ai/apps/file-relay/relay.json）")
        max_list: int = Field(150, description="列目录最多显示多少项")

    def __init__(self):
        self.valves = self.Valves()

    async def _req(self, method, path, body=None):
        headers = {"Authorization": "Bearer " + self.valves.tool_token}
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=60), trust_env=False) as s:
            async with s.request(method, self.valves.relay_url + path, json=body, headers=headers) as r:
                return r.status, await r.json(content_type=None)

    async def _call(self, device, op, args):
        try:
            code, data = await self._req("POST", "/call", {"device": device or "", "op": op, "args": args})
        except Exception as e:
            return None, f"[本地文件] 文件中转服务连不上（{type(e).__name__}），请如实告诉用户。"
        if code == 200 and data.get("ok"):
            return data, None
        err = data.get("error")
        if err == "no_device":
            return None, "[本地文件] 目前没有任何电脑连上来，读不到文件。" + HOW_TO
        if err in ("multiple", "unknown_device"):
            names = "、".join(f"{d['name']}（开放 {'、'.join(d['roots'])}）" for d in data.get("devices", []))
            return None, f"[本地文件] {data.get('message')}。在线的电脑：{names or '无'}。请问用户要读哪一台，然后在 device 参数里填电脑名称。"
        if err in ("timeout", "disconnected"):
            return None, f"[本地文件] {data.get('message')}。" + HOW_TO
        return None, f"[本地文件] {data.get('device', '')}：{data.get('error') or data}"

    async def list_computers(self) -> str:
        """
        列出已授权并在线的电脑（名称和开放的文件夹）。用户问“哪些电脑连上了”，或需要确认读哪台电脑时调用。
        """
        try:
            code, data = await self._req("GET", "/devices")
        except Exception as e:
            return f"[本地文件] 文件中转服务连不上（{type(e).__name__}）。"
        devs = data.get("devices", [])
        if not devs:
            return "[本地文件] 目前没有电脑连上来。" + HOW_TO
        return "[本地文件] 在线的电脑：\n" + "\n".join(f"- {d['name']}：开放 {'、'.join(d['roots'])}（{d['os']}，已在线 {d['online_seconds'] // 60} 分钟）" for d in devs)

    async def list_directory(self, path: str = "D:\\", device: str = "") -> str:
        """
        列出用户电脑上某个目录里的文件和文件夹。用户问“我的 D 盘有什么”“某个文件夹里有哪些文件”时调用。
        :param path: 目录路径，例如 D:\\ 或 D:\\项目；用户没说就用 D:\\
        :param device: 哪台电脑（授权时起的名字）；只有一台在线时留空
        """
        data, err = await self._call(device, "list_directory", {"path": path, "limit": self.valves.max_list})
        if err:
            return err
        r = data["result"]
        lines = []
        for it in r["items"]:
            if it["type"] == "dir":
                lines.append(f"[文件夹] {it['name']}  （{it['modified']}）")
            else:
                size = it["size"] or 0
                s = f"{size / 1048576:.1f} MB" if size >= 1048576 else f"{size / 1024:.0f} KB" if size >= 1024 else f"{size} B"
                lines.append(f"{it['name']}  {s}  （{it['modified']}）")
        more = f"\n……共 {r['total']} 项，只显示前 {len(r['items'])} 项。" if r.get("truncated") else ""
        return f"[本地文件] {data['device']} 的 {r['path']} 下共 {r['total']} 项：\n" + "\n".join(lines) + more

    async def search_files(self, query: str, path: str = "D:\\", device: str = "") -> str:
        """
        按文件名或文件夹名里的关键字，在用户电脑上查找文件。用户说“帮我找一下××文件”“有没有叫××的文档”时调用。
        :param query: 文件名里包含的关键字（不区分大小写），例如 简历、合同、.pdf
        :param path: 从哪个目录开始往下找，默认 D:\\；范围越小越快
        :param device: 哪台电脑；只有一台在线时留空
        """
        data, err = await self._call(device, "search_files", {"query": query, "path": path, "max_results": 50})
        if err:
            return err
        r = data["result"]
        if not r["results"]:
            return f"[本地文件] 在 {data['device']} 的 {r['base']} 下没找到名字包含“{query}”的文件或文件夹（扫描了 {r['scanned_entries']} 项）。"
        lines = [f"{'[文件夹] ' if x['type'] == 'dir' else ''}{x['path']}  （{x['modified']}）" for x in r["results"]]
        note = "" if r.get("complete") else "\n（搜索达到数量或时间上限，可能还有更多结果；可缩小目录范围再搜。）"
        return f"[本地文件] 在 {data['device']} 上找到 {len(lines)} 个结果：\n" + "\n".join(lines) + note

    async def read_file(self, path: str, offset: int = 0, device: str = "") -> str:
        """
        读取用户电脑上某个文件的文字内容（文本、代码、Markdown、CSV、Word、PDF、Excel）。用户要看、总结、分析某个文件时调用；文件很长时可以用 offset 接着往后读。
        :param path: 文件完整路径，例如 D:\\文档\\计划.docx
        :param offset: 从第几个字符开始读，默认 0；上次结果提示还有后续时，填上次给出的 next_offset
        :param device: 哪台电脑；只有一台在线时留空
        """
        data, err = await self._call(device, "read_file", {"path": path, "offset": int(offset or 0), "max_chars": 20000})
        if err:
            return err
        r = data["result"]
        if r.get("kind") == "binary":
            return f"[本地文件] {data['device']} 的 {r['path']}：{r.get('note')}（大小 {r.get('size')} 字节）"
        tail = (f"\n\n……（全文 {r['total_chars']} 字，这里是第 {r['offset']}–{r['offset'] + len(r['content'])} 字；"
                f"需要后面的内容可用 offset={r['next_offset']} 继续读）") if r.get("truncated") else ""
        return f"[本地文件] {data['device']} 的 {r['path']}（{r['kind']}，共 {r['total_chars']} 字）：\n\n{r['content']}{tail}"

    async def file_info(self, path: str, device: str = "") -> str:
        """
        查看用户电脑上某个文件或文件夹的信息（类型、大小、创建和修改时间）。
        :param path: 文件或文件夹的完整路径
        :param device: 哪台电脑；只有一台在线时留空
        """
        data, err = await self._call(device, "file_info", {"path": path})
        if err:
            return err
        return f"[本地文件] {data['device']}：{json.dumps(data['result'], ensure_ascii=False)}"
