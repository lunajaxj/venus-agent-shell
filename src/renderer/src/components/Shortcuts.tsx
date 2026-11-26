/**
 * 全局快捷键（窗口级 keydown）和快捷键列表（Ctrl+/）。
 * Ctrl+F / Ctrl+H 按"最近点过或聚焦的区域"决定在聊天还是文稿里找（区域用 data-find-scope 标记）。
 * 右侧内嵌浏览器是原生视图，焦点在它里面时这些快捷键不经过这里。
 */
import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useStore } from '../store'
import type { FindRequest, FindScope } from './FindBar'

export const SHORTCUTS: [string, string][] = [
  ['Ctrl+F', '查找：在聊天消息或文稿里（看最近点的是哪边）'],
  ['Enter / Shift+Enter', '查找条里：下一处 / 上一处'],
  ['Ctrl+H', '文稿里查找并替换（替换一处、全部替换）'],
  ['Ctrl+S', '马上保存文稿（平时改完会自动保存）'],
  ['Ctrl+N', '新建会话'],
  ['Ctrl+K 或 Ctrl+Shift+F', '搜索会话'],
  ['Enter / Ctrl+Enter', '发送消息'],
  ['Shift+Enter', '输入框里换行'],
  ['Esc', '关闭查找条或弹出菜单；正在生成时停止生成'],
  ['Ctrl+B', '收起 / 展开左侧会话栏'],
  ['Ctrl+,', '打开设置'],
  ['Ctrl+/', '显示这张快捷键表']
]

function emitFind(scope: FindScope, replace = false): void {
  window.dispatchEvent(new CustomEvent<FindRequest>('venus:find', { detail: { scope, replace } }))
}

export default function Shortcuts(): JSX.Element | null {
  const [help, setHelp] = useState(false)
  const scope = useRef<FindScope>('chat')

  useEffect(() => {
    // 记住最近操作的是哪个区域
    const mark = (e: Event): void => {
      const el = (e.target as HTMLElement | null)?.closest?.('[data-find-scope]') as HTMLElement | null
      if (el?.dataset.findScope === 'doc' || el?.dataset.findScope === 'chat') scope.current = el.dataset.findScope
    }
    const onKey = (e: KeyboardEvent): void => {
      const st = useStore.getState()
      const blocked = st.settingsOpen || !!st.confirm || !!st.update?.mustUpdate || (!!st.auth?.enabled && !st.auth.user)
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (help) return setHelp(false)
        if (!e.defaultPrevented && !blocked && st.running) st.stop()
        return
      }
      if (!(e.ctrlKey || e.metaKey) || e.altKey || blocked) return
      const k = e.key.toLowerCase()
      const docOpen = st.panelOpen && st.panelTab === 'doc' && !!document.querySelector('[data-find-scope="doc"]')
      const go = (fn: () => void): void => {
        e.preventDefault()
        e.stopPropagation()
        fn()
      }
      if (k === 'f' && e.shiftKey) go(() => window.dispatchEvent(new Event('venus:search-sessions')))
      else if (k === 'f') go(() => emitFind(scope.current === 'doc' && docOpen ? 'doc' : 'chat'))
      else if (k === 'h' && !e.shiftKey)
        go(() => {
          if (docOpen) emitFind('doc', true)
          else {
            st.setPanel(true, 'doc')
            setTimeout(() => emitFind('doc', true), 80)
          }
          scope.current = 'doc'
        })
      else if (k === 'k' && !e.shiftKey) go(() => window.dispatchEvent(new Event('venus:search-sessions')))
      else if (k === 'n' && !e.shiftKey) go(() => st.newSession())
      else if (k === 's' && !e.shiftKey) go(() => docOpen && window.dispatchEvent(new Event('venus:save-doc')))
      else if (k === 'b' && !e.shiftKey) go(() => st.toggleSidebar())
      else if (e.key === ',') go(() => st.openSettings())
      else if (e.key === '/' || e.code === 'Slash') go(() => setHelp((v) => !v))
    }
    window.addEventListener('pointerdown', mark, true)
    window.addEventListener('focusin', mark, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', mark, true)
      window.removeEventListener('focusin', mark, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [help])

  if (!help) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={() => setHelp(false)}>
      <div className="w-[460px] rounded-2xl border border-line bg-card p-4 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-2 flex items-center">
          <div className="text-[15px] font-medium">快捷键</div>
          <div className="flex-1" />
          <button className="rounded p-1 text-ink-3 hover:text-ink" onClick={() => setHelp(false)}>
            <X size={15} />
          </button>
        </div>
        <table className="w-full text-[13px]">
          <tbody>
            {SHORTCUTS.map(([k, v]) => (
              <tr key={k} className="border-t border-line">
                <td className="whitespace-nowrap py-1.5 pr-4 font-mono text-[12px] text-ink">{k}</td>
                <td className="py-1.5 text-ink-2">{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="mt-2 text-[12px] text-ink-3">焦点在右侧内嵌浏览器里时，这些快捷键交给网页自己处理。</div>
      </div>
    </div>
  )
}
