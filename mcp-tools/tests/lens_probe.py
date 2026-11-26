"""探路：在 spark-b 浏览器里用 Google Lens 以图搜图（容器里跑）。python tests/lens_probe.py <图片文件>"""
import asyncio
import base64
import json
import sys

from playwright.async_api import async_playwright

from luna_tools import browser_read as B

UPLOAD_JS = """async ([b64, mime]) => {
  const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const f = new File([u], 'image.jpg', {type: mime});
  const fm = document.createElement('form');
  fm.method = 'POST'; fm.enctype = 'multipart/form-data';
  fm.action = 'https://lens.google.com/v3/upload?hl=zh-CN&re=df&st=' + Date.now() + '&ep=gsbubb';
  const inp = document.createElement('input'); inp.type = 'file'; inp.name = 'encoded_image';
  const dt = new DataTransfer(); dt.items.add(f); inp.files = dt.files;
  fm.appendChild(inp); document.body.appendChild(fm);
  setTimeout(() => fm.submit(), 50);
  return 'submitted ' + f.size;
}"""


async def main(path: str) -> None:
    async with async_playwright() as pw:
        browser, ctx = await B._context(pw)
        if path.startswith("shot:"):  # 从网页上截一张图当测试图
            p0 = await ctx.new_page()
            await p0.goto(path[5:], wait_until="domcontentloaded", timeout=30000)
            await p0.wait_for_timeout(2000)
            data = await p0.locator(".infobox img, figure img").first.screenshot(type="jpeg")
            await p0.close()
            print("test image bytes:", len(data))
        else:
            data = open(path, "rb").read()
        print("contexts:", len(browser.contexts))
        page = await ctx.new_page()
        await page.goto("https://www.google.com/?hl=zh-CN", wait_until="domcontentloaded", timeout=30000)
        await page.wait_for_timeout(2500)
        print("landing:", page.url, await page.title())
        print("inputs:", await page.evaluate("() => [...document.querySelectorAll('input')].map(i => i.type + ':' + (i.name||''))"))
        r = await page.evaluate(UPLOAD_JS, [base64.b64encode(data).decode(), "image/jpeg"])
        print("upload:", r)
        for _ in range(20):
            await page.wait_for_timeout(1000)
            if "/search" in page.url or "sorry" in page.url or "lens" in page.url:
                break
        await page.wait_for_timeout(3000)
        print("result url:", page.url[:300])
        txt = await page.evaluate("() => document.body.innerText.slice(0, 700)")
        print("text:", txt)
        ITEMS_JS = r"""() => {
          const seen = new Set(), out = [];
          for (const a of document.querySelectorAll('a[href]')) {
            const h = a.getAttribute('href') || '';
            if (!(h.startsWith('/goto?') || (/^https?:/.test(h) && !/\.google\./.test(new URL(h).hostname)))) continue;
            const lines = a.innerText.split('\n').map(x => x.trim()).filter(Boolean);
            if (!lines.length || seen.has(h)) continue;
            seen.add(h);
            const img = a.querySelector('img');
            out.push({href: new URL(h, location.href).href, lines: lines.slice(0, 3), thumb: img ? (img.src || '').slice(0, 60) : ''});
          }
          const tabs = {};
          for (const a of document.querySelectorAll('a[href]')) { const t = a.innerText.trim(); if (/^(完全匹配|外观匹配|全部)$/.test(t)) tabs[t] = a.href; }
          return {items: out, tabs};
        }"""
        res = await page.evaluate(ITEMS_JS)
        print("tabs:", list(res["tabs"]))
        for it in res["items"][:12]:
            print(" -", it["lines"], it["href"][:60], it["thumb"][:30])
        # 解开 /goto 跳转
        it = next((x for x in res["items"] if "/goto?" in x["href"]), None)
        if it:
            r = await ctx.request.get(it["href"], max_redirects=0)
            print("goto ->", r.status, r.headers.get("location", "")[:150])
        if "完全匹配" in res["tabs"]:
            await page.goto(res["tabs"]["完全匹配"], wait_until="domcontentloaded")
            await page.wait_for_timeout(2500)
            ex = await page.evaluate(ITEMS_JS)
            print("exact url:", page.url[-80:])
            for it in ex["items"][:10]:
                print(" =", it["lines"], it["href"][:60])
        await page.screenshot(path="/tmp/lens.png")
        await ctx.close()


asyncio.run(main(sys.argv[1]))
