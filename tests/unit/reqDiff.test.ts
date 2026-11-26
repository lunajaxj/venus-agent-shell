import { test } from 'node:test'
import assert from 'node:assert/strict'
import { annotate, diffJson, diffRecords, formatDiff, parseBody, parseQuery, parseSpec, shapeOf, tagString } from '../../src/main/reqDiff.ts'

test('parseSpec：关键字 + method / status / 序号 / api:', () => {
  assert.deepEqual(parseSpec('oauth/adver method=GET status=200 #2'), { keyword: 'oauth/adver', method: 'GET', status: 200, nth: 2 })
  assert.deepEqual(parseSpec('store-dashboard POST'), { keyword: 'store-dashboard', method: 'POST' })
  assert.deepEqual(parseSpec('api:get_order'), { keyword: '', api: 'get_order' })
  assert.deepEqual(parseSpec('api:api_get_order'), { keyword: '', api: 'get_order' })
})

test('类型标注：时间戳 / hash / jwt / base64 / 占位符', () => {
  assert.match(tagString('1761417600000'), /^毫秒时间戳 2025-10-25/)
  assert.match(tagString('1761417600'), /^秒时间戳/)
  assert.match(tagString('d41d8cd98f00b204e9800998ecf8427e'), /md5/)
  assert.match(tagString('a'.repeat(40)), /sha1/)
  assert.match(tagString('0'.repeat(64)), /sha256/)
  assert.equal(tagString('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'), 'JWT')
  assert.match(tagString('QUJDREVGR0hJSktMTU5PUA=='), /base64/)
  assert.equal(tagString('{{cookie:erp.example-erp.com:sid}}'), '凭据占位符')
  assert.match(annotate(1761417600000), /毫秒时间戳/)
  assert.equal(annotate(true), 'bool true')
  assert.equal(annotate([1, 2]), 'array[2]')
})

test('diffRecords：只在一边 / 不同 / 一致，键不分大小写，可打码', () => {
  const r = diffRecords({ 'Content-Type': 'application/json', 'X-Sign': 'abc', Accept: '*/*' }, { 'content-type': 'application/json', 'X-Sign': 'def', 'X-Ts': '1761417600000' }, (k, v) => (k === 'x-sign' ? `{{header:1:${k}}}` : v))
  assert.equal(r.same, 1)
  assert.equal(r.lines.length, 3)
  assert.ok(r.lines.some((l) => l.startsWith('  - accept: 只在 A')))
  assert.ok(r.lines.some((l) => l.startsWith('  + x-ts: 只在 B') && l.includes('毫秒时间戳')))
  assert.ok(r.lines.some((l) => l.startsWith('  ≠ x-sign') && l.includes('凭据占位符')))
})

test('diffJson 与 shapeOf：按键逐项、数组按下标、结构对比只看类型', () => {
  const a = { code: 0, data: { list: [{ id: 1, name: 'a' }], total: 1 }, ts: 1761417600000 }
  const b = { code: 1, data: { list: [{ id: 2, name: 'b', extra: true }], total: 2 }, msg: 'no permission' }
  const d = diffJson(a, b)
  assert.ok(d.lines.some((l) => l.startsWith('  ≠ $.code')))
  assert.ok(d.lines.some((l) => l.startsWith('  + $.data.list[0].extra')))
  assert.ok(d.lines.some((l) => l.startsWith('  - $.ts')))
  assert.ok(d.lines.some((l) => l.startsWith('  + $.msg')))
  const s = diffJson(shapeOf(a), shapeOf(b))
  // 结构层面：id / name / code 的类型一样，不算不同；extra / ts / msg 是字段集合差异
  assert.ok(!s.lines.some((l) => l.includes('$.code')))
  assert.ok(s.lines.some((l) => l.includes('$.data.list[0].extra')))
  assert.equal(s.lines.length, 3)
})

test('parseQuery / parseBody', () => {
  assert.deepEqual(parseQuery('https://x/a?b=1&c=%E4%B8%AD&d=a+b'), { b: '1', c: '中', d: 'a b' })
  assert.equal(parseBody('{"a":1}').kind, 'json')
  assert.equal(parseBody('a=1&b=2').kind, 'form')
  assert.deepEqual(parseBody('a=1&b=2').value, { a: '1', b: '2' })
  assert.equal(parseBody('hello world').kind, 'text')
  assert.equal(parseBody(undefined).kind, 'none')
})

test('formatDiff：整份报告包含各区块', () => {
  const A = { label: 'A', method: 'GET', url: 'https://x/api?page=1&sign=aaa', status: 200, reqHeaders: { Cookie: 'c' }, body: '{"code":0,"data":[1]}', mime: 'application/json' }
  const B = { label: 'B', method: 'GET', url: 'https://x/api?page=2&sign=bbb', status: 403, reqHeaders: { Cookie: 'c' }, body: '{"code":1,"msg":"暂无操作权限"}', mime: 'application/json' }
  const t = formatDiff(A, B)
  assert.ok(t.includes('≠ 状态码：A 200 / B 403'))
  assert.ok(t.includes('【query】（2 处不同'))
  assert.ok(t.includes('【请求头】：一致（1 项）'))
  assert.ok(t.includes('【响应体结构】'))
  assert.ok(t.includes('$.msg'))
})
