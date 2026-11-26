// node --test tests/unit/pageRescue.test.ts （npm run test:unit）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyRescued, failedUrls, fitSearchResult } from '../../src/main/pageRescueCore.ts'
import { parseSearchResult } from '../../src/shared/searchParse.ts'

const ws = `[联网搜索·网页] 「q」共 4 条结果，已抓取其中 1 个网页正文：
结果来自：Google 4 条

【1】Reddit post
https://www.reddit.com/r/x
引擎：Google
摘要：a
（抓取失败：网页没有可读正文（需要浏览器执行 JS 或登录））

【2】Gone
https://a.com/404
引擎：Google
摘要：b
（抓取失败：HTTP 404）

【3】OK
https://b.com/
引擎：Google
摘要：c
正文：fine

【4】Zhihu
https://zhuanlan.zhihu.com/p/1
引擎：Google
摘要：d
（抓取失败：HTTP 403）

[Serper 余额 100 次 · 本月已用 5 次]`

test('failedUrls：只挑值得用浏览器再试的（403、要 JS），404 不试', () => {
  assert.deepEqual(failedUrls('web_search', ws), ['https://www.reddit.com/r/x', 'https://zhuanlan.zhihu.com/p/1'])
  assert.deepEqual(failedUrls('web_search', ws, 1), ['https://www.reddit.com/r/x'])
  assert.deepEqual(failedUrls('run_code', ws), [])
})

test('applyRescued（web_search）：补读的正文写回、计数更新、额度行保留、解析得出', () => {
  const got = new Map([['https://zhuanlan.zhihu.com/p/1', { title: '知乎', text: '正文内容'.repeat(10) }]])
  const out = applyRescued('web_search', ws, got, 20)
  assert.match(out, /已抓取其中 2 个网页正文（其中 1 个是 Venus 用浏览器补读的）/)
  assert.match(out, /正文：〔Venus 浏览器读取〕正文内容正文内容正文内容正文内容正文内容…（全文 40 字，已截断）/)
  assert.match(out, /（抓取失败：网页没有可读正文/)
  assert.match(out, /\[Serper 余额 100 次 · 本月已用 5 次\]$/)
  const p = parseSearchResult('web_search', out)
  assert.ok(p)
  assert.equal(p.items[3].page, 'ok')
  assert.equal(p.items[3].viaBrowser, true)
  assert.equal(p.items[3].pageChars, 40)
  assert.equal(p.items[0].page, 'fail')
  assert.equal(p.credit?.balance, 100)
  assert.equal(applyRescued('web_search', ws, new Map(), 20), ws)
})

test('applyRescued（fetch_pages）', () => {
  const fp = `[抓取 2 个网页]

【1】https://www.reddit.com/r/x
抓取失败：HTTP 403

【2】Example
https://example.com/
text`
  assert.deepEqual(failedUrls('fetch_pages', fp), ['https://www.reddit.com/r/x'])
  const out = applyRescued('fetch_pages', fp, new Map([['https://www.reddit.com/r/x', { title: 'Reddit 帖子', text: 'hello reddit' }]]), 4000)
  const p = parseSearchResult('fetch_pages', out)
  assert.ok(p)
  assert.equal(p.items[0].title, 'Reddit 帖子')
  assert.equal(p.items[0].url, 'https://www.reddit.com/r/x')
  assert.equal(p.items[0].viaBrowser, true)
  assert.equal(p.pagesRead, 2)
})

test('fitSearchResult：超长时压短每篇正文，所有条目和额度行都保留', () => {
  const blocks: string[] = []
  for (let i = 1; i <= 40; i++) {
    const page = i <= 20 ? `\n正文：${'字'.repeat(4000)}` : ''
    blocks.push(`\n【${i}】标题 ${i}\nhttps://e.com/${i}\n引擎：Google\n摘要：摘要 ${i}${page}`)
  }
  const t = `[联网搜索·网页] 2 组关键词，合并去重后 40 条结果，已抓取其中 20 个网页正文：\n结果来自：Google 40 条\n${blocks.join('\n')}\n\n[Serper 余额 9 次 · 本月已用 1 次]`
  assert.ok(t.length > 80_000)
  const out = fitSearchResult('web_search', t, 30_000)
  assert.ok(out.length <= 31_000, String(out.length))
  const p = parseSearchResult('web_search', out)
  assert.ok(p)
  assert.equal(p.items.length, 40)
  assert.equal(p.pagesRead, 20)
  assert.equal(p.items[0].pageChars, 4000)
  assert.equal(p.credit?.balance, 9)
  assert.equal(fitSearchResult('web_search', 'short', 30_000), 'short')
})

