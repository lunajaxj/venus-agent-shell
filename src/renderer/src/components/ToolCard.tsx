import { useState } from 'react'
import { AlertCircle, Check, ChevronDown, ChevronRight, Film, LayoutTemplate, Loader2, Wrench } from 'lucide-react'
import type { ToolCallRecord } from '@shared/types'
import { parseSearchResult } from '@shared/searchParse'
import { useStore } from '../store'
import SearchPanel from './SearchPanel'

const LABELS: Record<string, string> = {
  generate_image: '生图',
  local_image_generate: '本机生图',
  doc_list: '文稿库',
  doc_open: '打开文稿',
  local_image_models: '本机模型列表',
  doc_write: '写入文稿',
  doc_read: '读取文稿',
  doc_replace: '修改文稿',
  doc_append: '续写文稿',
  browse: '网页浏览',
  read_current_page: '读取当前页面',
  run_code: '运行代码',
  run_sub_agent: 'Sub Agent',
  run_parallel_sub_agents: '并行 Sub Agent',
  submit_video: '提交视频任务',
  fetch_video: '取视频',
  set_media_mode: '切换媒体模式',
  install_lora: '安装 LoRA',
  list_loras: 'LoRA 清单',
  remove_lora: '移除 LoRA',
  list_computers: '在线电脑',
  list_directory: '列目录',
  search_files: '找文件',
  read_file: '读文件',
  file_info: '文件信息',
  show_browser_window: '浏览器窗口',
  set_browser_control: '浏览器可控模式',
  open_login_page: '打开登录页',
  save_login: '保存登录',
  clear_login: '清除登录',
  web_search: '联网搜索',
  fetch_pages: '读取网页',
  image_search: '图片搜索'
}

/** 参数按字段展开：字符串里的换行还原成真实换行，长字符串另起一段；非字符串按缩进 JSON */
function prettyArgs(raw: string): string {
  try {
    const v = JSON.parse(raw || '{}')
    if (!v || typeof v !== 'object' || Array.isArray(v)) return JSON.stringify(v, null, 2)
    const entries = Object.entries(v as Record<string, unknown>)
    if (!entries.length) return '（无参数）'
    return entries
      .map(([k, val]) => {
        if (typeof val === 'string') return val.includes('\n') || val.length > 80 ? `${k}:\n${val}` : `${k}: ${val}`
        return `${k}: ${JSON.stringify(val, null, 2)}`
      })
      .join('\n\n')
  } catch {
    return raw
  }
}

const FOLD_AT = 2000

/** 只读文本区：自动换行、默认约 rows 行高、右下角可拖高；超过 2000 字默认折叠 */
function TextBlock({ text, rows = 8 }: { text: string; rows?: number }): JSX.Element {
  const [full, setFull] = useState(false)
  const long = text.length > FOLD_AT
  const shown = long && !full ? text.slice(0, FOLD_AT) + '\n…' : text
  return (
    <div>
      <textarea readOnly value={shown} rows={rows} wrap="soft" spellCheck={false} className="block w-full resize-y rounded-lg border-0 p-2 font-mono text-[12px] leading-5 text-ink outline-none" style={{ background: 'var(--c-code)', minHeight: 80 }} />
      {long && (
        <button className="mt-1 text-[11.5px] text-accent hover:underline" onClick={() => setFull(!full)}>
          {full ? '收起' : `展开全部（${text.length} 字）`}
        </button>
      )}
    </div>
  )
}

