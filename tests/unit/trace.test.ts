import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatCapture, formatFrames, snippetAt } from '../../src/main/traceCore.ts'

test('snippetAt：普通源码按行取前后 context 行并标记目标行', () => {
  const src = Array.from({ length: 100 }, (_, i) => `line${i}();`).join('\n')
  const s = snippetAt(src, 50, 3, 5)
  assert.equal(s.beautified, false)
  assert.ok(s.located)
  const lines = s.text.split('\n')
  assert.equal(lines.length, 11)
  assert.ok(lines[5].startsWith('→'))
  assert.ok(lines[5].includes('    51 | line50();'))
})

test('snippetAt：压缩过的长行先美化，再用列后面的字符找到标记行', () => {
  const minified = 'var a=1;' + 'function f(x){return x+1}'.repeat(60) + 'function sign(p){var t=Date.now();return md5(p+"&t="+t)}' + 'function g(y){return y*2}'.repeat(60)
  const col = minified.indexOf('function sign(p)')
  const s = snippetAt(minified, 0, col, 6)
  assert.equal(s.beautified, true)
  assert.ok(s.located, '应在美化结果里找到 sign 那一行')
  const marked = s.text.split('\n').find((l) => l.startsWith('→'))
  assert.ok(marked && marked.includes('function sign(p)'), marked)
  assert.ok(s.text.includes('压缩过的长行'))
})

test('formatFrames / formatCapture', () => {
  const frames = [
    { functionName: 'send', url: 'https://x/app.js', scriptId: '1', line: 9, column: 4 },
    { functionName: '', url: '', scriptId: '2', line: 0, column: 0, sourceMapURL: 'app.js.map' }
  ]
  const ff = formatFrames(frames)
  assert.ok(ff.includes('#0 send  https://x/app.js:10:5'))
  assert.ok(ff.includes('#1 (匿名)  (内联/eval):1:1  [有 source map: app.js.map]'))
  const out = formatCapture({ url: 'https://x/api/sign?a=1', reason: 'XHR', time: Date.now(), frames }, [{ frame: frames[0], snippet: snippetAt('a\nb\nc', 1, 0, 1) }], 'api/sign')
  assert.ok(out.includes('关键字"api/sign"'))
  assert.ok(out.includes('—— send @ https://x/app.js:10:5'))
  assert.ok(out.includes('怎么用'))
})
