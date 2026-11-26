import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectPlaceholders, cookiePlaceholder, headerPlaceholder, isSensitiveHeader, parsePlaceholders, resolvedPath, scrubText, substituteDeep, substituteText, type Placeholder } from '../../src/main/vaultCore.ts'

const table: Record<string, string> = {
  [cookiePlaceholder('.erp.example-erp.com', 'auth-token')]: 'tok"en\\with-quote-and-backslash-0123456789',
  [cookiePlaceholder('erp.example-erp.com', 'sid')]: 'SID-abcdef123456',
  [headerPlaceholder('26416.12', 'Authorization')]: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'
}
const resolve = (p: Placeholder): string | undefined => table[p.raw]

test('占位符解析：格式、去重、域名开头的点去掉', () => {
  const ps = parsePlaceholders('a {{cookie:erp.example-erp.com:sid}} b {{header:26416.12:Authorization}} c {{cookie:erp.example-erp.com:sid}} {{bad:x}}')
  assert.equal(ps.length, 2)
  assert.deepEqual(ps[0], { raw: '{{cookie:erp.example-erp.com:sid}}', kind: 'cookie', scope: 'erp.example-erp.com', name: 'sid' })
  assert.equal(ps[1].kind, 'header')
  assert.equal(ps[1].scope, '26416.12')
  assert.equal(cookiePlaceholder('.erp.example-erp.com', 'auth-token'), '{{cookie:erp.example-erp.com:auth-token}}')
  assert.equal(collectPlaceholders({ headers: { Cookie: 'sid={{cookie:erp.example-erp.com:sid}}' } }).length, 1)
})

test('纯文本替换：解析不出的原样保留并记进 missing', () => {
  const r = substituteText('Cookie: sid={{cookie:erp.example-erp.com:sid}}; x={{cookie:erp.example-erp.com:nope}}', resolve)
  assert.equal(r.value, 'Cookie: sid=SID-abcdef123456; x={{cookie:erp.example-erp.com:nope}}')
  assert.deepEqual(r.missing, ['{{cookie:erp.example-erp.com:nope}}'])
  assert.equal(r.used.length, 1)
})

test('对象深层替换：headers / query / 嵌套对象都换，非字符串不动', () => {
  const r = substituteDeep({ url: 'https://x/api?sid={{cookie:erp.example-erp.com:sid}}', headers: { Authorization: '{{header:26416.12:Authorization}}' }, n: 3, list: ['{{cookie:erp.example-erp.com:sid}}'] }, resolve)
  assert.equal(r.value.url, 'https://x/api?sid=SID-abcdef123456')
  assert.equal(r.value.headers.Authorization, 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')
  assert.equal(r.value.n, 3)
  assert.equal(r.value.list[0], 'SID-abcdef123456')
  assert.deepEqual(r.missing, [])
})

test('嵌套 JSON 字符串里的替换：真值含引号和反斜杠也能保持 JSON 合法', () => {
  const body = JSON.stringify({ token: '{{cookie:erp.example-erp.com:auth-token}}', q: { sid: '{{cookie:erp.example-erp.com:sid}}' } })
  const r = substituteDeep({ body }, resolve)
  const parsed = JSON.parse(r.value.body) as { token: string; q: { sid: string } }
  assert.equal(parsed.token, 'tok"en\\with-quote-and-backslash-0123456789')
  assert.equal(parsed.q.sid, 'SID-abcdef123456')
})

test('run_code 的 Python 代码按纯文本替换', () => {
  const code = 'import requests\nr = requests.get(u, headers={"Authorization": "{{header:26416.12:Authorization}}"})'
  const r = substituteDeep({ code }, resolve)
  assert.ok(r.value.code.includes('"Authorization": "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"'))
})

test('敏感请求头判定', () => {
  for (const h of ['Cookie', 'authorization', 'X-CSRF-TOKEN', 'x-auth-token', 'auth-token', 'X-Api-Key', 'X-Sign', 'sessionid']) assert.ok(isSensitiveHeader(h), h)
  for (const h of ['Content-Type', 'Accept', 'User-Agent', 'Referer', 'Origin']) assert.ok(!isSensitiveHeader(h), h)
})

test('vault_export_file：多行配置文件里的占位符逐个解析，解析不出的原样保留并列出，统计正确', () => {
  const yml = ['erp-demo:', '  cookie: "auth-token={{cookie:erp.example-erp.com:auth-token}}; sid={{cookie:erp.example-erp.com:sid}}"', '  headers:', '    Authorization: "{{header:26416.12:Authorization}}"', '    X-Unknown: "{{header:1.1:X-Unknown}}"', '  again: "{{cookie:erp.example-erp.com:sid}}"'].join('\n')
  const ps = parsePlaceholders(yml)
  assert.equal(ps.length, 4, '去重后 4 个不同占位符')
  const r = substituteText(yml, resolve)
  assert.ok(r.value.includes('sid=SID-abcdef123456"'))
  assert.ok(r.value.includes('auth-token=tok"en\\with-quote-and-backslash-0123456789; '))
  assert.ok(r.value.includes('Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"'))
  assert.ok(r.value.includes('X-Unknown: "{{header:1.1:X-Unknown}}"'), '未知占位符原样保留')
  assert.deepEqual(r.missing, ['{{header:1.1:X-Unknown}}'])
  assert.equal(r.used.length, 4, '按出现次数算替换了 4 处（sid 出现两次）')
  assert.equal(resolvedPath('D:\\Claude\\venus_download\\erp-demo-web-nacos.yml'), 'D:\\Claude\\venus_download\\erp-demo-web-nacos.resolved.yml')
  assert.equal(resolvedPath('/tmp/config'), '/tmp/config.resolved')
  assert.equal(resolvedPath('C:\\dir.v2\\file'), 'C:\\dir.v2\\file.resolved')
})

test('回扫：已知真值（含 URL 编码变体）换回占位符，短值不扫', () => {
  const secrets = [
    { value: 'SID-abcdef123456', placeholder: '{{cookie:erp.example-erp.com:sid}}' },
    { value: 'tok"en\\with', placeholder: '{{cookie:erp.example-erp.com:auth-token}}' },
    { value: '12345', placeholder: '{{cookie:x:short}}' }
  ]
  const out = scrubText('sid=SID-abcdef123456&t=' + encodeURIComponent('tok"en\\with') + ' raw tok"en\\with n=12345', secrets)
  assert.equal(out, 'sid={{cookie:erp.example-erp.com:sid}}&t={{cookie:erp.example-erp.com:auth-token}} raw {{cookie:erp.example-erp.com:auth-token}} n=12345')
})
