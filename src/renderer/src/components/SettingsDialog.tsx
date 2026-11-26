import { useEffect, useState } from 'react'
import { Bot, Brain, Clock, Cpu, Download, FileText, Folder, Globe, ImageUp, KeyRound, Mic, Play, Plus, RefreshCw, Search, Server, Sparkles, Trash2, User, X } from 'lucide-react'
import type { AuthUser } from '@shared/types'
import type { Automation, Settings } from '@shared/types'
import { useStore, type SettingsSection } from '../store'
import MemoryManager from './MemoryManager'
import SparkModePanel from './SparkModePanel'
import SearchSettings from './SearchSettings'

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }): JSX.Element {
  return (
    <label className="block">
      <div className="text-[13px] font-medium text-ink">{label}</div>
      {hint && <div className="text-[12px] text-ink-3">{hint}</div>}
      <div className="mt-1">{children}</div>
    </label>
  )
}

const inputCls = 'w-full rounded-lg border border-line bg-card px-3 py-1.5 text-[13.5px] text-ink focus:border-accent'
const btnCls = 'flex items-center gap-1 rounded-lg border border-line px-3 py-1.5 text-[13px] hover:border-accent hover:text-accent'

const SECTIONS: { key: SettingsSection; label: string; icon: JSX.Element }[] = [
  { key: 'appearance', label: '外观', icon: <User size={14} /> },
  { key: 'account', label: '账户', icon: <KeyRound size={14} /> },
  { key: 'spark', label: 'Spark 模式', icon: <Cpu size={14} /> },
  { key: 'search', label: '联网搜索', icon: <Search size={14} /> },
  { key: 'update', label: '更新', icon: <Download size={14} /> },
  { key: 'model', label: '模型与参数', icon: <Bot size={14} /> },
  { key: 'mcp', label: 'MCP 工具', icon: <Server size={14} /> },
  { key: 'memory', label: '记忆', icon: <Brain size={14} /> },
  { key: 'knowledge', label: '知识库', icon: <FileText size={14} /> },
  { key: 'skills', label: 'Skill', icon: <Sparkles size={14} /> },
  { key: 'automation', label: '自动化', icon: <Clock size={14} /> },
  { key: 'local', label: '本地文件与终端', icon: <Folder size={14} /> },
  { key: 'voice', label: '语音', icon: <Mic size={14} /> },
  { key: 'browser', label: '浏览器', icon: <Globe size={14} /> }
]

