"""
Sub Agent 工具的 MCP 版本（run_sub_agent / run_parallel_sub_agents）。

Open WebUI 里的 sub_agent 工具（owui_tools/sub_agent.py，约 350 KB）直接调用 Open WebUI 的
内部聊天管线和工具注册表，无法脱离 Open WebUI 运行；这里保留其对外接口（函数名、参数、说明、
阀门 MAX_ITERATIONS / EXCLUDED_TOOL_IDS / MAX_PARALLEL_AGENTS），内部改为直接请求 vLLM 的
OpenAI 兼容接口，并把本服务里其它工具作为子 Agent 可用的函数。
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from typing import Any

import aiohttp

from luna_tools import registry as reg_mod

VALVES = {
    "MAX_ITERATIONS": 30,
    "EXCLUDED_TOOL_IDS": "sub_agent,browser_window,video_gen,image_gen",
    "MAX_PARALLEL_AGENTS": 2,
    "LARGE_TOOL_RESULT_THRESHOLD_TOKENS": 6000,
}

LLM_BASE = os.environ.get("LUNA_LLM_BASE", "http://host.docker.internal:8000/v1").rstrip("/")
LLM_KEY = os.environ.get("LUNA_LLM_KEY", "local-vllm")
LLM_MODEL = os.environ.get("LUNA_LLM_MODEL", "")

SYSTEM = ("你是一个子 Agent，独立完成交给你的任务。可以调用提供的工具；完成后用中文给出简明、完整的结果报告，"
          "包含关键事实、数据和结论，不要省略细节。如果无法完成，说明原因。")


async def _model_name(s: aiohttp.ClientSession) -> str:
    if LLM_MODEL:
        return LLM_MODEL
    async with s.get(f"{LLM_BASE}/models", headers={"Authorization": f"Bearer {LLM_KEY}"}) as r:
        j = await r.json(content_type=None)
    return j["data"][0]["id"]


def _tools_for_sub_agent(registry: reg_mod.Registry) -> list[dict[str, Any]]:
    excluded = {x.strip() for x in VALVES["EXCLUDED_TOOL_IDS"].split(",") if x.strip()}
    return [sp.openai_schema() for sp in registry.specs.values() if sp.tool_id not in excluded]


async def run_one(registry: reg_mod.Registry, description: str, prompt: str, ctx, meta: dict[str, Any], status) -> str:
    tools = _tools_for_sub_agent(registry)
    messages = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": prompt}]
    calls_log: list[str] = []
    t0 = time.time()
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=1800), trust_env=False) as s:
        try:
            model = await _model_name(s)
        except Exception as e:
            return f"[子 Agent 未运行] 连不上语言模型接口 {LLM_BASE}（{type(e).__name__}）。"
        for it in range(VALVES["MAX_ITERATIONS"]):
            await status(f"{description}：第 {it + 1} 轮")
            body = {"model": model, "messages": messages, "tools": tools, "tool_choice": "auto", "stream": False,
                    "temperature": 0.6, "max_tokens": 6000}
            async with s.post(f"{LLM_BASE}/chat/completions", json=body, headers={"Authorization": f"Bearer {LLM_KEY}"}) as r:
                j = await r.json(content_type=None)
            if "choices" not in j:
                return f"[子 Agent 出错] 模型接口返回异常：{json.dumps(j, ensure_ascii=False)[:300]}"
            msg = j["choices"][0]["message"]
            tcs = msg.get("tool_calls") or []
            messages.append({"role": "assistant", "content": msg.get("content") or "", "tool_calls": tcs} if tcs
                            else {"role": "assistant", "content": msg.get("content") or ""})
            if not tcs:
                final = (msg.get("content") or "").strip()
                head = f"[子 Agent 完成] {description}（{it + 1} 轮，{time.time() - t0:.0f} 秒；工具调用：{'；'.join(calls_log) or '无'}）\n\n"
                return head + final
            for tc in tcs:
                fn = tc.get("function") or {}
                name = fn.get("name") or ""
                try:
                    args = json.loads(fn.get("arguments") or "{}")
                except Exception:
                    args = {}
                calls_log.append(f"{name}({', '.join(f'{k}={str(v)[:30]!r}' for k, v in args.items())})")
                await status(f"{description}：调用 {name}")
                if name in registry.specs:
                    res = await registry.dispatch(name, args, ctx, meta)
                    text = "\n".join(c.text for c in res.content if getattr(c, "type", "") == "text")
                else:
                    text = f"[未知工具 {name}]"
                limit = VALVES["LARGE_TOOL_RESULT_THRESHOLD_TOKENS"] * 3
                if len(text) > limit:
                    text = text[:limit] + f"\n…（结果过长，已截断 {len(text) - limit} 字）"
                messages.append({"role": "tool", "tool_call_id": tc.get("id") or name, "name": name, "content": text})
    return f"[子 Agent 未完成] {description}：达到最大轮数 {VALVES['MAX_ITERATIONS']}。工具调用：{'；'.join(calls_log)}"


async def run_parallel(registry: reg_mod.Registry, tasks: list[dict[str, Any]], ctx, meta, status) -> str:
    sem = asyncio.Semaphore(VALVES["MAX_PARALLEL_AGENTS"])

    async def one(i, t):
        async with sem:
            return await run_one(registry, t.get("description") or f"任务 {i + 1}", t.get("prompt") or "", ctx, meta, status)

    results = await asyncio.gather(*(one(i, t) for i, t in enumerate(tasks)), return_exceptions=True)
    out = []
    for i, r in enumerate(results):
        out.append(f"===== 任务 {i + 1} =====\n" + (f"[出错] {r!r}" if isinstance(r, Exception) else str(r)))
    return "\n\n".join(out)
