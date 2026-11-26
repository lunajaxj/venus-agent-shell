"""
title: 视频生成（提交 + 取结果）
author: spark
version: 0.5.1
description: 在 spark-b 上异步生成 5 秒视频。默认（comfy 模式）走 Wan 2.1 + lightx2v（:8189，约 5.5 分钟，720p 无声），支持文字生成视频和图生视频（用对话里的图片作第一帧）；要带声音时自动切到 H3 模式走 MiniMax-H3（:8190，约 3 分钟，480p 带声音），取回后自动切回。支持 Wan 视频 LoRA。
"""

import asyncio
import io
import json
import os
import random
import re
import time

import aiohttp
from pydantic import BaseModel, Field

JOBS = "/app/backend/data/cache/video_jobs.json"

WAN_NEG = "low quality, blurry, distorted, watermark, 色调艳丽，过曝，静态，细节模糊不清，字幕，画面灰暗，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走"


# Wan 2.1 14B text-to-video LoRAs (spark-b ComfyUI/models/loras; checked: Wan DiT keys, trained on "Wan Video 14B t2v").
# Only the Wan backend (no audio) can use them; H3 (with audio) cannot.
WAN_LORAS = [
    {"name": "Magic Wand", "file": "wan_magicwand_t2v14b_v2.safetensors", "civitai": "1314924/1804710 (v2.0 Wan 14B t2v)",
     "match": r"magic wand|wand vibrator|electric vibrator|hitachi|MgcWndVb|電マ|电マ|电动按摩棒|按摩棒",
     "trigger": "MgcWndVb", "add": "using a white MgcWndVb", "strength": 1.0},
]


def _wan_i2v_graph(prompt, image_name, w, h, seed, prefix, loras=None):
    """Wan 2.1 I2V 14B (720p weights) + lightx2v I2V step-distill LoRA: 4 steps, cfg 1 (same speed class as the t2v path)."""
    g = {
        "37": {"class_type": "UNETLoader", "inputs": {"unet_name": "wan2.1_i2v_720p_14B_bf16.safetensors", "weight_dtype": "default"}},
        "60": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["37", 0], "strength_model": 1.0,
               "lora_name": "lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors"}},
        "48": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["60", 0], "shift": 8}},
        "38": {"class_type": "CLIPLoader", "inputs": {"clip_name": "umt5_xxl_fp8_e4m3fn_scaled.safetensors", "type": "wan", "device": "default"}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["38", 0], "text": prompt}},
        "7": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["38", 0], "text": WAN_NEG}},
        "39": {"class_type": "VAELoader", "inputs": {"vae_name": "wan_2.1_vae.safetensors"}},
        "49": {"class_type": "CLIPVisionLoader", "inputs": {"clip_name": "clip_vision_h.safetensors"}},
        "52": {"class_type": "LoadImage", "inputs": {"image": image_name}},
        "51": {"class_type": "CLIPVisionEncode", "inputs": {"clip_vision": ["49", 0], "image": ["52", 0], "crop": "none"}},
        "50": {"class_type": "WanImageToVideo", "inputs": {"positive": ["6", 0], "negative": ["7", 0], "vae": ["39", 0], "clip_vision_output": ["51", 0],
                                                            "start_image": ["52", 0], "width": w, "height": h, "length": 81, "batch_size": 1}},
        "3": {"class_type": "KSampler", "inputs": {"model": ["48", 0], "positive": ["50", 0], "negative": ["50", 1], "latent_image": ["50", 2],
              "seed": seed, "steps": 4, "cfg": 1.0, "sampler_name": "uni_pc", "scheduler": "simple", "denoise": 1.0}},
        "8": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0], "vae": ["39", 0]}},
        "91": {"class_type": "CreateVideo", "inputs": {"images": ["8", 0], "fps": 16}},
        "92": {"class_type": "SaveVideo", "inputs": {"video": ["91", 0], "filename_prefix": prefix, "format": "auto", "codec": "auto"}},
    }
    prev = ["60", 0]
    for i, it in enumerate(loras or []):
        nid = str(61 + i)
        g[nid] = {"class_type": "LoraLoaderModelOnly", "inputs": {"model": prev, "lora_name": it["file"], "strength_model": float(it.get("strength", 1.0))}}
        prev = [nid, 0]
    g["48"]["inputs"]["model"] = prev
    return g


