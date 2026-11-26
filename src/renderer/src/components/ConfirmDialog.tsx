import { useMemo } from 'react'
import { ShieldAlert } from 'lucide-react'
import hljs from 'highlight.js/lib/common'
import type { ConfirmCode } from '@shared/types'
import { useStore } from '../store'
import Markdown from './Markdown'

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 完整代码：可滚动、默认 300px 高、右下角可拖高，语法高亮；长代码不省略 */
function CodeView({ code }: { code: ConfirmCode }): JSX.Element {
  const html = useMemo(() => {
    try {
      return hljs.getLanguage(code.lang) ? hljs.highlight(code.text, { language: code.lang, ignoreIllegals: true }).value : hljs.highlightAuto(code.text).value
    } catch {
      return escapeHtml(code.text)
    }
  }, [code])
  const lines = code.text.split('\n').length
  return (
    <div className="mt-3">
      <div className="mb-1 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-ink-3">
        <span>
          {code.label} · {code.lang}
        </span>
        <span>
          {lines} 行 / {code.text.length} 字（完整内容，可拖动右下角调高）
        </span>
      </div>
      <pre className="hljs overflow-auto rounded-lg p-3 font-mono text-[12px] leading-5" style={{ background: 'var(--c-code)', height: 300, minHeight: 120, resize: 'vertical' }}>
        <code dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
    </div>
  )
}

/** 工具通过 MCP elicitation 请求确认（例如沙箱里运行会写文件的代码）。 */
export default function ConfirmDialog(): JSX.Element {
  const confirm = useStore((s) => s.confirm)
  const answer = useStore((s) => s.answerConfirm)
  if (!confirm) return <></>
  return (
    <div className="fixed bottom-0 left-0 right-0 top-[38px] z-50 flex items-center justify-center bg-black/30">
      <div className={`${confirm.code ? 'w-[880px]' : 'w-[640px]'} max-w-[94vw] overflow-hidden rounded-2xl border border-line bg-page shadow-2xl`}>
        <div className="flex items-center gap-2 border-b border-line px-5 py-3">
          <ShieldAlert size={18} className="text-accent" />
          <div className="font-serif text-[16px] font-semibold">{confirm.title ?? '需要确认'}</div>
        </div>
        <div className="max-h-[72vh] overflow-y-auto px-5 py-4 text-[14px]">
          <Markdown text={confirm.message} />
          {confirm.code && <CodeView code={confirm.code} />}
        </div>
        <div className="flex justify-end gap-2 border-t border-line px-5 py-3">
          <button className="rounded-lg px-4 py-1.5 text-[13.5px] text-ink-2 hover:bg-bubble" onClick={() => answer(false)}>
            拒绝
          </button>
          <button className="rounded-lg bg-accent px-4 py-1.5 text-[13.5px] font-medium text-white hover:bg-accent-2" onClick={() => answer(true)}>
            允许
          </button>
        </div>
      </div>
    </div>
  )
}
