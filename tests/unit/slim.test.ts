// node --test tests/unit/slim.test.ts （Node 22.6+ 直接跑 .ts；npm run test:unit）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canonicalArgs, safeJsonArgs, slimOldArgs, slimOldResult } from '../../src/main/slim.ts'

const longCode = Array.from({ length: 200 }, (_, i) => `print("line ${i}: 这是一行很长的代码，里面有引号 \\" 和反斜杠 \\\\ 和换行")`).join('\n')
const runCode = JSON.stringify({ code: longCode, purpose: '生成报告', language: 'python' })

test('slimOldArgs：带长 code 的 run_code 调用瘦身后仍是合法 JSON，短字段保留', () => {
  const out = slimOldArgs(runCode)
  const v = JSON.parse(out) as Record<string, string>
  assert.equal(v.purpose, '生成报告')
  assert.equal(v.language, 'python')
  assert.match(v.code, /^「已省略，原 \d+ 字，开头：print\("line 0/)
  assert.ok(out.length < runCode.length / 4)
})

test('slimOldArgs：短参数原样返回', () => {
  const a = JSON.stringify({ path: 'D:\\x\\a.md', append: true })
  assert.equal(slimOldArgs(a), a)
})

test('slimOldArgs：本来就坏的 JSON 换成占位对象，而不是原样透传', () => {
  const broken = '{"code": "print(1)\\nprint(2'
  const out = slimOldArgs(broken)
  const v = JSON.parse(out) as { _omitted: string }
  assert.match(v._omitted, /参数已省略，原 \d+ 字/)
})

test('safeJsonArgs：合法的原样返回；截断的修到最后一个 }；修不了的换占位对象', () => {
  assert.equal(safeJsonArgs(runCode), runCode)
  const twoObj = '{"a":{"b":1}}garbage'
  assert.equal(safeJsonArgs(twoObj), '{"a":{"b":1}}')
  const broken = '{"code": "print(1)'
  const v = JSON.parse(safeJsonArgs(broken)) as { _omitted: string }
  assert.match(v._omitted, /不是合法 JSON/)
  JSON.parse(safeJsonArgs(''))
})

test('slimOldResult：长结果换成一行摘要，短结果不动', () => {
  const t = 'x'.repeat(5000)
  const s = slimOldResult(t, 'browser_snapshot')
  assert.match(s, /^\[工具 browser_snapshot 的结果已省略，原 5000 字；要点：x{120}\]$/)
  assert.equal(slimOldResult('短结果', 'browser_read'), '短结果')
})

test('slimOldResult：读资料类工具的结果留 600 字节选并提示不要反复读', () => {
  const doc = Array.from({ length: 100 }, (_, i) => `第 ${i} 段：这里是参考文档的正文内容。`).join('\n')
  const s = slimOldResult(doc, 'read_local_file')
  assert.match(s, /^\[工具 read_local_file 的结果节选，原 \d+ 字\]\n/)
  assert.ok(s.includes(doc.slice(0, 600)))
  assert.match(s, /完整内容已省略，需要时可重新读取，但不要反复读/)
  assert.ok(s.length < 800)
  // 不长的参考结果原样保留
  assert.equal(slimOldResult(doc.slice(0, 650), 'knowledge_search'), doc.slice(0, 650))
})

test('canonicalArgs：键顺序不同、带 undefined 的参数算同一个请求', () => {
  const a = canonicalArgs({ path: 'D:\\a.md', offset: 0, max_chars: undefined })
  const b = canonicalArgs({ offset: 0, path: 'D:\\a.md' })
  assert.equal(a, b)
  assert.notEqual(canonicalArgs({ path: 'D:\\a.md', offset: 0 }), canonicalArgs({ path: 'D:\\a.md', offset: 12000 }))
  assert.equal(canonicalArgs({ q: [{ b: 1, a: 2 }] }), canonicalArgs({ q: [{ a: 2, b: 1 }] }))
})
