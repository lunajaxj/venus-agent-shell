import { useState } from 'react'
import { Download, KeyRound, RefreshCw } from 'lucide-react'
import { useStore } from '../store'

/** 启动门：账户登录 */
export function LoginDialog(): JSX.Element {
  const auth = useStore((s) => s.auth)
  const refreshAuth = useStore((s) => s.refreshAuth)
  const [u, setU] = useState('')
  const [p, setP] = useState('')
  const [err, setErr] = useState(auth?.error ?? '')
  const [busy, setBusy] = useState(false)
  const submit = async (): Promise<void> => {
    if (!u.trim() || !p || busy) return
    setBusy(true)
    setErr('')
    try {
      const user = await window.luna.auth.login(u.trim(), p)
      await refreshAuth()
      const s = useStore.getState().settings
      // 显示名跟账户走
      if (user.display && user.display !== s.userName) await useStore.getState().setSettings({ userName: user.display })
    } catch (e: any) {
      setErr(String(e?.message ?? e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-page/80 backdrop-blur-sm">
      <div className="w-[380px] rounded-2xl border border-line bg-card p-6 shadow-2xl">
        <div className="flex items-center gap-2">
          <img src="./icon.png" alt="" className="h-8 w-8 rounded-full" />
          <div className="font-serif text-[20px] font-semibold">登录 Venus</div>
        </div>
        <div className="mt-1 text-[12.5px] text-ink-3">账户由超级管理员在 Spark 上创建</div>
        <input className="mt-4 w-full rounded-lg border border-line bg-page px-3 py-2 text-[14px]" placeholder="用户名" value={u} autoFocus onChange={(e) => setU(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
        <input className="mt-2 w-full rounded-lg border border-line bg-page px-3 py-2 text-[14px]" type="password" placeholder="密码" value={p} onChange={(e) => setP(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
        {err && <div className="mt-2 text-[12.5px] text-red-500">{err}</div>}
        <button className="mt-4 flex w-full items-center justify-center gap-2 rounded-lg bg-accent py-2 text-[14px] font-medium text-white hover:bg-accent-2 disabled:opacity-50" disabled={busy} onClick={submit}>
          <KeyRound size={15} /> {busy ? '登录中…' : '登录'}
        </button>
        <button
          className="mt-3 w-full text-[12px] text-ink-3 hover:text-ink"
          onClick={() => {
            // 服务连不上时允许先以单机模式进入（关闭账户功能），超级管理员以后可以在设置里重新打开
            if (confirm('关闭账户登录，以单机模式使用？（设置 → 账户 可以再打开）')) useStore.getState().setSettings({ authEnabled: false }).then(refreshAuth)
          }}
        >
          连不上账户服务？以单机模式进入
        </button>
      </div>
    </div>
  )
}

/** 启动门：版本低于服务端最低版本，必须更新 */
export function UpdateDialog(): JSX.Element {
  const update = useStore((s) => s.update)
  if (!update) return <></>
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-page/80 backdrop-blur-sm">
      <div className="w-[420px] rounded-2xl border border-line bg-card p-6 shadow-2xl">
        <div className="flex items-center gap-2">
          <Download size={20} className="text-accent" />
          <div className="font-serif text-[20px] font-semibold">需要更新</div>
        </div>
        <div className="mt-2 text-[14px] leading-6">
          当前版本 <b>{update.current}</b> 已经低于最低可用版本 <b>{update.minVersion}</b>，最新版本是 <b>{update.latest}</b>。更新后才能继续使用。
        </div>
        {update.error && <div className="mt-2 text-[12.5px] text-red-500">{update.error}</div>}
        {update.downloading && (
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-bubble">
            <div className="h-full bg-accent transition-all" style={{ width: `${update.percent}%` }} />
          </div>
        )}
        <div className="mt-4 flex gap-2">
          {update.downloaded ? (
            <button className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-accent py-2 text-[14px] font-medium text-white hover:bg-accent-2" onClick={() => window.luna.update.install()}>
              重启并安装 {update.latest}
            </button>
          ) : (
            <button className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-accent py-2 text-[14px] font-medium text-white hover:bg-accent-2 disabled:opacity-50" disabled={update.downloading} onClick={() => window.luna.update.download()}>
              <Download size={15} /> {update.downloading ? `下载中 ${update.percent}%` : '下载更新'}
            </button>
          )}
          <button className="rounded-lg border border-line px-3 py-2 text-[13px] text-ink-2 hover:text-ink" title="重新检查" onClick={() => window.luna.update.check()}>
            <RefreshCw size={15} />
          </button>
        </div>
      </div>
    </div>
  )
}
