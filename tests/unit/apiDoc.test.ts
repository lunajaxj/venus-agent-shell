import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildEndpoints, exampleOf, toMarkdown, toOpenApi, toOpenApiObject, toYaml, type EndpointSource } from '../../src/main/apiDocCore.ts'

const src: EndpointSource[] = [
  { method: 'POST', url: 'https://ads.example-erp.com/ak_download/download_center/index/batch_create_report', status: 200, mime: 'application/json', time: 1761451200000, page: '仪表盘 · ads.example-erp.com', reqHeaders: { 'Content-Type': 'application/json;charset=UTF-8', Cookie: '{{header:9.1:Cookie}}', 'X-CSRF-TOKEN': '{{header:9.1:X-CSRF-TOKEN}}', 'X-AK-Company-Id': '90012345', Host: 'ads.example-erp.com' }, body: JSON.stringify({ profile_id: '123', profile_ids: ['1', '2', '3', '4', '5'], reports: [{ ads_type: ['sp'], export_type: '2' }], sign: 'd41d8cd98f00b204e9800998ecf8427e' }), respBody: '{"successful":true,"message":"操作成功","data":{"error":[]},"status":1,"code":200,"req_id":"abc"}' },
  { method: 'POST', url: 'https://ads.example-erp.com/ak_download/download_center/index/batch_create_report', status: 200, time: 1761451260000, page: '仪表盘 · ads.example-erp.com', reqHeaders: { 'Content-Type': 'application/json;charset=UTF-8', Cookie: '{{header:9.2:Cookie}}' }, body: JSON.stringify({ profile_id: '456', reports: [], sign: 'ffff' }) },
  { method: 'POST', url: 'https://ads.example-erp.com/ak_download/download_center/download_report_log/list?draw=1&start=0&length=25', status: 200, mime: 'application/json', time: 1761451300000, reqHeaders: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'profile_id=123&page=1&created_at=2026-10-25+-+2026-10-25', respBody: '{"data":[{"id":1,"report_id":"r1","report_status":2}],"recordsTotal":1}' },
  { method: 'GET', url: 'https://gw.example-erp.com/newadmin/oauth/adver?t=1761451200000', status: 200, fromApi: 'adver_login', reqHeaders: { 'auth-token': '{{header:3.3:auth-token}}' } }
]

test('buildEndpoints：按 method+path 归并，参数并集与必填判断，鉴权识别，响应结构', () => {
  const eps = buildEndpoints(src)
  assert.equal(eps.length, 3)
  const create = eps.find((e) => e.path.endsWith('batch_create_report'))!
  assert.equal(create.captured.length, 2)
  assert.equal(create.bodyKind, 'json')
  const pid = create.params.find((p) => p.name === 'profile_id')!
  assert.equal(pid.required, true)
  assert.equal(pid.where, 'body')
  const pids = create.params.find((p) => p.name === 'profile_ids')!
  assert.equal(pids.required, false)
  assert.ok(create.auth.includes('Cookie（浏览器登录态）'))
  assert.ok(create.auth.includes('请求头 x-csrf-token'))
  assert.ok(create.auth.includes('body 参数 sign'))
  assert.ok(create.headers.find((h) => h.name === 'cookie')!.sensitive)
  assert.ok(!create.headers.some((h) => h.name === 'host'))
  assert.deepEqual(create.responseShape, { successful: 'boolean', message: 'string', data: { error: [] }, status: 'number', code: 'number', req_id: 'string' })
  const list = eps.find((e) => e.path.endsWith('/list'))!
  assert.equal(list.bodyKind, 'form')
  assert.ok(list.params.some((p) => p.name === 'draw' && p.where === 'query'))
  assert.ok(list.params.some((p) => p.name === 'created_at' && p.where === 'form'))
  const adver = eps.find((e) => e.fromApi === 'adver_login')!
  assert.ok(adver.params.some((p) => p.name === 't' && p.type.includes('毫秒时间戳')))
})

test('exampleOf：签名 / token 类参数值不写真值', () => {
  assert.equal(exampleOf('sign', 'd41d8cd98f00b204e9800998ecf8427e'), '<32 位 hex，可能是 md5 / uuid 去横线，略>')
  assert.equal(exampleOf('token', 'abc'), '<凭据 / 签名类，略>')
  assert.equal(exampleOf('page', '1'), '1')
  assert.equal(exampleOf('x', '{{cookie:a.com:sid}}'), '{{cookie:a.com:sid}}')
})

test('toMarkdown：总览 + 每接口一节 + 参数表，不含真值', () => {
  const md = toMarkdown('某 ERP广告接口', buildEndpoints(src))
  assert.ok(md.startsWith('# 某 ERP广告接口'))
  assert.ok(md.includes('## 0. 总览'))
  assert.ok(md.includes('`POST /ak_download/download_center/index/batch_create_report`'))
  assert.ok(md.includes('| `profile_id` | body |'))
  assert.ok(md.includes('🔒 {{header:9.1:Cookie}}'))
  assert.ok(md.includes('响应结构'))
  assert.ok(!md.includes('d41d8cd98f00b204e9800998ecf8427e'))
})

test('toYaml / toOpenApi：结构合法，路径与方法齐全', () => {
  const y = toYaml({ a: 1, b: 'x: y', c: [1, 'two', { d: true }], e: {}, f: [] })
  assert.ok(y.includes('a: 1'))
  assert.ok(y.includes('b: "x: y"'))
  assert.ok(y.includes('- 1'))
  assert.ok(y.includes('- d: true'))
  assert.ok(y.includes('e: {}'))
  assert.ok(y.includes('f: []'))
  const eps = buildEndpoints(src)
  const o = toOpenApiObject('t', eps) as { paths: Record<string, Record<string, unknown>>; servers: { url: string }[]; components?: { securitySchemes: Record<string, unknown> } }
  assert.ok(o.paths['/ak_download/download_center/index/batch_create_report'].post)
  assert.ok(o.paths['/newadmin/oauth/adver'].get)
  assert.ok(o.servers.some((s) => s.url === 'https://ads.example-erp.com'))
  assert.ok(o.components?.securitySchemes.cookieAuth)
  const yaml = toOpenApi('t', eps)
  assert.ok(yaml.startsWith('openapi: 3.0.3'))
  assert.ok(yaml.includes('/ak_download/download_center/index/batch_create_report:'))
  assert.ok(yaml.includes('requestBody:'))
})