test('YouTube：读到正文的也交给 Venus 重读，字幕给得更多', () => {
  const ws = `[联网搜索·网页] 「q」共 2 条结果，已抓取其中 1 个网页正文：
结果来自：Google 2 条

【1】EXL3 Explained - YouTube
https://www.youtube.com/watch?v=ROHgM8uV_8M
引擎：Google
摘要：a
正文：Before you continue to YouTube 关于 新闻 版权

【2】Other
https://b.com/
引擎：Google
摘要：b
正文：fine`
  assert.deepEqual(failedUrls('web_search', ws), ['https://www.youtube.com/watch?v=ROHgM8uV_8M'])
  const long = '字幕'.repeat(6000)
  const out = applyRescued('web_search', ws, new Map([['https://www.youtube.com/watch?v=ROHgM8uV_8M', { title: 'EXL3 - YouTube', text: long, limit: 30000 }]]), 2500)
  assert.match(out, /正文：〔Venus 浏览器读取〕字幕字幕/)
  assert.doesNotMatch(out, /Before you continue/)
  assert.doesNotMatch(out, /已截断/)
  assert.match(out, /正文：fine$/)
  const fp = `[抓取 1 个网页]

【1】YouTube
https://youtu.be/abc
some shell text`
  assert.deepEqual(failedUrls('fetch_pages', fp), ['https://youtu.be/abc'])
  const out2 = applyRescued('fetch_pages', fp, new Map([['https://youtu.be/abc', { title: '视频 - YouTube', text: 'YouTube 视频：视频\n字幕全文：hello' }]]), 4000)
  assert.match(out2, /【1】视频 - YouTube\nhttps:\/\/youtu\.be\/abc\n〔Venus 浏览器读取〕YouTube 视频：视频/)
})

test('isBlocked / isPaywalled：验证页、登录墙、付费墙', async () => {
  const { isBlocked, isPaywalled } = await import('../../src/main/pageBlock.ts')
  assert.equal(isBlocked('www.quora.com Performing security verification This website uses a security service to protect against malicious bots. This page is displayed while the website verifies you are not a bot. Ray ID: a5d6 Performance and Security by Cloudflare Privacy'), true)
  assert.equal(isBlocked('Bloomberg Need help? Contact us We\'ve detected unusual activity from your computer network. To continue, please click the box below to let us know you\'re not a robot. ' + 'x'.repeat(300)), true)
  assert.equal(isBlocked('Never miss a post from cgmagonline. Sign up for Instagram to stay in the loop. By continuing, you agree to Instagram\'s Terms of Use and Privacy Policy. ' + 'y'.repeat(300)), true)
  assert.equal(isBlocked('My NVIDIA DGX Spark. ' + '正文内容。'.repeat(400)), false)
  assert.equal(isBlocked('Hacker News new | past | comments | ask | show | jobs | submit login ' + 'comment text '.repeat(400)), false)
  assert.equal(isPaywalled('Three Billionaires Walk Into a Fried Chicken Restaurant ... Already a subscriber? Log in'), true)
  assert.equal(isPaywalled('Normal article text with no wall.'), false)
})

test('isPaywalled：纽约时报的预览、华尔街日报的短页', async () => {
  const { isPaywalled } = await import('../../src/main/pageBlock.ts')
  assert.equal(isPaywalled('ADVERTISEMENT SKIP ADVERTISEMENT You have a preview view of this article while we are checking your access.'), true)
  assert.equal(isPaywalled('By Yang Jie April 17, 2025 ... Continue reading with a WSJ subscription. ' + 'a'.repeat(800)), true)
  assert.equal(isPaywalled('A long open article that mentions subscription models. ' + 'b'.repeat(6000)), false)
})

test('被拦（验证页 / 登录墙）：失败原因后面接上让用户去登录或过验证的提示，不算读到', async () => {
  const { blockKind, blockedHint } = await import('../../src/main/pageBlock.ts')
  assert.equal(blockKind('www.quora.com Performing security verification. This website uses a security service.'), 'verify')
  assert.equal(blockKind('Never miss a post. Sign up for Instagram to stay in the loop.'), 'login')
  assert.equal(blockKind('x'), 'empty')
  const ws = `[联网搜索·网页] 「q」共 1 条结果，已抓取其中 0 个网页正文：

【1】Quora
https://www.quora.com/q
引擎：Google
摘要：a
（抓取失败：HTTP 403）`
  const out = applyRescued('web_search', ws, new Map([['https://www.quora.com/q', { title: '', text: '', blocked: blockedHint('verify') }]]), 2500)
  assert.match(out, /（抓取失败：HTTP 403；Venus 浏览器打开也被拦在了真人验证页。请告诉用户：在 Venus 右侧浏览器打开这个网址/)
  assert.match(out, /已抓取其中 0 个网页正文：/)
  const p = parseSearchResult('web_search', out)
  assert.equal(p?.items[0].page, 'fail')
  const fp = `[抓取 1 个网页]

【1】https://www.instagram.com/p/x/
抓取失败：网页没有可读正文（需要浏览器执行 JS 或登录）`
  const out2 = applyRescued('fetch_pages', fp, new Map([['https://www.instagram.com/p/x/', { title: '', text: '', blocked: blockedHint('login') }]]), 4000)
  assert.match(out2, /抓取失败：网页没有可读正文（需要浏览器执行 JS 或登录）；Venus 浏览器打开也只看到登录页/)
})
