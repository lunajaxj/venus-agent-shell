import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { bodyText, decodeContent, detectFormat, encodeTnetstring, parseAny, parseHar, parseMitmFlows, parseMitmwebFlows, parseTnetstring, type TValue } from '../../src/main/mitmCore.ts'

const b = (s: string): Buffer => Buffer.from(s, 'utf-8')

function flow(over: Partial<{ request: TValue; response: TValue; websocket: TValue }> = {}): TValue {
  return {
    type: b('http'),
    id: b('f1'),
    request: over.request ?? {
      method: b('POST'),
      scheme: b('https'),
      host: b('api.example.com'),
      port: 443,
      path: b('/v1/login?x=1'),
      http_version: b('HTTP/2.0'),
      headers: [[b('Host'), b('api.example.com')], [b('Content-Type'), b('application/json')], [b('Authorization'), b('Bearer abcdefghijklmnop')]],
      content: b('{"user":"me"}'),
      timestamp_start: 1761451200.5
    },
    response: over.response ?? {
      status_code: 200,
      reason: b('OK'),
      headers: [[b('Content-Type'), b('application/json; charset=utf-8')], [b('Content-Encoding'), b('gzip')], [b('Set-Cookie'), b('sid=abc123456789; Path=/; HttpOnly')], [b('Set-Cookie'), b('csrf=zzz; Path=/')]],
      content: gzipSync(b('{"ok":true,"token":"should-not-matter-here"}')),
      timestamp_start: 1761451200.9
    },
    ...(over.websocket ? { websocket: over.websocket } : {})
  }
}

test('tnetstring 编解码往返', () => {
  const v: TValue = { a: 1, f: 1.5, t: true, n: null, s: b('héllo'), l: [b('x'), 2], d: { k: b('v') } }
  const enc = encodeTnetstring(v)
  const r = parseTnetstring(enc)
  const d = r.value as any
  assert.equal(r.next, enc.length)
  assert.equal(d.a, 1)
  assert.equal(d.f, 1.5)
  assert.equal(d.t, true)
  assert.equal(d.n, null)
  assert.equal(d.s.toString('utf-8'), 'héllo')
  assert.equal(d.l[1], 2)
  assert.equal(d.d.k.toString(), 'v')
})

test('parseMitmFlows：两条 flow 连在一起，URL / 头 / 解压后的体 / Set-Cookie 名字', () => {
  const buf = Buffer.concat([encodeTnetstring(flow()), b('\n'), encodeTnetstring(flow({ request: { method: b('GET'), scheme: b('http'), host: b('h'), port: 8080, path: b('/p'), headers: [], content: null, timestamp_start: 1 } }))])
  assert.equal(detectFormat(buf), 'mitm')
  const recs = parseMitmFlows(buf)
  assert.equal(recs.length, 2)
  assert.equal(recs[0].method, 'POST')
  assert.equal(recs[0].url, 'https://api.example.com/v1/login?x=1')
  assert.equal(recs[0].time, 1761451200500)
  assert.equal(recs[0].reqHeaders!.Authorization, 'Bearer abcdefghijklmnop')
  assert.equal(recs[0].postData, '{"user":"me"}')
  assert.equal(recs[0].status, 200)
  assert.equal(recs[0].mime, 'application/json')
  assert.equal(recs[0].body, '{"ok":true,"token":"should-not-matter-here"}')
  assert.deepEqual(recs[0].setCookies, ['sid', 'csrf'])
  assert.equal(recs[1].url, 'http://h:8080/p')
  assert.equal(recs[1].status, undefined === recs[1].status ? recs[1].status : 200)
})

test('websocket 消息 → 帧，method 记为 WS', () => {
  const buf = encodeTnetstring(flow({ websocket: { messages: [[1, true, b('{"sub":1}'), 1761451201.0], [2, false, Buffer.from([0, 1, 2]), 1761451201.5]] } }))
  const [rec] = parseMitmFlows(buf)
  assert.equal(rec.method, 'WS')
  assert.equal(rec.wsFrames!.length, 2)
  assert.equal(rec.wsFrames![0].dir, 'out')
  assert.equal(rec.wsFrames![0].data, '{"sub":1}')
  assert.equal(rec.wsFrames![1].opcode, 2)
  assert.equal(rec.wsFrames![1].len, 3)
})

test('decodeContent / bodyText：gzip 解压、二进制给说明', () => {
  assert.equal(decodeContent(gzipSync(b('hi')), 'gzip').toString(), 'hi')
  const t = bodyText(Buffer.from([0, 1, 2, 3, 255, 254]), { 'content-type': 'application/octet-stream' })
  assert.match(t!, /^<二进制 6 字节，application\/octet-stream，前 32 字节 hex：00 01 02 03 ff fe>$/)
})

test('parseHar / parseMitmwebFlows / parseAny', () => {
  const har = { log: { entries: [{ startedDateTime: '2026-10-26T04:00:00.000Z', request: { method: 'GET', url: 'https://a/b?c=1', headers: [{ name: 'Cookie', value: 'sid=1' }], postData: undefined }, response: { status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], content: { mimeType: 'application/json', text: '{"a":1}' } } }] } }
  const h = parseHar(har)
  assert.equal(h.length, 1)
  assert.equal(h[0].url, 'https://a/b?c=1')
  assert.equal(h[0].body, '{"a":1}')
  assert.equal(h[0].reqHeaders!.Cookie, 'sid=1')
  const web = parseMitmwebFlows([{ id: 'x1', request: { method: 'GET', scheme: 'https', host: 'api.example.com', pretty_host: 'api.example.com', port: 443, path: '/q', headers: [['Accept', '*/*']], timestamp_start: 1761451200 }, response: { status_code: 403, headers: [['Content-Type', 'text/html']] } }])
  assert.equal(web[0].url, 'https://api.example.com/q')
  assert.equal(web[0].status, 403)
  assert.equal(web[0].mime, 'text/html')
  assert.equal(parseAny(Buffer.from(JSON.stringify(har))).format, 'har')
  assert.equal(parseAny(Buffer.from('[]')).format, 'mitmweb')
  assert.equal(parseAny(Buffer.from('hello')).format, 'unknown')
})
