import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diffShapes, flattenShape, formatReports, reportFor, snapshotOf } from '../../src/main/apiCheckCore.ts'
import { shapeOf } from '../../src/main/reqDiff.ts'

const v1 = { code: 0, data: { list: [{ id: 1, name: 'a', price: 9.9 }], total: 1 }, msg: 'ok' }
const v2 = { code: 0, data: { list: [{ id: '1', name: 'a', tags: ['x'] }], total: 1, page: 1 }, ts: 1761451200000 }

test('flattenShape：路径 → 类型', () => {
  const f = flattenShape(shapeOf(v1))
  assert.equal(f['$'], 'object')
  assert.equal(f['$.data.list'], 'array')
  assert.equal(f['$.data.list[].id'], 'number')
  assert.equal(f['$.msg'], 'string')
})

test('diffShapes：新增 / 消失 / 类型变化，子路径跟着父路径只报父', () => {
  const d = diffShapes(shapeOf(v1), shapeOf(v2))
  assert.deepEqual(d.added.sort(), ['$.data.list[].tags', '$.data.page', '$.ts'].sort())
  assert.deepEqual(d.removed.sort(), ['$.data.list[].price', '$.msg'].sort())
  assert.deepEqual(d.changed, [{ path: '$.data.list[].id', from: 'number', to: 'string' }])
  assert.deepEqual(diffShapes(shapeOf(v1), shapeOf(v1)), { added: [], removed: [], changed: [] })
})

test('snapshotOf / reportFor / formatReports', () => {
  const s1 = snapshotOf(200, JSON.stringify(v1), 100)
  const s2 = snapshotOf(200, JSON.stringify(v2), 120)
  const first = reportFor('list', undefined, s1)
  assert.equal(first.changed, false)
  assert.match(first.summary, /首次运行/)
  const r = reportFor('list', s1, s2)
  assert.equal(r.changed, true)
  assert.match(r.summary, /新增 3、消失 2、类型变化 1/)
  assert.ok(r.detail.some((l) => l.startsWith('+ 新增字段 $.ts')))
  assert.ok(r.detail.some((l) => l.startsWith('- 消失字段 $.msg')))
  assert.ok(r.detail.some((l) => l.includes('$.data.list[].id：number → string')))
  const same = reportFor('list', s1, snapshotOf(200, JSON.stringify(v1), 100))
  assert.equal(same.changed, false)
  const failed = reportFor('x', s1, snapshotOf(0, '', 0, 'ECONNREFUSED'))
  assert.equal(failed.ok, false)
  const text = formatReports([first, r, failed])
  assert.ok(text.startsWith('[接口回归] 检查了 3 个接口：1 个有变化，1 个请求失败，1 个无变化'))
  assert.ok(text.includes('- api_list：有变化'))
  // 非 JSON 响应
  assert.equal(snapshotOf(200, '<html>', 6).shape, 'text')
  assert.equal(snapshotOf(204, '', 0).shape, 'empty')
})
