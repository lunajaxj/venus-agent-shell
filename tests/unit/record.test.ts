import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CAPTURE_JS, REC_PREFIX, describeStep, isApiRequest, parseEvent, toHttpSequence, toPlaywright, type Recording } from '../../src/main/recordCore.ts'

const rec: Recording = {
  name: '20261026-120000',
  startedAt: 1761451200000,
  stoppedAt: 1761451260000,
  startUrl: 'https://erp.example-erp.com/erp/home',
  steps: [
    { t: 'start', url: 'https://erp.example-erp.com/erp/home', at: 1 },
    { t: 'click', sel: 'li.el-menu-item:nth-of-type(3)', text: '广告', tag: 'li', url: 'https://erp.example-erp.com/erp/home', at: 2 },
    { t: 'nav', url: 'https://ads.example-erp.com/amazon/store-dashboard', at: 3 },
    { t: 'input', sel: 'input[placeholder="搜索"]', value: 'abc', tag: 'input', type: 'text', url: 'x', at: 4 },
    { t: 'input', sel: '#pwd', value: '{{secret:password}}', tag: 'input', type: 'password', url: 'x', at: 5 },
    { t: 'key', key: 'Enter', sel: 'input[placeholder="搜索"]', url: 'x', at: 6 }
  ],
  requests: [
    { method: 'GET', url: 'https://ads.example-erp.com/api/list?page=1', status: 200, mime: 'application/json', type: 'XHR', time: 10, headers: { 'auth-token': '{{header:1.1:auth-token}}', Accept: 'application/json', Host: 'ads.example-erp.com' } },
    { method: 'OPTIONS', url: 'https://ads.example-erp.com/api/list?page=1', status: 204, type: 'XHR', time: 9 },
    { method: 'GET', url: 'https://ads.example-erp.com/static/app.js', status: 200, mime: 'application/javascript', type: 'Script', time: 8 },
    { method: 'POST', url: 'https://ads.example-erp.com/api/save', status: 200, mime: 'application/json', type: 'Fetch', time: 11, headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' }
  ]
}

test('parseEvent：只认带前缀的合法 JSON', () => {
  assert.deepEqual(parseEvent(REC_PREFIX + '{"t":"click","sel":"#a","url":"u","at":1}'), { t: 'click', sel: '#a', url: 'u', at: 1 })
  assert.equal(parseEvent('hello'), null)
  assert.equal(parseEvent(REC_PREFIX + '{bad'), null)
  assert.ok(CAPTURE_JS.includes(REC_PREFIX))
  assert.ok(CAPTURE_JS.includes("el.type === 'password'"))
})

test('isApiRequest：跳过 OPTIONS 和静态资源', () => {
  assert.ok(isApiRequest(rec.requests[0]))
  assert.ok(!isApiRequest(rec.requests[1]))
  assert.ok(!isApiRequest(rec.requests[2]))
  assert.ok(isApiRequest(rec.requests[3]))
})

test('toPlaywright：goto / click / fill / press，密码也只出现占位符', () => {
  const s = toPlaywright(rec)
  assert.ok(s.includes('await page.goto("https://erp.example-erp.com/erp/home");'))
  assert.ok(s.includes('await page.click("li.el-menu-item:nth-of-type(3)");  // 广告'))
  assert.ok(s.includes('await page.goto("https://ads.example-erp.com/amazon/store-dashboard");'))
  assert.ok(s.includes('await page.fill("input[placeholder=\\"搜索\\"]", "abc");'))
  assert.ok(s.includes('"{{secret:password}}"'))
  assert.ok(s.includes('await page.press("input[placeholder=\\"搜索\\"]", "Enter");'))
  assert.ok(!/[A-Za-z0-9]{32,}/.test(s), '脚本里不应出现长随机串')
})

test('toHttpSequence：按时间排好的接口请求，去掉 Host / Cookie 头，占位符保留，推断 body_type', () => {
  const seq = toHttpSequence(rec)
  assert.equal(seq.length, 2)
  assert.equal(seq[0].args.method, 'GET')
  assert.deepEqual(seq[0].args.headers, { 'auth-token': '{{header:1.1:auth-token}}', Accept: 'application/json' })
  assert.equal(seq[0].args.body_type, 'none')
  assert.equal(seq[1].args.body_type, 'json')
  assert.equal(seq[1].args.body, '{"a":1}')
})

test('describeStep', () => {
  assert.equal(describeStep(rec.steps[1]), '点击 li「广告」 li.el-menu-item:nth-of-type(3)')
  assert.equal(describeStep(rec.steps[5]), '按键 Enter @ input[placeholder="搜索"]')
})
