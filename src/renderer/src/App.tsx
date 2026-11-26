import { useEffect, useState } from 'react'
import { FileText, Folder, Globe, LayoutTemplate, ListTodo, MoreVertical, RefreshCw, Settings, MonitorPlay, Terminal } from 'lucide-react'
import { useStore } from './store'
import Sidebar from './components/Sidebar'
import ChatView from './components/ChatView'
import Composer from './components/Composer'
import RightPanel from './components/RightPanel'
import SettingsDialog from './components/SettingsDialog'
import ConfirmDialog from './components/ConfirmDialog'
import ScreenshotAnnotator from './components/ScreenshotAnnotator'
import Lightbox from './components/Lightbox'
import ArtifactGallery from './components/ArtifactGallery'
import PendingMemories from './components/PendingMemories'
import { LoginDialog, UpdateDialog } from './components/Gates'
import Shortcuts from './components/Shortcuts'

/** 标题栏右上角的图标行：浏览器 / Artifact 开关 + 更多菜单（窗口控制按钮占最右 150px） */
function TopIcons(): JSX.Element {
  const panelOpen = useStore((s) => s.panelOpen)
  const panelTab = useStore((s) => s.panelTab)
  const setPanel = useStore((s) => s.setPanel)
  const openSettings = useStore((s) => s.openSettings)
  const settings = useStore((s) => s.settings)
  const [menu, setMenu] = useState(false)
  const btn = (active: boolean): string => `no-drag rounded-md p-1.5 ${active ? 'bg-accent/15 text-accent' : 'text-ink-2 hover:bg-bubble hover:text-ink'}`
  return (
    <div className="no-drag relative flex items-center gap-0.5">
      <button className={btn(panelOpen && panelTab === 'info')} title="会话信息：环境、上下文分项、产出、后台任务" onClick={() => setPanel(!(panelOpen && panelTab === 'info'), 'info')}>
        <ListTodo size={17} />
      </button>
      <span className="mx-0.5 h-4 w-px bg-line" />
      <button className={btn(panelOpen && panelTab === 'doc')} title="文稿（画布）：模型写的长文在这里，可直接编辑" onClick={() => setPanel(!(panelOpen && panelTab === 'doc'), 'doc')}>
        <FileText size={17} />
      </button>
      <button className={btn(panelOpen && panelTab === 'files')} title="文件" onClick={() => setPanel(!(panelOpen && panelTab === 'files'), 'files')}>
        <Folder size={17} />
      </button>
      <button className={btn(panelOpen && panelTab === 'terminal')} title="终端" onClick={() => setPanel(!(panelOpen && panelTab === 'terminal'), 'terminal')}>
        <Terminal size={17} />
      </button>
      <button className={btn(panelOpen && panelTab === 'browser')} title="浏览器" onClick={() => setPanel(!(panelOpen && panelTab === 'browser'), 'browser')}>
        <Globe size={17} />
      </button>
      <button className={btn(panelOpen && panelTab === 'artifact')} title="Artifact 预览" onClick={() => setPanel(!(panelOpen && panelTab === 'artifact'), 'artifact')}>
        <LayoutTemplate size={17} />
      </button>
      <button className={btn(menu)} title="更多" onClick={() => setMenu(!menu)}>
        <MoreVertical size={17} />
      </button>
      {menu && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setMenu(false)} />
          <div className="absolute right-0 top-9 z-40 w-56 overflow-hidden rounded-xl border border-line bg-card py-1 text-[13px] shadow-xl">
            {[
              { icon: <Settings size={14} />, label: '设置', run: () => openSettings() },
              { icon: <RefreshCw size={14} />, label: '重新连接 MCP', run: () => window.luna.mcp.reconnect().then((st) => useStore.setState({ mcp: st })) },
              {
                icon: <MonitorPlay size={14} />,
                label: '打开 Spark 远程浏览器画面',
                run: () => window.luna.browser.newTab(settings.remoteBrowserUrl).then(() => setPanel(true, 'browser'))
              }
            ].map((it) => (
              <button
                key={it.label}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ink-2 hover:bg-bubble hover:text-ink"
                onClick={() => {
                  setMenu(false)
                  it.run()
                }}
              >
                {it.icon} {it.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

export default function App(): JSX.Element {
  const init = useStore((s) => s.init)
  const panelOpen = useStore((s) => s.panelOpen)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const confirm = useStore((s) => s.confirm)
  const annotate = useStore((s) => s.annotate)
  const preview = useStore((s) => s.preview)
  const galleryOpen = useStore((s) => s.galleryOpen)
  const auth = useStore((s) => s.auth)
  const update = useStore((s) => s.update)
  const needLogin = !!auth && auth.enabled && !auth.user
  const mustUpdate = !!update?.mustUpdate

  useEffect(() => {
    init()
  }, [init])

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-page text-ink">
      {/* 标题栏：贯穿整个窗口，左边 Venus，右边图标行，最右 150px 留给窗口控制按钮 */}
      <div className="drag flex h-[38px] shrink-0 items-center bg-side pr-[150px]">
        <div className="flex-1" />
        <TopIcons />
      </div>
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="relative flex min-w-0 flex-1 flex-col">
          <ChatView />
          <PendingMemories />
          <Composer />
        </main>
        {panelOpen && <RightPanel />}
      </div>
      {settingsOpen && <SettingsDialog />}
      {galleryOpen && <ArtifactGallery />}
      {annotate && <ScreenshotAnnotator />}
      {preview && <Lightbox />}
      {confirm && <ConfirmDialog />}
      {mustUpdate ? <UpdateDialog /> : needLogin ? <LoginDialog /> : null}
      <Shortcuts />
    </div>
  )
}
