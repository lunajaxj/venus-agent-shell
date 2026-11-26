/**
 * 右键菜单：输入框里是 撤销 / 重做 / 剪切 / 复制 / 粘贴 / 全选；选中文字时可复制；
 * 链接、图片有对应项；内嵌浏览器额外有 后退 / 前进 / 刷新。
 * 对话消息上的右键菜单（复制消息、分叉等）在渲染层自己画，那里会 preventDefault，不会走到这里。
 */
import { clipboard, Menu, shell, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from 'electron'

function items(wc: WebContents, p: ContextMenuParams, isBrowser: boolean): MenuItemConstructorOptions[] {
  const f = p.editFlags
  if (p.isEditable) {
    return [
      { label: '撤销', role: 'undo', enabled: f.canUndo },
      { label: '重做', role: 'redo', enabled: f.canRedo },
      { type: 'separator' },
      { label: '剪切', role: 'cut', enabled: f.canCut },
      { label: '复制', role: 'copy', enabled: f.canCopy },
      { label: '粘贴', role: 'paste', enabled: f.canPaste },
      { label: '粘贴为纯文本', role: 'pasteAndMatchStyle', enabled: f.canPaste },
      { label: '删除', role: 'delete', enabled: f.canDelete },
      { type: 'separator' },
      { label: '全选', role: 'selectAll', enabled: f.canSelectAll }
    ]
  }
  const out: MenuItemConstructorOptions[] = []
  if (p.selectionText.trim()) out.push({ label: '复制', role: 'copy' })
  if (p.linkURL) {
    out.push({ label: '复制链接地址', click: () => clipboard.writeText(p.linkURL) })
    out.push({ label: '用系统浏览器打开链接', click: () => shell.openExternal(p.linkURL) })
  }
  if (p.mediaType === 'image' && p.srcURL) {
    out.push({ label: '复制图片', click: () => wc.copyImageAt(p.x, p.y) })
    if (/^https?:/.test(p.srcURL)) out.push({ label: '复制图片地址', click: () => clipboard.writeText(p.srcURL) })
  }
  if (isBrowser) {
    if (out.length) out.push({ type: 'separator' })
    out.push(
      { label: '后退', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: '前进', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
      { label: '刷新', click: () => wc.reload() },
      { type: 'separator' },
      { label: '复制当前网址', click: () => clipboard.writeText(wc.getURL()) },
      { label: '用系统浏览器打开当前页', click: () => shell.openExternal(wc.getURL()) },
      { type: 'separator' },
      { label: '检查元素', click: () => wc.inspectElement(p.x, p.y) },
      { label: '开发者工具', click: () => wc.toggleDevTools() }
    )
  }
  if (out.length) out.push({ type: 'separator' }, { label: '全选', role: 'selectAll' })
  return out
}

/** 给一个 webContents 挂上右键菜单 */
export function attachContextMenu(wc: WebContents, opts: { browser?: boolean } = {}): void {
  wc.on('context-menu', (_e, p) => {
    const list = items(wc, p, !!opts.browser)
    if (list.length) Menu.buildFromTemplate(list).popup()
  })
}
