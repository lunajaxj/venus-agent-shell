"""
title: LoRA 管理 lora_manager
author: spark
version: 0.1.1
description: 用户发 Civitai 链接就能自己装道具 LoRA：自动挑兼容的底模版本（Illustrious/NoobAI > SDXL > Pony > FLUX > SD1.5）、下载到 spark-b、读训练图数量、做加载验证、登记进生图工具的道具清单（同名的老版本自动改成点名才用）。也能列出和移除自己装的 LoRA。
"""

import json
import os
import re
import time
import urllib.parse

import aiohttp
from pydantic import BaseModel, Field

# base model family -> (engine of the image tool, preference: lower is better)
FAMILY = [
    (re.compile(r"illustrious|noob", re.I), "il", 0),
    (re.compile(r"^sdxl", re.I), "il", 1),
    (re.compile(r"pony", re.I), "pony", 2),
    (re.compile(r"^flux\.1", re.I), "flux", 3),
    (re.compile(r"^sd 1\.[45]", re.I), "sd15", 4),
]
ENGINE_NAME = {"il": "Illustrious（WAI-illustrious 底模）", "pony": "Pony（WAI-ANI-PONYXL 底模）", "flux": "FLUX", "sd15": "SD1.5（SD1.5 底模）"}


def _family(base):
    for rx, eng, rank in FAMILY:
        if rx.search(str(base or "")):
            return eng, rank
    return None, 99