def _i2v_size(iw, ih, area=1280 * 720):
    """Keep the picture's aspect ratio at ~720p pixel count, multiples of 16."""
    ar = iw / max(1, ih)
    w = int(round((area * ar) ** 0.5 / 16)) * 16
    h = int(round((area / ar) ** 0.5 / 16)) * 16
    return max(320, min(w, 1600)), max(320, min(h, 1600))


FILE_ID = re.compile(r"/files/([0-9a-fA-F-]{36})")


def _is_image(f):
    return isinstance(f, dict) and (f.get("type") == "image" or str(f.get("content_type") or ((f.get("file") or {}).get("meta") or {}).get("content_type") or "").startswith("image/"))


def _file_id(f):
    return f.get("id") or (f.get("file") or {}).get("id") or (FILE_ID.search(str(f.get("url") or "")) or [None, None])[1]


def _pick_wan_loras(lora, prompt):
    picked = []
    for nm in [x.strip() for x in re.split(r"[,，、;；/]+", str(lora or "")) if x.strip()]:
        for it in WAN_LORAS:
            if nm.lower() in (it["name"].lower(), it["file"].lower()) or nm.lower() in it["name"].lower() or re.search(it["match"], nm, re.I):
                if it not in picked:
                    picked.append(it)
                break
    for it in WAN_LORAS:
        if it not in picked and re.search(it["match"], prompt or "", re.I):
            picked.append(it)
    return picked


# drowzeys keys-SM121 full-stack H3 graph (spark-b ~/ai/apps/h3-drowzeys/comfy/h3-fullstack.json); prompt/size/seed/prefix are overwritten
H3_BASE = r'''{"6": {"class_type": "UNETLoader", "inputs": {"unet_name": "minimax_h3_fl2va_pruned_int8_convrot.safetensors", "weight_dtype": "default"}}, "7": {"class_type": "SolAttnPatch", "inputs": {"model": ["6", 0], "tau": 1.3, "start_percent": 0.2, "end_percent": 0.9, "min_tokens": 4096, "int8_qk": true, "sink_conditioning": "exact_kv_and_rows", "morton": false, "morton_curve": "2d_frame", "verbose": true, "use_tma": true}}, "13": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", "type": "minimax", "device": "default"}}, "11": {"class_type": "VAELoader", "inputs": {"vae_name": "minimax_h3_video_vae_fp16.safetensors"}}, "24": {"class_type": "VAELoader", "inputs": {"vae_name": "minimax_h3_audio_vae_fp32.safetensors"}}, "104": {"class_type": "MiniMaxH3ImageToVideo", "inputs": {"clip": ["13", 0], "vae": ["11", 0], "prompt": "", "width": 864, "height": 480, "length": 124}}, "15": {"class_type": "RandomNoise", "inputs": {"noise_seed": 45}}, "17": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "res_multistep"}}, "9": {"class_type": "BasicScheduler", "inputs": {"model": ["8", 0], "scheduler": "simple", "steps": 20, "denoise": 1.0}}, "16": {"class_type": "BasicGuider", "inputs": {"model": ["8", 0], "conditioning": ["104", 0]}}, "14": {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["15", 0], "guider": ["16", 0], "sampler": ["17", 0], "sigmas": ["9", 0], "latent_image": ["104", 1]}}, "10": {"class_type": "VAEDecode", "inputs": {"samples": ["14", 0], "vae": ["11", 0]}}, "23": {"class_type": "VAEDecodeAudio", "inputs": {"samples": ["14", 0], "vae": ["24", 0]}}, "91": {"class_type": "CreateVideo", "inputs": {"images": ["10", 0], "fps": 24, "audio": ["23", 0]}}, "92": {"class_type": "SaveVideo", "inputs": {"video": ["91", 0], "filename_prefix": "video/owui_h3", "format": "auto", "codec": "auto"}}, "8": {"class_type": "H3FirstBlockCache", "inputs": {"model": ["7", 0], "threshold": 0.08, "start_step": 3, "end_dense_steps": 2, "max_consecutive_skips": 2}}}'''


