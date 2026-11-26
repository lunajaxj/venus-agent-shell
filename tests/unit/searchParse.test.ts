// node --test tests/unit/searchParse.test.ts （npm run test:unit）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { domainOf, parseSearchResult } from '../../src/shared/searchParse.ts'

const multi = `[联网搜索·网页] 2 组关键词，合并去重后 3 条结果，已抓取其中 2 个网页正文：
- 「exllamav3 EXL3 quantization」2 条
- 「RoCE GID index（重启后）」2 条
结果来自：Google 2 条、DuckDuckGo 1 条

【1】turboderp-org/exllamav3: An optimized quantization（Nov 12, 2026，2 组关键词都搜到）
https://github.com/turboderp-org/exllamav3
引擎：Google、Google CSE、DuckDuckGo
摘要：EXL3 quantization is a streamlined variant of QTIP.
正文：Installation · Supported models
ExLlamaV3 is an inference library…（全文 9120 字，已截断）

【2】Why RoCE and GID index 3 change to index 4?
https://forums.developer.nvidia.com/t/why/383362
引擎：Google
摘要：Currently, the only way…
（抓取失败：网页没有可读正文（需要浏览器执行 JS 或登录））

【3】GID index change cause training to stop
https://github.com/NVIDIA/nccl/issues/1333
引擎：DuckDuckGo
摘要：When training LLM…
正文：GID index change cause training to stop

[本月 Serper 额度已用 42 次]`

test('web_search 多组：关键词、引擎统计、每条引擎和正文状态、额度', () => {
  const p = parseSearchResult('web_search', multi)
  assert.ok(p)
  assert.equal(p.kind, 'search')
  assert.deepEqual(p.queries, [{ q: 'exllamav3 EXL3 quantization', n: 2 }, { q: 'RoCE GID index（重启后）', n: 2 }])
  assert.deepEqual(p.engineCounts, [['Google', 2], ['DuckDuckGo', 1]])
  assert.equal(p.serperUsed, 42)
  assert.equal(p.items.length, 3)
  assert.equal(p.items[0].title, 'turboderp-org/exllamav3: An optimized quantization')
  assert.equal(p.items[0].tags, 'Nov 12, 2026，2 组关键词都搜到')
  assert.deepEqual(p.items[0].engines, ['Google', 'Google CSE', 'DuckDuckGo'])
  assert.equal(p.items[0].page, 'ok')
  assert.equal(p.items[0].pageChars, 9120)
  assert.equal(p.items[1].page, 'fail')
  assert.match(p.items[1].pageError ?? '', /没有可读正文/)
  assert.equal(p.items[2].page, 'ok')
  assert.equal(p.pagesRead, 2)
})

test('web_search 单组、没抓正文、接口出错', () => {
  const t = `[联网搜索·新闻，一周内] 「Nvidia earnings」共 1 条结果：
（搜索接口出错，这次只用了免费引擎：Google（Serper） RuntimeError: HTTP 403 Not enough credits。请把这一点告诉用户）
结果来自：Bing 新闻 1 条

【1】Nvidia beats（2 days ago）
https://www.reuters.com/x
引擎：Bing 新闻
摘要：Revenue …`
  const p = parseSearchResult('web_search', t)
  assert.ok(p)
  assert.deepEqual(p.queries, [{ q: 'Nvidia earnings', n: 1 }])
  assert.match(p.apiError ?? '', /Not enough credits/)
  assert.equal(p.items[0].page, 'none')
  assert.equal(p.serperUsed, undefined)
})

test('fetch_pages：成功和失败', () => {
  const t = `[抓取 2 个网页]

【1】Example Domain
https://example.com/
This domain is for use in examples.

【2】https://www.reddit.com/r/x
抓取失败：HTTP 403`
  const p = parseSearchResult('fetch_pages', t)
  assert.ok(p)
  assert.equal(p.kind, 'fetch')
  assert.equal(p.items.length, 2)
  assert.equal(p.items[0].page, 'ok')
  assert.equal(p.items[1].page, 'fail')
  assert.equal(p.items[1].pageError, 'HTTP 403')
  assert.equal(p.pagesRead, 1)
})

test('认不出的文本返回 null', () => {
  assert.equal(parseSearchResult('web_search', '[联网搜索失败] 连不上 SearXNG'), null)
  assert.equal(parseSearchResult('run_code', '[联网搜索·网页] x'), null)
  assert.equal(domainOf('https://www.Reddit.com/r/x?a=1'), 'Reddit.com')
})

test('新额度行、额度提醒、浏览器补读标记', () => {
  const t = `[联网搜索·网页] 「x」共 1 条结果，已抓取其中 1 个网页正文：
（额度提醒：Serper 额度只剩 120 次。请在回答末尾用一句话提醒用户）
结果来自：Google 1 条

【1】A
https://a.com/1
引擎：Google
摘要：s
正文：〔Venus 浏览器读取〕hello world

[Serper 余额 120 次 · 2027-05-19 到期 · 本月已用 88 次]`
  const p = parseSearchResult('web_search', t)
  assert.ok(p)
  assert.deepEqual(p.credit, { balance: 120, expires: '2027-05-19', usedMonth: 88 })
  assert.equal(p.serperUsed, 88)
  assert.equal(p.creditWarn, 'Serper 额度只剩 120 次')
  assert.equal(p.items[0].viaBrowser, true)
  assert.equal(p.items[0].pageChars, 11)
})

test('image_search：图片、尺寸、来源网页、缩略图', () => {
  const t = `[图片搜索] 「DGX Spark」共 2 张（Google 图片）：

【1】NVIDIA DGX Spark
图片：https://x.com/a.jpg（697×389）
来源网页：https://marketplace.nvidia.com/p
缩略图：https://encrypted-tbn0.gstatic.com/images?q=tbn:1&s

【2】Spark 2
图片：https://y.com/b.png（尺寸未知）
来源网页：
缩略图：https://y.com/b.png

[Serper 余额 52347 次 · 2027-05-19 到期 · 本月已用 90 次]`
  const p = parseSearchResult('image_search', t)
  assert.ok(p)
  assert.equal(p.kind, 'image')
  assert.equal(p.imageSource, 'Google 图片')
  assert.equal(p.items.length, 2)
  assert.equal(p.items[0].image, 'https://x.com/a.jpg')
  assert.equal(p.items[0].size, '697×389')
  assert.equal(p.items[0].url, 'https://marketplace.nvidia.com/p')
  assert.equal(p.items[0].thumb, 'https://encrypted-tbn0.gstatic.com/images?q=tbn:1&s')
  assert.equal(p.items[1].url, 'https://y.com/b.png')
  assert.equal(p.credit?.balance, 52347)
  assert.equal(parseSearchResult('image_search', '[图片搜索] 「x」没有搜到图片。'), null)
})