export default function ToolCard({ call }: { call: ToolCallRecord }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [showResult, setShowResult] = useState(false)
  const showArtifact = useStore((s) => s.showArtifact)
  const label = LABELS[call.name] ?? (call.name.startsWith('browser_') ? `${call.server === '内置' ? '本机浏览器' : 'Playwright'} · ${call.name.replace('browser_', '')}` : call.name)
  const last = call.statusLines[call.statusLines.length - 1]
  const icon =
    call.status === 'running' ? <Loader2 size={14} className="spin text-accent" /> : call.status === 'error' ? <AlertCircle size={14} className="text-red-500" /> : call.status === 'done' ? <Check size={14} className="text-emerald-600" /> : <Wrench size={14} className="text-ink-3" />
  const videos = (call.files ?? []).filter((f) => f.content_type?.startsWith('video/'))
  const search = call.status === 'done' ? parseSearchResult(call.name, call.result) : null
  // 搜索卡片标题后面带上关键词，不用展开就知道搜了什么
  let searchHint = ''
  if (call.name === 'web_search' || call.name === 'image_search') {
    try {
      const q = String(JSON.parse(call.arguments || '{}').query ?? '')
      const qs = q.split(/\n|\|\|/).map((x) => x.trim()).filter(Boolean)
      searchHint = qs.length > 1 ? `「${qs[0]}」等 ${qs.length} 组` : qs[0] ? `「${qs[0]}」` : ''
    } catch {
      /* 参数还在流式拼接 */
    }
  }

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-line bg-card text-[13.5px]">
      <button className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-card-2" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={14} className="text-ink-3" /> : <ChevronRight size={14} className="text-ink-3" />}
        {icon}
        <span className="shrink-0 whitespace-nowrap font-medium">{label}</span>
        {searchHint ? <span className="min-w-0 truncate text-[12.5px] text-ink-2">{searchHint}</span> : <span className="font-mono text-[12px] text-ink-3">{call.name}</span>}
        {call.server && call.server !== 'luna' && <span className="rounded bg-card-2 px-1.5 text-[11px] text-ink-3">{call.server}</span>}
        <span className="ml-auto truncate pl-2 text-[12px] text-ink-3">{call.status === 'running' ? last ?? '运行中…' : call.seconds != null ? `${call.seconds} 秒` : ''}</span>
      </button>
      {open && (
        <div className="border-t border-line px-3 py-2">
          <div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-ink-3">参数</div>
          <TextBlock text={prettyArgs(call.arguments)} rows={8} />
          {call.statusLines.length > 0 && (
            <>
              <div className="mb-1 mt-2 text-[11px] font-medium uppercase tracking-wider text-ink-3">过程</div>
              <ul className="max-h-40 overflow-auto text-[12.5px] text-ink-2">
                {call.statusLines.map((l, i) => (
                  <li key={i} className="truncate">
                    · {l}
                  </li>
                ))}
              </ul>
            </>
          )}
          {call.result != null && (
            <>
              <button className="mt-2 flex items-center gap-1 text-[11px] font-medium uppercase tracking-wider text-ink-3 hover:text-ink" onClick={() => setShowResult(!showResult)}>
                {showResult ? <ChevronDown size={12} /> : <ChevronRight size={12} />}结果（{call.result.length} 字）
              </button>
              {showResult && (
                <div className="mt-1">
                  <TextBlock text={call.result} rows={12} />
                </div>
              )}
            </>
          )}
        </div>
      )}
      {search && search.items.length > 0 && <SearchPanel p={search} />}
      {(call.images?.length || videos.length || call.embeds?.length) ? (
        <div className="flex flex-wrap gap-2 border-t border-line px-3 py-2">
          {call.images?.map((im) => im.mime.startsWith('video/') ? (
            <video key={im.sha1} src={`luna-media://media/${im.file}`} controls muted className="max-h-72 rounded-lg border border-line" />
          ) : (
            <img key={im.sha1} src={`luna-media://media/${im.file}`} className="max-h-72 cursor-zoom-in rounded-lg border border-line object-contain" alt="" onClick={() => useStore.setState({ preview: `luna-media://media/${im.file}` })} />
          ))}
          {videos.map((v) => (
            <video key={v.id} src={v.url} controls className="max-h-72 rounded-lg border border-line">
              <Film />
            </video>
          ))}
          {call.embeds?.map((h, i) => (
            <button key={i} className="flex items-center gap-1 rounded-lg border border-line px-2 py-1 text-[12.5px] text-ink-2 hover:border-accent hover:text-accent" onClick={() => showArtifact(label, h)}>
              <LayoutTemplate size={14} /> 在右侧打开页面
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