def _wan_graph(prompt, w, h, seed, prefix, loras=None):
    g = {
        "37": {"class_type": "UNETLoader", "inputs": {"unet_name": "wan2.1_t2v_14B_bf16.safetensors", "weight_dtype": "default"}},
        "60": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["37", 0], "strength_model": 1.0,
               "lora_name": "lightx2v_T2V_14B_cfg_step_distill_v2_lora_rank64_bf16.safetensors"}},
        "48": {"class_type": "ModelSamplingSD3", "inputs": {"model": ["60", 0], "shift": 8}},
        "38": {"class_type": "CLIPLoader", "inputs": {"clip_name": "umt5_xxl_fp8_e4m3fn_scaled.safetensors", "type": "wan", "device": "default"}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["38", 0], "text": prompt}},
        "7": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["38", 0], "text": WAN_NEG}},
        "40": {"class_type": "EmptyHunyuanLatentVideo", "inputs": {"width": w, "height": h, "length": 81, "batch_size": 1}},
        "3": {"class_type": "KSampler", "inputs": {"model": ["48", 0], "positive": ["6", 0], "negative": ["7", 0], "latent_image": ["40", 0],
              "seed": seed, "steps": 4, "cfg": 1.0, "sampler_name": "uni_pc", "scheduler": "simple", "denoise": 1.0}},
        "39": {"class_type": "VAELoader", "inputs": {"vae_name": "wan_2.1_vae.safetensors"}},
        "8": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0], "vae": ["39", 0]}},
        "91": {"class_type": "CreateVideo", "inputs": {"images": ["8", 0], "fps": 16}},
        "92": {"class_type": "SaveVideo", "inputs": {"video": ["91", 0], "filename_prefix": prefix, "format": "auto", "codec": "auto"}},
    }
    prev = ["60", 0]
    for i, it in enumerate(loras or []):
        nid = str(61 + i)
        g[nid] = {"class_type": "LoraLoaderModelOnly", "inputs": {"model": prev, "lora_name": it["file"], "strength_model": float(it.get("strength", 1.0))}}
        prev = [nid, 0]
    g["48"]["inputs"]["model"] = prev
    return g


