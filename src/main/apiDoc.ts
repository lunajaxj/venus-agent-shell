/**
 * api_doc（Electron 侧）：把 api_save 保存的接口和 / 或 browser_requests 筛出的接口整理成 Markdown + OpenAPI 3.0 YAML，
 * 存到 userData/luna/apidocs/，可一键加入知识库（设置里的 knowledgeFiles）。凭据一律占位符，整份文档最后再过一遍 vault.scrub。
 */
import { app } from 'electron'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import * as browser from './browser'
import * as webapi from './webapi'
import * as vault from './vault'
import { getSettings, saveSettings } from './settings'
import { isSensitiveHeader } from './vaultCore'
import { isApiRequest } from './recordCore'
import { buildEndpoints, toMarkdown, toOpenApi, type EndpointSource } from './apiDocCore'

export function apiDocsDir(): string {
  const d = join(app.getPath('userData'), 'luna', 'apidocs')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

function stamp(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

export async function apiDoc(nameOrFilter: string, opts: { addToKnowledge?: boolean; tab?: string; title?: string; source?: 'all' | 'saved' | 'captured' } = {}): Promise<string> {
  const filter = String(nameOrFilter ?? '').trim()
  const f = filter.toLowerCase()
  const sources: EndpointSource[] = []
  // 1) api_save 存的定义
  if (opts.source !== 'captured') {
    for (const meta of webapi.list()) {
      if (f && !(meta.name.toLowerCase().includes(f) || meta.url.toLowerCase().includes(f) || (meta.title || '').toLowerCase().includes(f))) continue
      const req = webapi.build(meta, meta.defaults ?? {})
      const qs = Object.entries(req.query ?? {}).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
      sources.push({ method: (req.method || 'GET').toUpperCase(), url: qs ? `${req.url}${req.url.includes('?') ? '&' : '?'}${qs}` : req.url, reqHeaders: req.headers, body: req.body, fromApi: meta.name, page: `api_${meta.name}` })
    }
  }
  // 2) 抓到的请求（本会话所有标签，只要接口类的）
  let captured = 0
  if (opts.source !== 'saved') {
    const got = browser.activeRequests(f || undefined, 2000, opts.tab)
    const reqs = (got?.requests ?? []).filter((q) => isApiRequest(q))
    const latestByKey = new Map<string, number>()
    for (const q of reqs) {
      const key = `${q.method} ${q.url.replace(/[?#].*$/, '')}`
      latestByKey.set(key, Math.max(latestByKey.get(key) ?? 0, q.time))
    }
    let bodies = 0
    for (const q of reqs) {
      captured++
      const headers = vault.maskRequestHeaders(q.id, q.reqHeaders, isSensitiveHeader)
      let respBody: string | undefined
      // 每个接口只取最新一次的响应体，最多 60 个，免得太慢
      if (latestByKey.get(`${q.method} ${q.url.replace(/[?#].*$/, '')}`) === q.time && bodies < 60) {
        const loc = browser.locateRequest({ keyword: q.id }, opts.tab)
        if (!('error' in loc)) {
          respBody = await browser.bodyOf(loc.wcId, loc.req)
          bodies++
        }
      }
      sources.push({ method: q.method, url: q.url, status: q.status, mime: q.mime, time: q.time, page: q.tab, reqHeaders: headers, body: q.postData, respBody })
    }
  }
  if (!sources.length) return `[接口文档] 没有可整理的接口：${f ? `api_save 里没有名字 / 地址含"${filter}"的，本会话抓包里也没有 URL 含"${filter}"的接口请求` : 'api_save 里没有保存的接口，本会话也还没抓到接口请求'}。先在页面上操作一下让它发请求，或 api_save 保存几个。`
  const eps = buildEndpoints(sources)
  const title = opts.title?.trim() || `${filter || '本会话'} 接口文档`
  const md = await vault.scrub(toMarkdown(title, eps))
  const yaml = await vault.scrub(toOpenApi(title, eps))
  const base = `${(filter || 'all').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40)}-${stamp()}`
  const dir = apiDocsDir()
  const mdPath = join(dir, `${base}.md`)
  const yamlPath = join(dir, `${base}.openapi.yaml`)
  writeFileSync(mdPath, md, 'utf-8')
  writeFileSync(yamlPath, yaml, 'utf-8')
  let kb = ''
  if (opts.addToKnowledge) {
    const files = getSettings().knowledgeFiles
    if (!files.some((k) => k.path === mdPath)) saveSettings({ knowledgeFiles: [...files, { path: mdPath, enabled: true }] })
    kb = `\n已加入知识库（设置 → 知识库，knowledge_search 可以检索）。`
  }
  const lines = eps.map((e, i) => `${i + 1}. ${e.method} ${e.path}${e.fromApi ? `（api_${e.fromApi}）` : ''}  参数 ${e.params.length} 个，鉴权：${e.auth.join('、') || '无'}${e.responseShape ? '，有响应结构' : ''}`)
  return `[接口文档] 整理了 ${eps.length} 个接口（来源：api_save ${sources.filter((s) => s.fromApi).length} 个定义 + 抓包 ${captured} 条请求）：\n${lines.join('\n')}\n\nMarkdown：${mdPath}\nOpenAPI 3.0：${yamlPath}${kb}\n文档里凭据都是占位符、签名类参数值写成「略」。要补充说明（字段含义、注意事项）可用 read_local_file 读后 write_local_file 改。`
}
