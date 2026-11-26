import { memo, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { Check, Copy, Eye, Loader2, Play } from 'lucide-react'
import { useStore } from '../store'

function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && 'props' in (node as any)) return textOf((node as any).props.children)
  return ''
}

function Pre({ children }: { children?: ReactNode }): JSX.Element {
  const [copied, setCopied] = useState(false)
  const showArtifact = useStore((s) => s.showArtifact)
  const code = textOf(children)
  const child: any = Array.isArray(children) ? children[0] : children
  const cls: string = child?.props?.className ?? ''
  const lang = (/language-([\w-]+)/.exec(cls)?.[1] ?? '').toLowerCase()
  const previewable = lang === 'html' || lang === 'svg' || (lang === '' && /^\s*<!doctype html|^\s*<html/i.test(code))
  const runnable = lang === 'python' || lang === 'py'
  const [running, setRunning] = useState(false)
  const [output, setOutput] = useState<string | null>(null)
  const run = async (): Promise<void> => {
    setRunning(true)
    setOutput(null)
    try {
      const r = (await window.luna.mcp.call('run_code', { code, purpose: '用户点击代码块的运行按钮' })) as { text?: string; isError?: boolean }
      setOutput(r?.text ?? '（沙箱没有返回内容）')
    } catch (e: any) {
      setOutput('运行失败：' + String(e?.message ?? e))
    } finally {
      setRunning(false)
    }
  }
  return (
    <div className="group relative">
      <div className="absolute right-2 top-2 flex items-center gap-1 opacity-0 transition group-hover:opacity-100">
        {lang && <span className="rounded bg-card-2 px-1.5 py-0.5 text-[11px] text-ink-3">{lang}</span>}
        {runnable && (
          <button className="flex items-center gap-1 rounded bg-card-2 px-1.5 py-1 text-[11px] text-ink-2 hover:text-accent disabled:opacity-50" title="在 Spark 沙箱里运行这段 Python" disabled={running} onClick={run}>
            {running ? <Loader2 size={13} className="spin" /> : <Play size={13} />} 运行
          </button>
        )}
        {previewable && (
          <button className="rounded bg-card-2 p-1 text-ink-2 hover:text-accent" title="在右侧预览" onClick={() => showArtifact(lang === 'svg' ? 'SVG 预览' : 'HTML 预览', code)}>
            <Eye size={14} />
          </button>
        )}
        <button
          className="rounded bg-card-2 p-1 text-ink-2 hover:text-accent"
          title="复制"
          onClick={() => {
            navigator.clipboard.writeText(code)
            setCopied(true)
            setTimeout(() => setCopied(false), 1200)
          }}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
      <pre>{children}</pre>
      {(running || output != null) && (
        <div className="-mt-2 mb-3 rounded-b-lg border border-t-0 border-line bg-card-2 px-3 py-2 text-[12.5px]">
          <div className="mb-1 flex items-center gap-2 text-[11px] uppercase tracking-wider text-ink-3">
            沙箱输出
            {output != null && (
              <button className="text-ink-3 hover:text-ink" onClick={() => setOutput(null)}>
                收起
              </button>
            )}
          </div>
          {running ? <div className="text-ink-3">正在沙箱里运行…</div> : <pre className="max-h-80 overflow-auto whitespace-pre-wrap !border-0 !bg-transparent !p-0 font-mono text-[12px] leading-5">{output}</pre>}
        </div>
      )}
    </div>
  )
}

const Markdown = memo(function Markdown({ text }: { text: string }): JSX.Element {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={{
          pre: Pre as any,
          a: ({ href, children }) => (
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault()
                if (href) {
                  window.luna.browser.newTab(href)
                  useStore.getState().setPanel(true, 'browser')
                }
              }}
            >
              {children}
            </a>
          )
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})

export default Markdown
