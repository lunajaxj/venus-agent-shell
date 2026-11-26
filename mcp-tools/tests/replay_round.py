"""把某个手机会话截到第 N 条消息，按当时的方式重发给模型，看模型返回了什么（finish_reason、内容、工具调用）。
用法（容器里）：python tests/replay_round.py <会话id> <保留前几条消息> [thinking 0/1] [notools]"""
import asyncio
import json
import sys

import aiohttp

from luna_tools import mobile as M


async def main(sid: str, keep: int, thinking: bool) -> None:
    s = M.load("admin", sid)
    msgs = s["messages"][:keep]
    async with aiohttp.ClientSession(trust_env=False) as http:
        model = await M._served_model(http)
        api = M._api_messages({"messages": msgs}, "admin")
        if NOTOOLS:
            api.append({"role": "user", "content": "（系统：这次回答已经搜了 4 轮，不能再搜了。现在就根据上面已经拿到的资料回答用户：先给结论，查到的写清来源，没查到或不确定的直说没查到，不要编。）"})
        print("messages:", len(api), "chars:", sum(len(json.dumps(m, ensure_ascii=False)) for m in api))
        body = {"model": model, "messages": api, **({} if NOTOOLS else {"tools": M.TOOLS}), "stream": True, "max_tokens": 8000, "temperature": 0.6,
                "chat_template_kwargs": {"enable_thinking": thinking, "clear_thinking": True, "reasoning_effort": "low"}}
        content, reasoning, tools, finish, usage = "", "", [], None, None
        async with http.post(M.LLM_URL + "/chat/completions", json={**body, "stream_options": {"include_usage": True}},
                             headers={"Authorization": f"Bearer {M.LLM_KEY}"}) as r:
            print("status", r.status)
            async for raw in r.content:
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:") or line == "data: [DONE]":
                    continue
                j = json.loads(line[5:])
                usage = j.get("usage") or usage
                for ch in j.get("choices") or []:
                    d = ch.get("delta") or {}
                    content += d.get("content") or ""
                    reasoning += d.get("reasoning_content") or ""
                    tools += d.get("tool_calls") or []
                    finish = ch.get("finish_reason") or finish
        print("finish:", finish, "usage:", usage)
        print("reasoning tail:", reasoning[-400:])
        print("content:", repr(content[:600]))
        print("tool deltas:", json.dumps(tools, ensure_ascii=False)[:600])


NOTOOLS = len(sys.argv) > 4 and sys.argv[4] == "notools"
asyncio.run(main(sys.argv[1], int(sys.argv[2]), len(sys.argv) < 4 or sys.argv[3] == "1"))