export default function SettingsDialog(): JSX.Element {
  const settings = useStore((s) => s.settings)
  const setSettings = useStore((s) => s.setSettings)
  const section = useStore((s) => s.settingsSection)
  const close = (): void => useStore.getState().setSettingsOpen(false)
  const mcp = useStore((s) => s.mcp)
  const [draft, setDraft] = useState<Settings>(settings)
  const [models, setModels] = useState<string[]>([])
  const [modelErr, setModelErr] = useState('')
  const [voices, setVoices] = useState<string[]>([])
  const auth = useStore((s) => s.auth)
  const update = useStore((s) => s.update)
  const [users, setUsers] = useState<AuthUser[]>([])
  const [userErr, setUserErr] = useState('')
  const [newUser, setNewUser] = useState({ username: '', password: '', display: '', role: 'admin' as AuthUser['role'] })
  const [pw, setPw] = useState({ old: '', new1: '', new2: '' })
  const [pwMsg, setPwMsg] = useState('')
  const loadUsers = (): void => {
    setUserErr('')
    window.luna.auth.users().then(setUsers).catch((e) => setUserErr(String(e?.message ?? e)))
  }
  useEffect(() => {
    if (section === 'account' && auth?.user?.role === 'superadmin') loadUsers()
  }, [section, auth?.user?.role])

  useEffect(() => setDraft(settings), [settings])
  const setTab = (k: SettingsSection): void => useStore.setState({ settingsSection: k })
  const set = <K extends keyof Settings>(k: K, v: Settings[K]): void => setDraft((d) => ({ ...d, [k]: v }))

  const testModels = async (): Promise<void> => {
    setModelErr('')
    try {
      const list = await window.luna.models.list(draft.apiBase, draft.apiKey)
      setModels(list)
      useStore.setState({ models: list })
      if (!draft.model && list.length) set('model', list[0])
    } catch (e: any) {
      setModelErr(String(e?.message ?? e))
    }
  }
  const save = async (): Promise<void> => {
    await setSettings(draft)
    close()
  }

  return (
    <div className="fixed bottom-0 left-0 right-0 top-[38px] z-50 flex items-center justify-center bg-black/30" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="flex h-[680px] w-[860px] max-w-[95vw] overflow-hidden rounded-2xl border border-line bg-page shadow-2xl">
        <div className="w-[176px] shrink-0 border-r border-line bg-side p-3">
          <div className="mb-3 px-2 font-serif text-[17px] font-semibold">设置</div>
          {SECTIONS.map((s) => (
            <button key={s.key} className={`mb-0.5 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13.5px] ${section === s.key ? 'bg-bubble text-ink' : 'text-ink-2 hover:bg-bubble/60'}`} onClick={() => setTab(s.key)}>
              {s.icon} {s.label}
            </button>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between px-6 pt-3">
            <div className="text-[15px] font-medium">{SECTIONS.find((s) => s.key === section)?.label}</div>
            <button className="rounded-md p-1 text-ink-3 hover:bg-bubble hover:text-ink" onClick={close}>
              <X size={16} />
            </button>
          </div>
          <div className="flex-1 space-y-4 overflow-y-auto px-6 pb-4 pt-3">
            {section === 'appearance' && (
              <>
                <div className="flex items-center gap-4 rounded-xl border border-line bg-card p-4">
                  <img src={draft.avatar ? `luna-media://media/${draft.avatar.file}` : './icon.png'} alt="" className="rounded-full object-cover" style={{ width: draft.avatarSize * 2, height: draft.avatarSize * 2 }} />
                  <div className="flex-1 space-y-2">
                    <div className="flex gap-2">
                      <button className={btnCls} onClick={async () => { const r = await window.luna.dialog.pickImage(); if (r) set('avatar', r) }}>
                        <ImageUp size={14} /> 选择头像图片
                      </button>
                      {draft.avatar && (
                        <button className={btnCls} onClick={() => set('avatar', null)}>
                          <Trash2 size={14} /> 用回默认
                        </button>
                      )}
                    </div>
                    <Row label={`头像尺寸：${draft.avatarSize} px`}>
                      <input type="range" min={20} max={56} value={draft.avatarSize} onChange={(e) => set('avatarSize', Number(e.target.value))} className="w-full accent-[#d97757]" />
                    </Row>
                  </div>
                </div>
                <Row label="显示名" hint="左下角显示；模型也会知道怎么称呼你">
                  <input className={inputCls} value={draft.userName} onChange={(e) => set('userName', e.target.value)} />
                </Row>
                <Row label="主题">
                  <select className={inputCls} value={draft.theme} onChange={(e) => set('theme', e.target.value as Settings['theme'])}>
                    <option value="system">跟随系统</option>
                    <option value="light">浅色</option>
                    <option value="dark">深色</option>
                  </select>
                </Row>
                <Row label={`聊天字体大小：${Math.round((draft.chatFontScale || 1) * 100)}%`} hint="调整聊天区文字的缩放，保存后生效">
                  <div className="flex items-center gap-2">
                    <button className={btnCls} onClick={() => set('chatFontScale', Math.max(0.7, Math.round(((draft.chatFontScale || 1) - 0.1) * 10) / 10))}>－ 更小</button>
                    <button className={btnCls} onClick={() => set('chatFontScale', 1)}>复位</button>
                    <button className={btnCls} onClick={() => set('chatFontScale', Math.min(1.6, Math.round(((draft.chatFontScale || 1) + 0.1) * 10) / 10))}>＋ 更大</button>
                  </div>
                </Row>
                <Row label="导入 Open WebUI 会话" hint="在 Open WebUI 里「设置 → 数据 → 导出全部对话」得到 JSON 文件，选它导入；每个会话只取当前分支，重复导入会跳过">
                  <button
                    className={btnCls}
                    onClick={async () => {
                      const r = await window.luna.sessions.importOwui()
                      if (!r) return
                      await useStore.getState().refreshSessions()
                      const parts = [`导入 ${r.imported} 个会话`]
                      if (r.skipped) parts.push(`${r.skipped} 个已导入过，跳过`)
                      if (r.empty) parts.push(`${r.empty} 个没有内容`)
                      alert(parts.join('，') + (r.errors.length ? '\n\n读取失败：\n' + r.errors.join('\n') : ''))
                    }}
                  >
                    <Download size={14} /> 选择导出文件…
                  </button>
                </Row>
                <Row label="设置备份" hint="把当前所有设置导出成 JSON 文件，或从文件导入（导入会覆盖当前设置并重连）">
                  <div className="flex gap-2">
                    <button className={btnCls} onClick={async () => { const p = await window.luna.settings.export(); if (p) alert('已导出到：' + p) }}>
                      <Download size={14} /> 导出设置
                    </button>
                    <button className={btnCls} onClick={async () => { const r = await window.luna.settings.import(); if (r && 'error' in r) { alert('导入失败：' + r.error); return } if (r) { setDraft(r as Settings); await useStore.getState().applyTheme(); alert('已导入设置') } }}>
                      <ImageUp size={14} /> 导入设置
                    </button>
                  </div>
                </Row>
                <Row label="清空所有会话" hint="删除全部对话记录，不可恢复（设置、记忆、文稿不受影响）">
                  <button
                    className="flex items-center gap-1 rounded-lg border border-red-400/50 px-3 py-1.5 text-[13px] text-red-500 hover:bg-red-500/10"
                    onClick={async () => {
                      if (!confirm('确定删除所有会话？此操作不可恢复。')) return
                      await window.luna.sessions.deleteAll()
                      // 当前会话也被删了：先置空再新建，不依赖 newSession 的"空会话复用"早退（否则 current 会一直指向一个不存在的 id）
                      useStore.setState({ current: null })
                      await useStore.getState().refreshSessions()
                      await useStore.getState().newSession()
                      alert('已清空所有会话。')
                    }}
                  >
                    <Trash2 size={14} /> 清空所有会话
                  </button>
                </Row>
              </>
            )}

            {section === 'account' && (
              <>
                <Row label="启用账户登录" hint="启用后每次启动都要登录 Spark A 上的账户服务（luna-mcp /auth）；关掉 = 单机模式">
                  <input type="checkbox" checked={draft.authEnabled} onChange={(e) => set('authEnabled', e.target.checked)} />
                </Row>
                <Row label="账户服务地址" hint="留空 = 用 MCP 工具里 spark 的主机（http://主机:8800）">
                  <input className={inputCls} value={draft.authUrl} placeholder="http://10.0.0.11:8800" onChange={(e) => set('authUrl', e.target.value)} />
                </Row>
                <div className="rounded-xl border border-line bg-card p-3 text-[13px]">
                  {auth?.user ? (
                    <div className="flex items-center gap-2">
                      <span>
                        当前登录：<b>{auth.user.display}</b>（{auth.user.username}，{auth.user.role === 'superadmin' ? '超级管理员' : auth.user.role === 'admin' ? '管理员' : '普通用户'}）
                      </span>
                      <div className="flex-1" />
                      <button className={btnCls} onClick={() => window.luna.auth.logout().then(() => useStore.getState().refreshAuth())}>
                        退出登录
                      </button>
                    </div>
                  ) : (
                    <div className="text-ink-3">未登录{auth?.error ? `：${auth.error}` : ''}</div>
                  )}
                </div>
                {auth?.user && (
                  <div className="space-y-2 rounded-xl border border-line bg-card p-3">
                    <div className="text-[13px] font-medium">修改密码</div>
                    <div className="grid grid-cols-3 gap-2">
                      <input className={inputCls} type="password" placeholder="原密码" value={pw.old} onChange={(e) => setPw({ ...pw, old: e.target.value })} />
                      <input className={inputCls} type="password" placeholder="新密码（≥6 位）" value={pw.new1} onChange={(e) => setPw({ ...pw, new1: e.target.value })} />
                      <input className={inputCls} type="password" placeholder="再输一次" value={pw.new2} onChange={(e) => setPw({ ...pw, new2: e.target.value })} />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        className={btnCls}
                        onClick={async () => {
                          if (pw.new1 !== pw.new2) return setPwMsg('两次新密码不一致')
                          try {
                            await window.luna.auth.password(pw.old, pw.new1)
                            setPwMsg('已修改')
                            setPw({ old: '', new1: '', new2: '' })
                          } catch (e: any) {
                            setPwMsg(String(e?.message ?? e))
                          }
                        }}
                      >
                        修改
                      </button>
                      <span className="text-[12px] text-ink-3">{pwMsg}</span>
                    </div>
                  </div>
                )}
                {auth?.user?.role === 'superadmin' && (
                  <div className="space-y-2 rounded-xl border border-line bg-card p-3">
                    <div className="flex items-center gap-2 text-[13px] font-medium">
                      用户管理（超级管理员）
                      <button className="rounded p-1 text-ink-3 hover:text-ink" onClick={loadUsers}>
                        <RefreshCw size={13} />
                      </button>
                      <span className="text-[12px] font-normal text-red-500">{userErr}</span>
                    </div>
                    {users.map((u) => (
                      <div key={u.username} className="flex items-center gap-2 rounded-lg border border-line px-2 py-1.5 text-[13px]">
                        <span className="w-24 shrink-0 truncate font-mono">{u.username}</span>
                        <span className="w-20 shrink-0 truncate">{u.display}</span>
                        <select
                          className={inputCls + ' w-32'}
                          value={u.role}
                          disabled={u.username === auth.user?.username}
                          onChange={(e) => window.luna.auth.upsert({ username: u.username, role: e.target.value, display: u.display, enabled: u.enabled }).then(loadUsers).catch((e2) => setUserErr(String(e2?.message ?? e2)))}
                        >
                          <option value="superadmin">超级管理员</option>
                          <option value="admin">管理员</option>
                          <option value="user">普通用户</option>
                        </select>
                        <label className="flex items-center gap-1">
                          <input type="checkbox" checked={u.enabled} disabled={u.username === auth.user?.username} onChange={(e) => window.luna.auth.upsert({ username: u.username, role: u.role, display: u.display, enabled: e.target.checked }).then(loadUsers)} />
                          启用
                        </label>
                        <button
                          className={btnCls + ' shrink-0 whitespace-nowrap px-2 py-1'}
                          title="重置密码"
                          onClick={() => {
                            const p = prompt(`给 ${u.username} 设置新密码（≥6 位）`)
                            if (p) window.luna.auth.upsert({ username: u.username, role: u.role, display: u.display, enabled: u.enabled, password: p }).then(loadUsers).catch((e2) => setUserErr(String(e2?.message ?? e2)))
                          }}
                        >
                          重置密码
                        </button>
                        <div className="flex-1" />
                        <span className="text-[11px] text-ink-3">{u.last_login ? '上次登录 ' + new Date(u.last_login * 1000).toLocaleString('zh-CN', { hour12: false }) : '从未登录'}</span>
                        <button className="rounded p-1 text-ink-3 hover:text-red-500 disabled:opacity-30" disabled={u.username === auth.user?.username} onClick={() => confirm(`删除用户 ${u.username}？`) && window.luna.auth.delete(u.username).then(loadUsers).catch((e2) => setUserErr(String(e2?.message ?? e2)))}>
                          <Trash2 size={14} />
                        </button>
                      </div>
                    ))}
                    <div className="flex items-center gap-2">
                      <input className={inputCls + ' w-28'} placeholder="用户名" value={newUser.username} onChange={(e) => setNewUser({ ...newUser, username: e.target.value })} />
                      <input className={inputCls + ' w-28'} placeholder="显示名" value={newUser.display} onChange={(e) => setNewUser({ ...newUser, display: e.target.value })} />
                      <input className={inputCls + ' w-32'} type="password" placeholder="密码" value={newUser.password} onChange={(e) => setNewUser({ ...newUser, password: e.target.value })} />
                      <select className={inputCls + ' w-28'} value={newUser.role} onChange={(e) => setNewUser({ ...newUser, role: e.target.value as AuthUser['role'] })}>
                        <option value="admin">管理员</option>
                        <option value="user">普通用户</option>
                        <option value="superadmin">超级管理员</option>
                      </select>
                      <button
                        className={btnCls}
                        onClick={() =>
                          window.luna.auth
                            .upsert({ username: newUser.username, password: newUser.password, role: newUser.role, display: newUser.display || newUser.username, enabled: true })
                            .then(() => {
                              setNewUser({ username: '', password: '', display: '', role: 'admin' })
                              loadUsers()
                            })
                            .catch((e2) => setUserErr(String(e2?.message ?? e2)))
                        }
                      >
                        <Plus size={13} /> 添加
                      </button>
                    </div>
                    <div className="text-[12px] text-ink-3">管理员可以用全部功能；普通用户同样可用，只是不能管理账户。账户数据在 Spark A 的 luna-mcp 容器里（data/users.json）。</div>
                  </div>
                )}
              </>
            )}

            {section === 'spark' && (
              <>
                <div className="text-[12.5px] text-ink-3">一键切换两台 Spark 的模式（调用 A 上的 modeapi :6084）。切换约 7～20 分钟，期间模型接口不可用；切换中每 5 秒自动刷新进度。</div>
                <div className="grid grid-cols-2 gap-3">
                  <Row label="modeapi 地址">
                    <input className={inputCls} value={draft.sparkModeUrl} onChange={(e) => set('sparkModeUrl', e.target.value)} />
                  </Row>
                  <Row label="令牌" hint="Spark A 的 ~/tp2/modeapi.token">
                    <input className={inputCls} type="password" value={draft.sparkModeToken} onChange={(e) => set('sparkModeToken', e.target.value)} />
                  </Row>
                </div>
                <SparkModePanel beforeSwitch={() => setSettings(draft)} />
              </>
            )}

            {section === 'search' && <SearchSettings />}

            {section === 'update' && (
              <>
                <div className="rounded-xl border border-line bg-card p-3 text-[13px]">
                  <div>当前版本：<b>{update?.current ?? '…'}</b>　最新版本：<b>{update?.latest || '未知'}</b>　最低可用版本：{update?.minVersion || '未设置'}</div>
                  <div className="mt-1 text-[12px] text-ink-3">更新源：{update?.feed || '（由 MCP 工具里 spark 的主机决定）'}</div>
                  {update?.error && <div className="mt-1 text-[12px] text-red-500">{update.error}</div>}
                  <div className="mt-2 flex gap-2">
                    <button className={btnCls} onClick={() => window.luna.update.check()}>
                      <RefreshCw size={13} /> 检查更新
                    </button>
                    {update?.available && !update.downloaded && (
                      <button className={btnCls} disabled={update.downloading} onClick={() => window.luna.update.download()}>
                        <Download size={13} /> {update.downloading ? `下载中 ${update.percent}%` : `下载 ${update.latest}`}
                      </button>
                    )}
                    {update?.downloaded && (
                      <button className="rounded-lg bg-accent px-3 py-1.5 text-[13px] text-white" onClick={() => window.luna.update.install()}>
                        重启安装
                      </button>
                    )}
                  </div>
                </div>
                <div className="text-[12.5px] text-ink-3">发布新版本：开发机上 npm run dist，然后 bash mcp-tools/deploy/publish.sh（可用 MIN_VERSION=x.y.z 指定低于该版本必须更新）。用户启动时低于最低版本会被拦住，只能点更新。</div>
              </>
            )}

            {section === 'model' && (
              <>
                <Row label="接口地址" hint="OpenAI 兼容，例如 vLLM 的 http://10.0.0.11:8000/v1">
                  <input className={inputCls} value={draft.apiBase} onChange={(e) => set('apiBase', e.target.value)} />
                </Row>
                <Row label="API key" hint="vLLM 没设鉴权时随便填">
                  <input className={inputCls} value={draft.apiKey} onChange={(e) => set('apiKey', e.target.value)} />
                </Row>
                <Row label="模型" hint="从 /v1/models 读取">
                  <div className="flex gap-2">
                    <select className={inputCls} value={draft.model} onChange={(e) => set('model', e.target.value)}>
                      {draft.model && !models.includes(draft.model) && <option value={draft.model}>{draft.model}</option>}
                      {models.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                    <button className={btnCls + ' shrink-0'} onClick={testModels}>
                      <RefreshCw size={13} /> 读取模型
                    </button>
                  </div>
                  {modelErr && <div className="mt-1 text-[12px] text-red-500">{modelErr}</div>}
                </Row>
                <div className="grid grid-cols-5 gap-3">
                  <Row label="max_tokens">
                    <input className={inputCls} type="number" value={draft.maxTokens} onChange={(e) => set('maxTokens', Number(e.target.value))} />
                  </Row>
                  <Row label="temperature">
                    <input className={inputCls} type="number" step="0.05" value={draft.temperature} onChange={(e) => set('temperature', Number(e.target.value))} />
                  </Row>
                  <Row label="top_p">
                    <input className={inputCls} type="number" step="0.05" value={draft.top_p} onChange={(e) => set('top_p', Number(e.target.value))} />
                  </Row>
                  <Row label="presence_penalty" hint="0 = 不传">
                    <input className={inputCls} type="number" step="0.05" value={draft.presence_penalty} onChange={(e) => set('presence_penalty', Number(e.target.value))} />
                  </Row>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Row label="每轮最多工具循环次数" hint="防止模型无限调用工具">
                    <input className={inputCls} type="number" value={draft.maxToolRounds} onChange={(e) => set('maxToolRounds', Number(e.target.value))} />
                  </Row>
                  <Row label="模型无响应超时（秒）" hint="流式请求这么久没收到任何字节就中断报错，免得 vLLM 卡住时一直转圈；长 prompt 预填也很少超过 3 分钟">
                    <input className={inputCls} type="number" min={30} max={3600} value={draft.llmIdleSeconds} onChange={(e) => set('llmIdleSeconds', Number(e.target.value))} />
                  </Row>
                  <Row label="运行日志" hint="每步请求的 tokens、用时、finish、报错，忽然停了先看这里（保留 14 天）">
                    <button className="rounded-lg border border-line px-3 py-1.5 text-[13px] text-ink-2 hover:border-accent hover:text-accent" onClick={() => window.luna.app.revealLog()}>打开运行日志</button>
                  </Row>
                  <Row label="新会话默认开启思考">
                    <input type="checkbox" checked={draft.thinking} onChange={(e) => set('thinking', e.target.checked)} />
                  </Row>
                  <Row label="做完时桌面右下角弹通知" hint="Venus 窗口不在最前面时才弹，点通知回到那个会话">
                    <input type="checkbox" checked={draft.notifyOnDone} onChange={(e) => set('notifyOnDone', e.target.checked)} />
                  </Row>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Row label="上下文压缩阈值（tokens）" hint="上一轮 prompt 超过它就把早前对话总结成摘要">
                    <input className={inputCls} type="number" value={draft.compactThreshold} onChange={(e) => set('compactThreshold', Number(e.target.value))} />
                  </Row>
                  <Row label="压缩时保留最近几轮">
                    <input className={inputCls} type="number" value={draft.compactKeep} onChange={(e) => set('compactKeep', Number(e.target.value))} />
                  </Row>
                </div>
                <Row label="工具结果保留最近几步" hint="多步任务里，比这更早的工具结果、写文件的大段内容、回灌的截图在发给模型时换成一行摘要（会话记录不变）；50 步的抓包任务上下文能稳定在三四万 tokens">
                  <input className={inputCls} type="number" min={1} max={50} value={draft.toolResultKeepSteps} onChange={(e) => set('toolResultKeepSteps', Number(e.target.value))} />
                </Row>
                <Row label="系统提示词" hint="记忆、知识库说明会自动追加在后面">
                  <textarea className={inputCls + ' h-28 resize-y'} value={draft.systemPrompt} onChange={(e) => set('systemPrompt', e.target.value)} />
                </Row>
                <Row label="写作要求" hint="写文稿时附加给模型；留空用内置的去 AI 腔规则（不用「不是…而是」、破折号、套话等）。字数要求会从你的话里自动识别，不够会自动续写">
                  <textarea className={inputCls + ' h-28 resize-y'} value={draft.writingStyle} placeholder="留空 = 内置规则" onChange={(e) => set('writingStyle', e.target.value)} />
                </Row>
              </>
            )}

            {section === 'mcp' && (
              <>
                <div className="text-[12.5px] text-ink-3">Streamable HTTP 地址。spark = Spark A 上的工具服务（生图、浏览、沙箱等），playwright = 官方 @playwright/mcp。保存后自动重连。另有内置工具 memory_search / memory_save / memory_update / memory_delete、knowledge_search 等不走 MCP。</div>
                {draft.mcpServers.map((srv, i) => {
                  const st = mcp.find((m) => m.name === srv.name)
                  return (
                    <div key={i} className="rounded-xl border border-line bg-card p-3">
                      <div className="flex items-center gap-2">
                        <input className={inputCls + ' w-32'} value={srv.name} placeholder="名称" onChange={(e) => set('mcpServers', draft.mcpServers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                        <input className={inputCls} value={srv.url} placeholder="http://host:port/mcp" onChange={(e) => set('mcpServers', draft.mcpServers.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)))} />
                        <label className="flex shrink-0 items-center gap-1 text-[13px]">
                          <input type="checkbox" checked={srv.enabled} onChange={(e) => set('mcpServers', draft.mcpServers.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x)))} />
                          启用
                        </label>
                        <button className="rounded p-1 text-ink-3 hover:text-red-500" onClick={() => set('mcpServers', draft.mcpServers.filter((_, j) => j !== i))}>
                          <Trash2 size={14} />
                        </button>
                      </div>
                      <div className="mt-1 text-[12px] text-ink-3">{st ? (st.connected ? `已连接，${st.tools} 个工具` : `未连接：${st.error ?? ''}`) : '（保存后连接）'}</div>
                    </div>
                  )
                })}
                <Row label="不交给模型的工具（逗号分隔）" hint="默认隐藏 spark-b 浏览器抽屉和 spark-agent 文件中继那几个工具，因为桌面端有本机实现（browser_read、list_local_dir 等）">
                  <input className={inputCls} value={draft.hiddenTools.join(', ')} onChange={(e) => set('hiddenTools', e.target.value.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean))} />
                </Row>
                <div className="flex gap-2">
                  <button className={btnCls} onClick={() => set('mcpServers', [...draft.mcpServers, { name: '', url: '', enabled: true }])}>
                    <Plus size={13} /> 添加
                  </button>
                  <button className={btnCls} onClick={() => window.luna.mcp.reconnect().then((st) => useStore.setState({ mcp: st }))}>
                    <RefreshCw size={13} /> 重新连接
                  </button>
                </div>
              </>
            )}

            {section === 'memory' && (
              <>
                <div className="text-[12.5px] text-ink-3">每条记忆是一个 md 文件。每次对话都带上一份简短索引（每条一行），再按你这条消息的关键词取最相关的几条全文；你纠正它、说"记住…""以后不要…"时，模型会先查重再记成"纠正"类。下面的修改即时生效；两个开关要点保存。</div>
                <div className="grid grid-cols-2 gap-3">
                  <Row label="出错后自动复盘" hint="一轮里工具报错或你否定了结果，后台让模型总结教训，放进待确认">
                    <input type="checkbox" checked={draft.memoryReflect} onChange={(e) => set('memoryReflect', e.target.checked)} />
                  </Row>
                  <Row label="每轮最多带几条相关记忆全文" hint="1~5，越多越占上下文">
                    <input className={inputCls + ' w-24'} type="number" min={1} max={5} value={draft.memoryInject} onChange={(e) => set('memoryInject', Math.max(1, Math.min(5, Number(e.target.value) || 4)))} />
                  </Row>
                </div>
                <MemoryManager />
              </>
            )}

            {section === 'knowledge' && (
              <>
                <div className="text-[12.5px] text-ink-3">登记本机的文本资料（txt / md / csv / json / 代码等）。启用后模型拿到内置工具 knowledge_search，问到你的资料时会按关键词检索命中的段落，不会整篇塞进对话。</div>
                {draft.knowledgeFiles.map((f, i) => (
                  <div key={f.path} className="flex items-center gap-2 rounded-xl border border-line bg-card px-3 py-2 text-[13px]">
                    <input type="checkbox" checked={f.enabled} onChange={(e) => set('knowledgeFiles', draft.knowledgeFiles.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x)))} />
                    <span className="min-w-0 flex-1 truncate" title={f.path}>
                      {f.path}
                    </span>
                    <button className="rounded p-1 text-ink-3 hover:text-red-500" onClick={() => set('knowledgeFiles', draft.knowledgeFiles.filter((_, j) => j !== i))}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
                <button
                  className={btnCls}
                  onClick={async () => {
                    const paths = await window.luna.dialog.pickFiles()
                    const known = new Set(draft.knowledgeFiles.map((f) => f.path))
                    set('knowledgeFiles', [...draft.knowledgeFiles, ...paths.filter((p) => !known.has(p)).map((p) => ({ path: p, enabled: true }))])
                  }}
                >
                  <Plus size={13} /> 添加文件
                </button>
              </>
            )}

            {section === 'skills' && (
              <>
                <div className="text-[12.5px] text-ink-3">在输入框里打 "/" 选择，或点输入框的 ✦ 按钮；选中后提示词模板填进输入框，接着写内容再发送。</div>
                {draft.skills.map((k, i) => (
                  <div key={i} className="space-y-2 rounded-xl border border-line bg-card p-3">
                    <div className="flex items-center gap-2">
                      <span className="text-ink-3">/</span>
                      <input className={inputCls + ' w-36'} value={k.name} placeholder="名称" onChange={(e) => set('skills', draft.skills.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                      <input className={inputCls} value={k.description} placeholder="一句话说明" onChange={(e) => set('skills', draft.skills.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))} />
                      <button className="rounded p-1 text-ink-3 hover:text-red-500" onClick={() => set('skills', draft.skills.filter((_, j) => j !== i))}>
                        <Trash2 size={14} />
                      </button>
                    </div>
                    <textarea className={inputCls + ' h-20 resize-y'} value={k.prompt} placeholder="提示词模板" onChange={(e) => set('skills', draft.skills.map((x, j) => (j === i ? { ...x, prompt: e.target.value } : x)))} />
                  </div>
                ))}
                <button className={btnCls} onClick={() => set('skills', [...draft.skills, { name: '', description: '', prompt: '' }])}>
                  <Plus size={13} /> 添加 Skill
                </button>
              </>
            )}

            {section === 'automation' && (
              <>
                <div className="text-[12.5px] text-ink-3">到点自动新建一个会话发送提示词，Agent 照常调用工具；结果在侧栏里以 ⏰ 开头的会话查看。应用需要开着。</div>
                <Row label="接口回归每天几点跑" hint="对 api_save 保存的全部接口重放一次（凭据用占位符注入），响应结构（字段集合、类型）和上次快照不一样时弹系统通知；留空 = 不自动跑。对话里随时可用 api_check(all)">
                  <input className={inputCls} placeholder="例如 08:30，留空不跑" value={draft.apiCheckDaily} onChange={(e) => set('apiCheckDaily', e.target.value)} />
                </Row>
                {draft.automations.map((a, i) => {
                  const up = (patch: Partial<Automation>): void => set('automations', draft.automations.map((x, j) => (j === i ? { ...x, ...patch } : x)))
                  return (
                    <div key={a.id} className="space-y-2 rounded-xl border border-line bg-card p-3">
                      <div className="flex items-center gap-2">
                        <input type="checkbox" checked={a.enabled} onChange={(e) => up({ enabled: e.target.checked })} />
                        <input className={inputCls + ' w-40'} value={a.name} placeholder="任务名" onChange={(e) => up({ name: e.target.value })} />
                        <select className={inputCls + ' w-28'} value={a.type} onChange={(e) => up({ type: e.target.value as Automation['type'] })}>
                          <option value="daily">每天</option>
                          <option value="interval">每隔</option>
                        </select>
                        {a.type === 'daily' ? (
                          <input className={inputCls + ' w-28'} type="time" value={a.time} onChange={(e) => up({ time: e.target.value })} />
                        ) : (
                          <span className="flex items-center gap-1 text-[13px]">
                            <input className={inputCls + ' w-20'} type="number" min={1} value={a.minutes} onChange={(e) => up({ minutes: Number(e.target.value) })} /> 分钟
                          </span>
                        )}
                        <div className="flex-1" />
                        <button className={btnCls} title="立即运行一次（会先保存设置）" onClick={async () => { await setSettings(draft); await window.luna.automation.run(a.id); close() }}>
                          <Play size={13} /> 运行
                        </button>
                        <button className="rounded p-1 text-ink-3 hover:text-red-500" onClick={() => set('automations', draft.automations.filter((_, j) => j !== i))}>
                          <Trash2 size={14} />
                        </button>
                      </div>
                      <textarea className={inputCls + ' h-20 resize-y'} value={a.prompt} placeholder="要发送的提示词，例如：打开 https://news.ycombinator.com 把前 5 条标题翻译成中文" onChange={(e) => up({ prompt: e.target.value })} />
                      {a.lastRun ? <div className="text-[12px] text-ink-3">上次运行：{new Date(a.lastRun).toLocaleString('zh-CN', { hour12: false })}</div> : null}
                    </div>
                  )
                })}
                <button className={btnCls} onClick={() => set('automations', [...draft.automations, { id: String(Date.now()), name: '', prompt: '', type: 'daily', time: '09:00', minutes: 60, enabled: true }])}>
                  <Plus size={13} /> 添加任务
                </button>
              </>
            )}

            {section === 'local' && (
              <>
                <div className="text-[12.5px] text-ink-3">模型通过内置工具 list_local_dir / read_local_file / search_local_files 读取这台电脑上的文件（只读），范围限定在下面的目录里。文件面板也从这些目录开始浏览。</div>
                {draft.localRoots.map((r, i) => (
                  <div key={r + i} className="flex items-center gap-2 rounded-xl border border-line bg-card px-3 py-2 text-[13px]">
                    <Folder size={14} className="text-accent" />
                    <span className="min-w-0 flex-1 truncate">{r}</span>
                    <button className="rounded p-1 text-ink-3 hover:text-red-500" onClick={() => set('localRoots', draft.localRoots.filter((_, j) => j !== i))}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
                <button
                  className={btnCls}
                  onClick={async () => {
                    const d = await window.luna.dialog.pickFolder()
                    if (d && !draft.localRoots.includes(d)) set('localRoots', [...draft.localRoots, d])
                  }}
                >
                  <Plus size={13} /> 添加目录
                </button>
                <Row label="文稿保存目录" hint="文稿面板的文章都存成 md 文件放在这里，留空 = 文档\\Venus\\文稿。改了目录只影响之后新建的文稿">
                  <input className={inputCls} value={draft.docsDir} placeholder="留空 = 文档\Venus\文稿" onChange={(e) => set('docsDir', e.target.value)} />
                </Row>
                <Row label="浏览器下载目录" hint="右侧浏览器里网页触发的下载（导出报表等）不弹另存为，直接存到这里，模型用 browser_downloads 能看到；留空 = %APPDATA%\Venus\luna\downloads">
                  <div className="flex gap-2">
                    <input className={inputCls} value={draft.downloadDir} placeholder="留空 = 应用数据目录\luna\downloads" onChange={(e) => set('downloadDir', e.target.value)} />
                    <button
                      className={btnCls + ' shrink-0'}
                      onClick={async () => {
                        const d = await window.luna.dialog.pickFolder()
                        if (d) set('downloadDir', d)
                      }}
                    >
                      <Folder size={13} /> 选择文件夹
                    </button>
                  </div>
                </Row>
                <Row label="本机 ComfyUI 地址" hint="家里机器上的 ComfyUI（本机生图工具 local_image_generate）；留空 = 不启用">
                  <input className={inputCls} value={draft.localComfyUrl} placeholder="http://127.0.0.1:8188" onChange={(e) => set('localComfyUrl', e.target.value)} />
                </Row>
                <Row label="本机 ComfyUI 的 loras 目录" hint="LoRA 一键安装放到「这台电脑」时用（家里电脑是 D:\\VenusAI\\models\\loras）；目录不存在就只装到 Spark">
                  <input className={inputCls} value={draft.localLoraDir} placeholder="D:\VenusAI\models\loras" onChange={(e) => set('localLoraDir', e.target.value)} />
                </Row>
                <Row label="Civitai API token" hint="LoRA 一键安装下载要登录的模型时用（civitai.com → 账户设置 → API Keys）。也可以不填，在右侧内嵌浏览器里登录 civitai.com。只发给 civitai.com，不会出现在对话里">
                  <input className={inputCls} type="password" value={draft.civitaiToken} placeholder="留空 = 用内嵌浏览器的登录状态" onChange={(e) => set('civitaiToken', e.target.value)} />
                </Row>
                <Row label="终端面板使用的 shell">
                  <select className={inputCls} value={draft.shell} onChange={(e) => set('shell', e.target.value as Settings['shell'])}>
                    <option value="powershell">PowerShell</option>
                    <option value="cmd">cmd</option>
                    <option value="bash">Git Bash</option>
                  </select>
                </Row>
                <Row label="Claude Code 可执行文件" hint="claude_code 工具（把编程任务交给 Claude Code，用的是同一个本地模型）。留空 = 自动找桌面版 Claude 自带的 %APPDATA%/Claude/claude-code/<版本>/claude.exe。它的配置目录独立，不会碰你平时用的 Claude">
                  <input className={inputCls} value={draft.claudeCodeExe} placeholder="留空 = 自动" onChange={(e) => set('claudeCodeExe', e.target.value)} />
                </Row>
                <Row label="Claude Code 允许直接执行的命令" hint="每行一条，Claude Code 的 allowedTools 写法：Bash(git:*) 表示 git 开头的命令。文件编辑一律自动放行；不在列表里的命令会被拦下并在结果里列出">
                  <textarea className={inputCls} rows={5} value={draft.claudeCodeAllow.join('\n')} onChange={(e) => set('claudeCodeAllow', e.target.value.split('\n').map((s) => s.trim()).filter(Boolean))} />
                </Row>
              </>
            )}

            {section === 'voice' && (
              <>
                <Row label="朗读接口（TTS）" hint="OpenAI 兼容 /v1/audio/speech；默认是 Spark A 上的 CosyVoice（:8880）。留空 = 用 Windows 系统语音">
                  <input className={inputCls} value={draft.ttsUrl} onChange={(e) => set('ttsUrl', e.target.value)} />
                </Row>
                <Row label="音色" hint="CosyVoice 的 /v1/audio/voices 里的名字；留空用默认">
                  <div className="flex gap-2">
                    <input className={inputCls} value={draft.ttsVoice} onChange={(e) => set('ttsVoice', e.target.value)} list="venus-voices" />
                    <datalist id="venus-voices">
                      {voices.map((v) => (
                        <option key={v} value={v} />
                      ))}
                    </datalist>
                    <button className={btnCls + ' shrink-0'} onClick={() => window.luna.audio.voices().then(setVoices)}>
                      <RefreshCw size={13} /> 读取音色
                    </button>
                    <button className={btnCls + ' shrink-0'} onClick={() => useStore.getState().speak('你好，我是 Venus，这是朗读测试。')}>
                      试听
                    </button>
                  </div>
                  {voices.length > 0 && <div className="mt-1 text-[12px] text-ink-3">{voices.join('、')}</div>}
                </Row>
                <Row label="语音识别接口（STT）" hint="OpenAI 兼容 /v1/audio/transcriptions（whisper 格式）。默认是 Spark A 上的 SenseVoice 服务（:8890，中英粤日韩自动识别）；清空则麦克风按钮不可用">
                  <input className={inputCls} value={draft.sttUrl} placeholder="例如 http://10.0.0.11:8890/v1/audio/transcriptions" onChange={(e) => set('sttUrl', e.target.value)} />
                </Row>
              </>
            )}

            {section === 'browser' && (
              <>
                <Row label="mitmproxy 流文件 / 事件地址" hint="手机等自己设备的流量：mitmdump -w 保存的流文件或 HAR 的本机路径（要在允许访问的目录里），或 mitmweb 的地址 http://<主机>:8081；对话里 mitm_import 不带参数时读这里。证书安装见 mitmproxy 官方文档">
                  <input className={inputCls} placeholder="D:\\capture\\phone.mitm 或 http://192.168.1.5:8081" value={draft.mitmSource} onChange={(e) => set('mitmSource', e.target.value)} />
                </Row>
                <Row label="内嵌浏览器代理" hint="Spark A 上的代理：10.0.0.11:7890（ZeroTier）或 192.168.1.11:7890（局域网）；192.168.100.1 是两台 Spark 之间的直连地址，电脑连不到。留空 = 用系统代理">
                  <input className={inputCls} value={draft.proxy} onChange={(e) => set('proxy', e.target.value)} />
                </Row>
                <Row label="不走代理的地址" hint="分号分隔">
                  <input className={inputCls} value={draft.proxyBypass} onChange={(e) => set('proxyBypass', e.target.value)} />
                </Row>
                <Row label="连通性测试" hint="用当前代理访问一个测试地址，看通不通、延迟多少（先保存代理设置再测）">
                  <button
                    className={btnCls}
                    onClick={async () => {
                      await setSettings(draft)
                      const r = await window.luna.browser.testProxy()
                      alert(r.ok ? `连通正常，延迟 ${r.ms} ms` : `连不通：${r.error ?? '未知错误'}`)
                    }}
                  >
                    <Globe size={14} /> 测试连接
                  </button>
                </Row>
                <Row label="Spark 远程浏览器画面（noVNC）" hint="浏览器面板菜单里「打开 Spark 远程浏览器画面」用的地址，即 spark-b 上 Agent 实际操作的浏览器；手动登录网站、过验证码时用">
                  <input className={inputCls} value={draft.remoteBrowserUrl} onChange={(e) => set('remoteBrowserUrl', e.target.value)} />
                </Row>
              </>
            )}
          </div>
          <div className="flex justify-end gap-2 border-t border-line px-6 py-3">
            <button className="rounded-lg px-4 py-1.5 text-[13.5px] text-ink-2 hover:bg-bubble" onClick={close}>
              取消
            </button>
            <button className="rounded-lg bg-accent px-4 py-1.5 text-[13.5px] font-medium text-white hover:bg-accent-2" onClick={save}>
              保存
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