class Tools:
    class Valves(BaseModel):
        api_url: str = Field("http://192.168.100.2:6083", description="spark-b 上的 LoRA 助手服务（loractl-api，只在直连网线上监听）")
        proxy: str = Field("http://192.168.100.1:7890", description="访问 Civitai 用的代理（只在这一次下载 / 查询时使用）；2026-11-20 起默认 A 的代理，要走电脑代理改成 http://192.168.1.20:5800")
        extra_file: str = Field("/app/backend/data/cache/extra_loras.json", description="用户自己装的 LoRA 清单（生图工具会读取）")

    def __init__(self):
        self.valves = self.Valves()

    def _load(self):
        try:
            with open(self.valves.extra_file) as f:
                return json.load(f)
        except Exception:
            return []

    def _save(self, items):
        os.makedirs(os.path.dirname(self.valves.extra_file), exist_ok=True)
        tmp = self.valves.extra_file + ".tmp"
        with open(tmp, "w") as f:
            json.dump(items, f, ensure_ascii=False, indent=1)
        os.replace(tmp, self.valves.extra_file)

    async def install_lora(
        self,
        url: str,
        name: str,
        aliases: str = "",
        body_part: str = "",
        strength: float = 0.0,
        __event_emitter__=None,
    ) -> str:
        """
        安装一个道具/概念 LoRA 到生图工具。用户发来 Civitai（civitai.com 或 civitai.red）的模型链接并要求“安装/添加/配置这个 LoRA”时调用。一次调用完成全部步骤：挑兼容的底模版本、下载到 spark-b、读取训练图数量、加载验证、登记进道具清单；装好后用户在画图或改图时说中文名或说法就会用上。
        :param url: Civitai 模型链接，例如 https://civitai.com/models/123456/xxx 或带 ?modelVersionId=… 的链接（带版本号时就用那个版本）
        :param name: 中文名（用户叫它什么就填什么）；和已有道具同名时，新装的优先，旧的自动改成“名称（旧版）”只在点名时用
        :param aliases: 触发这个道具的其他说法，中英文都行，用逗号分开，例如 "一字马,劈叉,splits"
        :param body_part: 有参考图时重画哪个部位，写部位名，例如 脖子、胸部、手腕、双脚、腰部；会改姿势或全身性的道具留空（按人物全身）
        :param strength: LoRA 强度，0 表示用默认（0.9）；用户说太弱/太强时再调
        """
        v = self.valves

        async def status(msg, done=False):
            if __event_emitter__:
                await __event_emitter__({"type": "status", "data": {"description": msg, "done": done}})

        m = re.search(r"civitai\.(?:com|red)/models/(\d+)", url or "")
        if not m:
            return "[LoRA 未安装] 没认出 Civitai 模型链接。请让用户发 civitai.com/models/数字… 这样的链接。"
        mid = int(m.group(1))
        want_vid = (urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get("modelVersionId") or [None])[0]
        name = (name or "").strip()
        if not name:
            return "[LoRA 未安装] 缺少中文名，请问用户想给它起什么名字。"
        t0 = time.time()
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=3600), trust_env=False) as s:
            await status("正在查询 Civitai 上的版本信息…")
            try:
                async with s.get(f"{v.api_url}/civitai/model", params={"id": mid, "proxy": v.proxy}) as r:
                    info = await r.json(content_type=None)
            except Exception as e:
                return f"[LoRA 未安装] 连不上 spark-b 的 LoRA 助手服务（{type(e).__name__}）。请如实告诉用户。"
            if info.get("error"):
                return f"[LoRA 未安装] 查询 Civitai 失败：{info['error'][:200]}（可能代理没开或链接不对）。请如实告诉用户。"
            if str(info.get("type", "")).lower() not in ("lora", "locon", "dora"):
                return f"[LoRA 未安装] 这个链接是 {info.get('type')} 类型，不是 LoRA，生图工具用不了。请如实告诉用户。"
            vers = [x for x in info.get("versions") or [] if x.get("file")]
            if want_vid:
                vers = [x for x in vers if str(x.get("id")) == str(want_vid)] or vers
            cand = sorted(((_family(x.get("baseModel"))[1], i, x) for i, x in enumerate(vers)), key=lambda t: (t[0], t[1]))
            if not cand or cand[0][0] >= 99:
                bases = sorted({str(x.get("baseModel")) for x in vers})
                return (f"[LoRA 未安装] 这个 LoRA 只有 {'、'.join(bases) or '未知'} 版本，spark-b 上没有对应的底模，用不了。"
                        "可以让用户找同一概念的 Illustrious / NoobAI / Pony 版本。")
            ver = cand[0][2] if not want_vid else vers[0]
            eng, _ = _family(ver.get("baseModel"))
            if not eng:
                return f"[LoRA 未安装] 指定的版本是 {ver.get('baseModel')}，spark-b 上没有对应的底模。请如实告诉用户。"
            slug = re.sub(r"[^A-Za-z0-9]+", "_", str(info.get("name") or "")).strip("_").lower()[:40] or f"lora{mid}"
            fname = f"{slug}_{eng}_v{ver['id']}.safetensors"
            await status(f"正在下载 {info.get('name')}（{ver.get('baseModel')}，约 {ver.get('sizeMB')} MB）…")
            async with s.post(f"{v.api_url}/download", params={"version": ver["id"], "file": fname, "proxy": v.proxy}) as r:
                dl = await r.json(content_type=None)
            if not dl.get("ok"):
                return f"[LoRA 未安装] 下载失败：{(dl.get('error') or dl.get('log') or '')[-200:]}（代理没开？Civitai 需要登录的模型？）。请如实告诉用户。"
            await status("正在读取训练信息…")
            async with s.get(f"{v.api_url}/meta", params={"file": fname}) as r:
                meta = await r.json(content_type=None)
            check = {"ok": None}
            if eng != "flux":
                await status("正在做加载验证（spark-b 需要在生图模式）…")
                async with s.post(f"{v.api_url}/loadcheck", params={"engine": eng, "file": fname}) as r:
                    check = await r.json(content_type=None)
                if not check.get("ok") or (check.get("missing_keys") or 0) > 0:
                    return (f"[LoRA 未装好] 文件已下载（{fname}），但加载验证没通过：{check.get('line') or check.get('log') or check.get('error')}。"
                            "可能 spark-b 正在 H3 视频模式，或者这个文件和底模不兼容。没有登记进道具清单。请如实告诉用户。")
        words = [w.strip() for w in re.split(r"[,，、/;；]+", aliases or "") if w.strip()]
        match = "|".join(re.escape(w) for w in dict.fromkeys([name] + words))
        trig = ", ".join(t.strip(" ,") for t in (ver.get("trainedWords") or [])[:3] if t.strip(" ,"))[:220]
        entry = {"name": name, "file": fname, "engine": eng, "group": f"user_{mid}", "civitai": f"{mid}/{ver['id']} ({ver.get('baseModel')})",
                 "match": match, "trigger": trig, "strength": float(strength) if strength and float(strength) > 0 else 0.9,
                 "region": body_part.strip() or "人物全身 (the whole character body)", "denoise": 0.85,
                 "aliases": words, "installed": time.strftime("%Y-%m-%d %H:%M", time.gmtime(time.time() + 8 * 3600)) + "（北京时间）",
                 "source": url, "user_installed": True}
        items = [x for x in self._load() if x.get("name") != name]
        items.insert(0, entry)
        self._save(items)
        dt = time.time() - t0
        await status(f"已安装「{name}」（{dt:.0f} 秒）", True)
        uniq = meta.get("unique_images")
        img_note = ("训练图信息文件里没写。" if not uniq else
                    f"不重复训练图 {uniq} 张" + ("，偏少，出图可能比较单一。" if uniq < 20 else "。") + ("（少于 10 张，效果可能不稳定。）" if uniq < 10 else ""))
        return (f"[LoRA 已安装] 「{name}」← {info.get('name')}（Civitai {mid}，版本 {ver.get('name')}，底模 {ver.get('baseModel')} → {ENGINE_NAME[eng]}），"
                f"文件 {fname}（{meta.get('sizeMB')} MB），{img_note}"
                f"{'加载验证通过（0 个缺失权重）。' if check.get('ok') else 'FLUX LoRA 不做加载验证。'}"
                f"触发词：{trig or '（作者没写）'}；训练里最常见的标签：{'、'.join((meta.get('top_tags') or [])[:8])}。"
                f"重画部位：{entry['region']}；强度 {entry['strength']}。以后画图或改图时说「{name}」"
                f"{'或 ' + '、'.join(words) if words else ''} 就会用上；想调强度或部位可以再安装一次同名的并指定参数。请把这些如实告诉用户。")

    async def list_loras(self, __event_emitter__=None) -> str:
        """
        列出用户自己用 install_lora 装过的 LoRA（中文名、底模、说法、安装时间）。用户问“我装了哪些 LoRA / 我自己加的道具有哪些”时调用。
        """
        items = self._load()
        if not items:
            return "[LoRA 清单] 用户还没有自己装过 LoRA（内置的约 55 个道具不在这里列出）。"
        lines = [f"- {x['name']}：{ENGINE_NAME.get(x.get('engine'), x.get('engine'))}，说法 {'、'.join([x['name']] + (x.get('aliases') or []))}，"
                 f"部位 {x.get('region')}，强度 {x.get('strength')}，{x.get('installed', '')}，Civitai {x.get('civitai')}" for x in items]
        return "[LoRA 清单] 用户自己装的 LoRA：\n" + "\n".join(lines)

    async def remove_lora(self, name: str, __event_emitter__=None) -> str:
        """
        从道具清单里移除一个用户自己装的 LoRA（文件留在 spark-b 上，同名的内置旧版恢复正常使用）。用户说“删掉/移除/不要这个 LoRA”时调用。
        :param name: 要移除的中文名
        """
        items = self._load()
        keep = [x for x in items if x.get("name") != (name or "").strip()]
        if len(keep) == len(items):
            return f"[LoRA 未移除] 用户自己装的 LoRA 里没有「{name}」（内置道具不能用这个功能移除）。"
        self._save(keep)
        return f"[LoRA 已移除] 「{name}」已从道具清单移除（文件还在 spark-b 上，以后可以重新安装）。"