class Tools:
    class Valves(BaseModel):
        b_host: str = Field("192.168.100.2", description="spark-b（CX7 直连地址）")
        image_port: int = Field(8188, description="生图端口；非 comfy 模式时这里是 mediactl 状态桩")
        wan_port: int = Field(8189)
        h3_port: int = Field(8190)
        h3_workflow: str = Field("", description="H3 工作流 JSON（API 格式）；空=内置 drowzeys full-stack 参数")
        wan_seconds: int = Field(330, description="Wan 单条耗时估计（单独跑 326 s；与生图同时跑约 435 s）")
        h3_seconds: int = Field(190, description="H3 480p 单条耗时估计（中位 184 s）")
        h3_load_seconds: int = Field(60, description="刚切到 H3 后第一条任务额外的模型加载时间估计")
        mode_api: str = Field("http://192.168.100.2:6082", description="B 上的 mediactl-api（切换 comfy/h3、H3 空闲自动切回、切回后仍可取 H3 视频）")

    def __init__(self):
        self.valves = self.Valves()

    # ---------- helpers ----------
    async def _reference_bytes(self, md):
        """Newest user message's image, else the latest image anywhere in the chat (uploaded or generated) -> (bytes, content_type, where)."""
        from open_webui.models.chats import Chats
        from open_webui.models.files import Files
        from open_webui.storage.provider import Storage

        chat = await Chats.get_chat_by_id(md["chat_id"])
        msgs = ((chat.chat or {}).get("history") or {}).get("messages") or {}
        ordered = sorted(msgs.values(), key=lambda m: (m.get("timestamp") or 0, m.get("role") == "assistant"), reverse=True)
        latest_user = next((m for m in ordered if m.get("role") == "user"), {})
        ref, where = None, ""
        cur = [f for f in latest_user.get("files") or [] if _is_image(f)]
        if cur:
            ref, where = cur[0], "本条消息附的图"
        else:
            for m in ordered:
                if m.get("id") == md.get("message_id"):
                    continue
                imgs = [f for f in m.get("files") or [] if _is_image(f)]
                if imgs:
                    ref, where = imgs[0], "对话里最近的一张图"
                    break
        if not ref:
            return None, None, ""
        item = await Files.get_file_by_id(_file_id(ref))
        path = await asyncio.to_thread(Storage.get_file, item.path)
        with open(path, "rb") as fh:
            data = fh.read()
        return data, (item.meta or {}).get("content_type") or "image/png", where

    def _url(self, port, path):
        return f"http://{self.valves.b_host}:{port}{path}"

    async def _api(self, method, path, timeout=30):
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout), trust_env=False) as s:
            async with s.request(method, self.valves.mode_api + path) as r:
                return r.status, await r.json(content_type=None)

    async def _switch(self, to, reason):
        """-> (ok, message). Blocks until mediactl finishes (h3 ≈ 10–60 s)."""
        try:
            code, j = await self._api("POST", f"/mode?to={to}&reason={reason}", timeout=450)
        except Exception as e:
            return False, f"切换接口连不上（{type(e).__name__}）"
        if code == 200 and j.get("ok"):
            return True, ("已经是该模式" if j.get("already") else f"切换完成，用时 {j.get('took_s', '?')} 秒")
        if code == 409:
            return False, j.get("message") or "B 上还有任务在跑，暂时不能切换"
        return False, f"切换失败：{j.get('error')} {str(j.get('detail') or '')[:200]}（当前模式 {j.get('restored') or j.get('mode')}）"

    async def _return_after_fetch(self):
        """Background: once H3 is idle, give B back to image generation (user rule: restore the main ComfyUI)."""
        try:
            code, st = await self._api("GET", "/status")
            q = (st.get("queues") or {}).get("8190") or {}
            if st.get("mode") == "h3" and not (q.get("running") or q.get("pending")):
                await self._api("POST", "/mode?to=comfy&reason=after-fetch", timeout=450)
        except Exception:
            pass

    async def _get(self, s, port, path):
        async with s.get(self._url(port, path)) as r:
            return r.status, await r.json(content_type=None)

    async def _mode(self, s):
        try:
            _, j = await self._get(s, self.valves.image_port, "/system_stats")
            st = j.get("mediactl") if isinstance(j, dict) else None
            return (st or {}).get("mode", "comfy"), (st or {}).get("message", "")
        except Exception as e:
            return "down", f"spark-b 连不上（{type(e).__name__}）"

    def _load_jobs(self):
        try:
            with open(JOBS) as f:
                return json.load(f)
        except Exception:
            return {}

    def _save_job(self, jid, rec):
        jobs = self._load_jobs()
        jobs[jid] = rec
        if len(jobs) > 200:
            for k in sorted(jobs, key=lambda k: jobs[k].get("t", 0))[:-200]:
                jobs.pop(k)
        os.makedirs(os.path.dirname(JOBS), exist_ok=True)
        tmp = JOBS + ".tmp"
        with open(tmp, "w") as f:
            json.dump(jobs, f, ensure_ascii=False)
        os.replace(tmp, JOBS)

    async def _status(self, emitter, msg, done=True):
        if emitter:
            await emitter({"type": "status", "data": {"description": msg, "done": done}})

    def _h3_graph(self, prompt, w, h, seed, prefix):
        v = self.valves
        if v.h3_workflow:
            with open(v.h3_workflow) as f:
                g = json.load(f)
        else:
            g = json.loads(H3_BASE)
        n = g["104"]["inputs"]
        n["prompt"], n["width"], n["height"], n["length"] = prompt, w, h, 124
        g["15"]["inputs"]["noise_seed"] = seed
        g["92"]["inputs"]["filename_prefix"] = prefix
        return g

    # ---------- tools ----------
    async def submit_video(
        self,
        prompt: str,
        orientation: str = "横屏",
        with_audio: bool = False,
        use_reference_image: bool = False,
        lora: str = "",
        seed: int = -1,
        __user__: dict = None,
        __metadata__: dict = None,
        __event_emitter__=None,
    ) -> str:
        """
        提交一个“文字生成视频”任务到 spark-b（异步，约 3~6 分钟出片，每条约 5 秒）。只在用户明确要求生成/制作视频、短片、动画时调用；用户只是讨论、提问、询问报错原因或要图片时不要调用。提交后立即返回任务编号，告诉用户大约几分钟后说“取视频”，届时调用 fetch_video。
        :param prompt: 视频画面描述（主体、动作、场景、镜头、光线；带声音时把声音也写上），中英文都可以，尽量具体
        :param orientation: 画面方向：横屏 或 竖屏
        :param with_audio: 用户要求带声音／有声／配音／音效的视频时设为 true：会自动把 B 切到 H3 模式（480p 带声音），取回后自动切回生图模式
        :param use_reference_image: 用户要把某张图片做成视频（“让这张图动起来”“把刚才那张做成视频”“用这张图生成视频”）时设为 true：读取本对话里最近的一张图（优先本条消息附的图，包括刚生成的图）作为第一帧，用 Wan 图生视频（约 5~6 分钟，无声，画面比例跟原图一致）；prompt 写画面要怎么动（动作、镜头、表情）
        :param lora: 视频道具 LoRA（只对无声的 Wan 视频有效，带声音的 H3 用不了）。目前有：Magic Wand（电动按摩棒 / 電マ）。用户要的内容属于这些时填名称，不属于就留空；prompt 里写到 magic wand 等词时也会自动启用
        :param seed: 随机种子，-1 表示随机
        """
        v = self.valves
        wl = _pick_wan_loras(lora, prompt)
        if isinstance(use_reference_image, str):
            use_reference_image = use_reference_image.strip().lower() in ("true", "1", "yes", "是")
        ref_img, ref_ct, ref_where, i2v_note = None, None, "", ""
        if use_reference_image:
            md = __metadata__ or {}
            try:
                ref_img, ref_ct, ref_where = await self._reference_bytes(md) if md.get("chat_id") else (None, None, "")
            except Exception as e:
                return f"[视频未提交] 读取参考图失败（{type(e).__name__}: {str(e)[:120]}）。请如实告诉用户。"
            if not ref_img:
                return "[视频未提交] 用户要用图片生成视频，但本对话里找不到任何图片。请让用户先上传或生成一张图，不要编造。"
            if with_audio:
                i2v_note = "图生视频目前用 Wan，没有声音；"
                with_audio = False
        seed = random.randint(1, 2**31 - 1) if seed is None or int(seed) < 0 else int(seed)
        if isinstance(with_audio, str):
            with_audio = with_audio.strip().lower() in ("true", "1", "yes", "是")
        portrait = str(orientation).strip().lower() in ("竖屏", "竖", "portrait", "vertical", "9:16")
        auto_switched = False
        timeout = aiohttp.ClientTimeout(total=30)
        async with aiohttp.ClientSession(timeout=timeout, trust_env=False) as s:
            mode, msg = await self._mode(s)
            if ref_img is not None and mode == "h3":
                await self._status(__event_emitter__, "图生视频要用 Wan：正在把 spark-b 切回生图模式…", done=False)
                ok, smsg = await self._switch("comfy", "i2v")
                if not ok:
                    return f"[视频未提交] 图生视频需要切回生图模式，但{smsg}。请如实告诉用户，稍后再试。"
                mode, msg = await self._mode(s)
            if mode == "comfy" and with_audio:
                await self._status(__event_emitter__, "要带声音：正在把 spark-b 切到 H3 模式（约 10~60 秒）…", done=False)
                ok, smsg = await self._switch("h3", "auto-audio")
                if not ok:
                    await self._status(__event_emitter__, f"没能切到 H3：{smsg}")
                    return (f"[视频未提交] 要带声音需要切到 H3 模式，但{smsg}。请如实告诉用户：可以稍后再试，"
                            f"或者先用默认的 Wan 生成无声版本。")
                auto_switched = True
                mode, msg = await self._mode(s)
            if mode == "comfy":
                backend, port, est = "wan", v.wan_port, v.wan_seconds
                w, h = (720, 1280) if portrait else (1280, 720)
                wprompt = prompt
                for it in wl:
                    if it["trigger"].lower() not in wprompt.lower():
                        wprompt = wprompt.rstrip(" .。") + ", " + it["add"]
                if ref_img is not None:  # image-to-video
                    from PIL import Image
                    iw, ih = Image.open(io.BytesIO(ref_img)).size
                    w, h = _i2v_size(iw, ih)
                    form = aiohttp.FormData()
                    form.add_field("image", ref_img, filename=f"owui_i2v_{int(time.time())}.png", content_type=ref_ct)
                    form.add_field("overwrite", "true")
                    async with s.post(self._url(port, "/upload/image"), data=form) as r:
                        up = await r.json(content_type=None)
                    graph = _wan_i2v_graph(wprompt, up["name"], w, h, seed, f"owui/wan_i2v_{int(time.time())}", wl)
                    desc = (f"{i2v_note}Wan 2.1 图生视频（{ref_where}作为第一帧）+ lightx2v"
                            f"{'＋LoRA「' + '、'.join(x['name'] for x in wl) + '」' if wl else ''}，{w}×{h}，81 帧（约 5 秒，无声）")
                else:
                    graph = _wan_graph(wprompt, w, h, seed, f"owui/wan_{int(time.time())}", wl)
                    desc = f"Wan 2.1 + lightx2v{'＋LoRA「' + '、'.join(x['name'] for x in wl) + '」' if wl else ''}，{w}×{h}，81 帧（约 5 秒，无声）"
            elif mode == "h3":
                backend, port, est = "h3", v.h3_port, v.h3_seconds + (v.h3_load_seconds if auto_switched else 0)
                w, h = (480, 864) if portrait else (864, 480)
                graph = self._h3_graph(prompt, w, h, seed, f"video/owui_h3_{int(time.time())}")
                desc = f"MiniMax-H3，{w}×{h}，124 帧（约 5 秒，带声音）" + (f"；注意：带声音的 H3 用不了视频 LoRA「{'、'.join(x['name'] for x in wl)}」，这条没用上" if wl else "")
            else:
                return f"[视频生成不可用] spark-b 当前模式：{mode}。{msg} 请如实告诉用户。"
            try:
                _, q = await self._get(s, port, "/queue")
                ahead = len(q.get("queue_running", [])) + len(q.get("queue_pending", []))
                async with s.post(self._url(port, "/prompt"), json={"prompt": graph, "client_id": "owui-video"}) as r:
                    j = await r.json(content_type=None)
            except Exception as e:
                return f"[视频生成提交失败] 连不上 {backend} 服务（{type(e).__name__}: {str(e)[:120]}）。请如实告诉用户。"
        if "prompt_id" not in j:
            err = j.get("error") or j
            return f"[视频生成提交失败] {json.dumps(err, ensure_ascii=False)[:300]}（node_errors: {json.dumps(j.get('node_errors', {}), ensure_ascii=False)[:300]}）"
        jid = f"{backend}-{j['prompt_id']}"
        eta = est * (ahead + 1)
        self._save_job(jid, {"t": time.time(), "backend": backend, "prompt": prompt, "seed": seed, "desc": desc, "auto_switched": auto_switched,
                             "chat_id": (__metadata__ or {}).get("chat_id"), "user_id": (__user__ or {}).get("id")})
        await self._status(__event_emitter__, f"视频任务已提交：{jid}（预计 {eta // 60 + 1} 分钟）")
        h3_note = ""
        if backend == "h3":
            h3_note = ("B 已经切到 H3 模式（生图和无声视频暂停）；视频取回后会自动切回生图模式，没取也会在空闲 10 分钟后自动切回。"
                       if auto_switched else "B 当前处于 H3 模式，这条视频带声音。")
        return (f"[视频任务已提交] 任务编号 {jid}；{desc}；种子 {seed}；前面还有 {ahead} 个任务，预计约 {eta // 60 + 1} 分钟完成。{h3_note}"
                f"请告诉用户：视频在后台生成，大约 {eta // 60 + 1} 分钟后说“取视频”即可查看（任务编号 {jid}）。")

    async def set_media_mode(self, mode: str, __event_emitter__=None) -> str:
        """
        切换 spark-b 的媒体模式。用户说“切到 H3 模式／带声音视频模式”或“切回生图模式／普通模式”时调用。
        H3 模式：只能生成带声音的视频（480p，约 3 分钟一条），生图和无声 Wan 视频暂停；H3 空闲 10 分钟后自动切回生图模式。
        :param mode: h3（带声音视频模式）或 comfy（生图 + 无声视频，默认模式）
        """
        m = str(mode).strip().lower()
        to = "h3" if ("h3" in m or "声" in m or "audio" in m) else "comfy"
        await self._status(__event_emitter__, f"正在切换到 {'H3 带声音视频' if to == 'h3' else '生图'}模式…", done=False)
        ok, smsg = await self._switch(to, "manual")
        await self._status(__event_emitter__, ("已切换：" if ok else "未切换：") + smsg)
        if not ok:
            return f"[模式切换失败] {smsg}。请如实告诉用户。"
        if to == "h3":
            return f"[模式切换] spark-b 已处于 H3 模式（{smsg}）：现在生成的视频带声音（480p），生图和无声视频暂停；H3 空闲 10 分钟后会自动切回生图模式，也可以随时说“切回生图模式”。"
        return f"[模式切换] spark-b 已回到生图模式（{smsg}）：生图、改图和无声视频（Wan 720p）都可用。"

    async def fetch_video(
        self,
        job_id: str = "",
        __user__: dict = None,
        __metadata__: dict = None,
        __request__=None,
        __event_emitter__=None,
    ) -> str:
        """
        查询并取回 submit_video 提交的视频；完成了就在对话里直接播放。用户说“取视频”、“视频好了吗”、“看看视频”时调用。
        :param job_id: 任务编号（如 wan-xxxx 或 h3-xxxx）；留空则取本对话最近提交的那个任务
        """
        v = self.valves
        jobs = self._load_jobs()
        chat_id = (__metadata__ or {}).get("chat_id")
        if not job_id:
            mine = [(r.get("t", 0), k) for k, r in jobs.items() if r.get("chat_id") == chat_id] or \
                   [(r.get("t", 0), k) for k, r in jobs.items() if r.get("user_id") == (__user__ or {}).get("id")]
            if not mine:
                return "[取视频] 本对话没有提交过视频任务。"
            job_id = max(mine)[1]
        job_id = job_id.strip()
        backend, _, pid = job_id.partition("-")
        port = {"wan": v.wan_port, "h3": v.h3_port}.get(backend)
        if not port or not pid:
            return f"[取视频] 任务编号格式不对：{job_id}"
        rec = jobs.get(job_id, {})
        if rec.get("file_url"):
            self._mark_shown(job_id, (__metadata__ or {}).get("message_id"))
            return f"[取视频] 任务 {job_id} 之前已取回。" + self._player_note(rec["file_url"])
        elapsed = int(time.time() - rec["t"]) if rec.get("t") else None
        timeout = aiohttp.ClientTimeout(total=300)
        data, media, gen_s = None, None, rec.get("gen_seconds") or 0
        async with aiohttp.ClientSession(timeout=timeout, trust_env=False) as s:
            try:
                _, hist = await self._get(s, port, f"/history/{pid}")
            except Exception:
                hist = None
            if hist is None and backend == "h3":
                # H3 already stopped (auto-return / manual switch): the mediactl-api kept the finished video
                try:
                    async with s.get(v.mode_api + f"/h3/output/{pid}") as r:
                        if r.status == 200:
                            data = await r.read()
                            media = {"filename": f"{pid}.mp4"}
                except Exception:
                    data = None
            if hist is None and data is None:
                mode, msg = await self._mode(s)
                return f"[取视频] {backend} 服务连不上（spark-b 当前模式 {mode}：{msg}）。如果 B 在任务完成前切换过模式，这个任务已经丢失，需要重新提交。"
            if data is None and pid not in hist:
                _, q = await self._get(s, port, "/queue")
                running = [x[1] for x in q.get("queue_running", [])]
                pending = [x[1] for x in q.get("queue_pending", [])]
                est = v.wan_seconds if backend == "wan" else v.h3_seconds
                if pid in running:
                    left = max(30, est - (elapsed or 0))
                    return f"[取视频] 任务 {job_id} 正在生成（已过 {elapsed or '?'} 秒），预计还要约 {left // 60 + 1} 分钟。请告诉用户稍后再说“取视频”。"
                if pid in pending:
                    pos = pending.index(pid) + 1
                    return f"[取视频] 任务 {job_id} 在排队，前面还有 {pos - 1 + len(running)} 个任务。请告诉用户稍后再来取。"
                return f"[取视频] {backend} 服务里找不到任务 {job_id}（可能 B 重启或切换过模式）。需要重新提交。"
            if data is None:
                h = hist[pid]
                st = h.get("status", {})
                if st.get("status_str") != "success":
                    err = [m[1] for m in st.get("messages", []) if m[0] == "execution_error"]
                    e = err[0] if err else st
                    return f"[取视频] 任务 {job_id} 失败：{(e.get('exception_message') if isinstance(e, dict) else str(e))[:300]}"
                ts = {m[0]: m[1]["timestamp"] for m in st.get("messages", [])}
                gen_s = (ts.get("execution_success", 0) - ts.get("execution_start", 0)) / 1000
                for out in (h.get("outputs") or {}).values():
                    for key in ("images", "videos", "gifs"):
                        for it in out.get(key, []) or []:
                            if str(it.get("filename", "")).lower().endswith((".mp4", ".webm", ".mov")):
                                media = it
                if not media:
                    return f"[取视频] 任务 {job_id} 完成了，但没找到视频文件（outputs: {json.dumps(h.get('outputs'), ensure_ascii=False)[:200]}）"
                await self._status(__event_emitter__, "正在取回视频…", done=False)
                from urllib.parse import urlencode

                q = urlencode({"filename": media["filename"], "subfolder": media.get("subfolder", ""), "type": media.get("type", "output")})
                async with s.get(self._url(port, f"/view?{q}")) as r:
                    data = await r.read()

        url = None
        if __request__ is not None and __user__:
            from fastapi import UploadFile

            from open_webui.models.chats import Chats
            from open_webui.models.users import Users
            from open_webui.routers.files import upload_file_handler

            user = await Users.get_user_by_id(__user__["id"])
            ext = os.path.splitext(media["filename"])[1] or ".mp4"
            f = UploadFile(file=io.BytesIO(data), filename=f"{job_id}{ext}", headers={"content-type": "video/mp4" if ext == ".mp4" else "video/webm"})
            item = await upload_file_handler(__request__, file=f, metadata={"chat_id": chat_id, "message_id": (__metadata__ or {}).get("message_id")},
                                             process=False, user=user)
            if chat_id and (__metadata__ or {}).get("message_id"):
                try:
                    await Chats.insert_chat_files(chat_id=chat_id, message_id=__metadata__["message_id"], file_ids=[item.id], user_id=user.id)
                except Exception:
                    pass
            url = f"/api/v1/files/{item.id}/content"
            rec.update({"file_url": url, "gen_seconds": gen_s})
            self._save_job(job_id, rec)
            self._mark_shown(job_id, (__metadata__ or {}).get("message_id"))
        await self._status(__event_emitter__, f"视频已取回（生成用时 {gen_s:.0f} 秒，{len(data) // 1024} KB）")
        back = ""
        if backend == "h3" and rec.get("auto_switched"):
            asyncio.create_task(self._return_after_fetch())  # B goes back to image generation in the background
            back = "B 正在自动切回生图模式（约 1 分钟）。"
        return (f"[取视频] 任务 {job_id} 已完成：{rec.get('desc', '')}，生成用时 {gen_s:.0f} 秒，文件 {len(data) // 1024} KB。{back}"
                + (self._player_note(url) if url else "视频文件没能存进对话，请如实告诉用户。"))

    @staticmethod
    def _player_note(url):
        # the chat renderer shows a player only for a block-level <video> (tag alone on its line, the address inside)
        return ("请在回复里原样写出下面四行（各占一行，前后各空一行，不要改动、不要放进代码块）：前三行会显示成视频播放器，最后一行是下载链接。\n\n"
                f"<video>\n{url}\n</video>\n[下载视频]({url})\n")

    def _mark_shown(self, job_id, message_id):
        """Remember which reply should show this video (the tool_tag_cleanup outlet adds the player if the model forgot)."""
        if not message_id:
            return
        rec = self._load_jobs().get(job_id)
        if rec is not None and message_id not in (rec.get("shown_in") or []):
            rec["shown_in"] = ((rec.get("shown_in") or []) + [message_id])[-5:]
            self._save_job(job_id, rec)
