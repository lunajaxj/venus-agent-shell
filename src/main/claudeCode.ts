/**
 * claude_code 内置工具的运行器：把一个编程任务交给 Claude Code（claude.exe -p）在本机某个项目目录里执行。
 *
 * - 后端指向 Venus 当前用的 vLLM（设置里的 apiBase / model），走 vLLM 原生的 Anthropic /v1/messages 接口，
 *   所以 Claude Code 用的就是 Spark 上这同一个本地模型。
 * - 配置目录独立：userData/luna/claude-code。登录态、设置、会话历史都在这里，不读也不写用户自己的
 *   ~/.claude 和 ~/.claude.json，正常的 Claude 桌面版和订阅不受影响。
 * - 二进制复用桌面版 Claude 自带的 %APPDATA%/Claude/claude-code/<版本>/claude.exe（取最新的），
 *   也可以在设置里指定路径，或用官方安装器装的 ~/.local/bin/claude.exe。
 * - 输出用 --output-format stream-json 逐行解析：每次工具调用推一行状态（给工具卡片），
 *   最后的 result 事件作为工具结果返回；被权限拦下的调用一并列出。
 */
import { execFile, execFileSync, spawn } from 'child_process'
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'fs'
import { join, sep } from 'path'
import { listModels, maxModelLen } from './llm'
import { dataDir, getSettings } from './settings'

export interface RunOptions {
  task: string
  /** 项目根目录（已经过 allowed() 检查的绝对路径） */
  cwd: string
  /** 不经确认可执行的工具（Claude Code 的 allowedTools 写法）；不传用设置里的 */
  allow?: string[]
  maxTurns?: number
  signal?: AbortSignal
  onStatus?: (s: string) => void
}

export interface RunResult {
  text: string
  turns: number
  seconds: number
  isError: boolean
  /** 被权限拦下的调用，如 Bash(git push) */
  denials: string[]
  /** 任务里改过的文件（git status --short，不是 git 仓库就为空） */
  gitStatus: string
}

/** 一个任务最多跑多久 */
const MAX_MS = 45 * 60_000

function walk(dir: string, depth: number, fn: (p: string) => void): void {
  if (depth < 0) return
  let items: import('fs').Dirent[]
  try {
    items = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const it of items) {
    const p = join(dir, it.name)
    if (it.isDirectory()) walk(p, depth - 1, fn)
    else if (it.isFile()) fn(p)
  }
}

/** 找 claude.exe：设置里指定的 > 桌面版自带（最新的） > 官方安装器 > PATH */
export function findExe(): string | null {
  const custom = getSettings().claudeCodeExe?.trim()
  if (custom) return existsSync(custom) ? custom : null
  const found: { path: string; mtime: number }[] = []
  const dirs = new Set<string>()
  if (process.env.APPDATA) dirs.add(join(process.env.APPDATA, 'Claude', 'claude-code'))
  if (process.env.USERPROFILE) dirs.add(join(process.env.USERPROFILE, 'AppData', 'Roaming', 'Claude', 'claude-code'))
  for (const d of dirs) {
    if (!existsSync(d)) continue
    walk(d, 3, (p) => {
      if (p.toLowerCase().endsWith(sep + 'claude.exe')) {
        try {
          found.push({ path: p, mtime: statSync(p).mtimeMs })
        } catch {
          /* 读不到就跳过 */
        }
      }
    })
  }
  found.sort((a, b) => b.mtime - a.mtime)
  if (found.length) return found[0].path
  const native = process.env.USERPROFILE ? join(process.env.USERPROFILE, '.local', 'bin', 'claude.exe') : ''
  if (native && existsSync(native)) return native
  try {
    const out = execFileSync('where.exe', ['claude.exe'], { encoding: 'utf-8', windowsHide: true, timeout: 5000 })
    const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean)
    if (first && existsSync(first)) return first
  } catch {
    /* PATH 里没有 */
  }
  return null
}

/** 独立的配置目录（CLAUDE_CONFIG_DIR），第一次用时放好最小配置，免得弹首次引导 */
export function configDir(): string {
  const d = join(dataDir(), 'claude-code')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  const onboarding = join(d, '.claude.json')
  if (!existsSync(onboarding)) writeFileSync(onboarding, JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark' }, null, 2), 'utf-8')
  const settings = join(d, 'settings.json')
  if (!existsSync(settings)) writeFileSync(settings, JSON.stringify({ includeCoAuthoredBy: false }, null, 2), 'utf-8')
  return d
}

/** 工具调用参数里最有辨识度的一项，给状态行用 */
function brief(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const o = input as Record<string, unknown>
  const v = o.file_path ?? o.path ?? o.command ?? o.pattern ?? o.query ?? o.url ?? o.description ?? o.prompt
  if (v === undefined) return ''
  const s = String(v).replace(/\s+/g, ' ')
  return s.length > 90 ? s.slice(0, 90) + '…' : s
}

function denialText(d: unknown): string {
  if (!d || typeof d !== 'object') return String(d)
  const o = d as Record<string, unknown>
  const b = brief(String(o.tool_name ?? ''), o.tool_input)
  return `${o.tool_name ?? '?'}${b ? `(${b})` : ''}`
}

function killTree(pid: number | undefined): void {
  if (!pid) return
  try {
    execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {})
  } catch {
    /* 进程可能已经退了 */
  }
}

function gitStatus(cwd: string): string {
  if (!existsSync(join(cwd, '.git'))) return ''
  try {
    return execFileSync('git', ['-C', cwd, 'status', '--short'], { encoding: 'utf-8', windowsHide: true, timeout: 10_000 }).trim()
  } catch {
    return ''
  }
}

export async function run(o: RunOptions): Promise<RunResult> {
  const exe = findExe()
  if (!exe) {
    throw new Error('找不到 claude.exe。桌面版 Claude 自带的在 %APPDATA%/Claude/claude-code/<版本>/ 下；也可以在设置 → 本地文件与终端 里填 claude.exe 的路径，或用官方安装器装命令行版：irm https://claude.ai/install.ps1 | iex')
  }
  const st = getSettings()
  let model = st.model?.trim() ?? ''
  if (!model) {
    try {
      model = (await listModels())[0] ?? ''
    } catch {
      /* 下面报错 */
    }
  }
  if (!model) throw new Error('没有可用的模型：设置里没选模型，vLLM 的 /v1/models 也没有返回')
  // Claude Code 自己会在 base 后面拼 /v1/messages，所以这里去掉结尾的 /v1
  const base = st.apiBase.trim().replace(/\/+$/, '').replace(/\/v1$/i, '')

  const env: NodeJS.ProcessEnv = { ...process.env }
  // 从 Claude Code 里启动的 Venus 会带着这些变量，留着会让 claude.exe 以为自己嵌套在另一个会话里
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'ANTHROPIC_API_KEY']) delete env[k]
  env.CLAUDE_CONFIG_DIR = configDir()
  env.ANTHROPIC_BASE_URL = base
  env.ANTHROPIC_AUTH_TOKEN = st.apiKey?.trim() || 'local'
  for (const k of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) env[k] = model
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  env.DISABLE_AUTOUPDATER = '1'
  env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = '16000'
  // Claude Code 不认识自定义模型名，会按 200k 上下文算；把自动压缩阈值压到 vLLM 上限以下
  env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(Math.max(20_000, maxModelLen(model) - 20_000))

  const args = ['-p', o.task, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']
  if (o.maxTurns && o.maxTurns > 0) args.push('--max-turns', String(o.maxTurns))
  const allow = (o.allow ?? st.claudeCodeAllow ?? []).map((s) => s.trim()).filter(Boolean)
  if (allow.length) args.push('--allowedTools', ...allow)

  o.onStatus?.(`启动 Claude Code（${model}）…`)
  const t0 = Date.now()
  return new Promise<RunResult>((resolve, reject) => {
    const p = spawn(exe, args, { cwd: o.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let buf = ''
    let stderr = ''
    let lastText = ''
    let result: Record<string, unknown> | null = null
    let steps = 0
    let done = false
    const finish = (fn: () => void): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => {
      killTree(p.pid)
      finish(() => reject(new Error('用户停止了这一轮，Claude Code 已终止')))
    }
    const timer = setTimeout(() => {
      killTree(p.pid)
      finish(() => reject(new Error(`Claude Code 跑了超过 ${MAX_MS / 60_000} 分钟还没结束，已终止`)))
    }, MAX_MS)
    if (o.signal?.aborted) return onAbort()
    o.signal?.addEventListener('abort', onAbort)

    const handle = (line: string): void => {
      let ev: any
      try {
        ev = JSON.parse(line)
      } catch {
        return
      }
      if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        for (const b of ev.message.content) {
          if (b.type === 'tool_use') {
            steps++
            const d = brief(String(b.name), b.input)
            o.onStatus?.(`${steps}. ${b.name}${d ? ` ${d}` : ''}`)
          } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) lastText = b.text
        }
      } else if (ev.type === 'result') result = ev
    }
    p.stdout.on('data', (d: Buffer) => {
      buf += d.toString('utf-8')
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (line) handle(line)
      }
    })
    p.stderr.on('data', (d: Buffer) => {
      const s = d.toString('utf-8')
      // 这一行是 Claude Code 不认识模型名的提示，无害
      if (!s.includes('unrecognized_model')) stderr = (stderr + s).slice(-4000)
    })
    p.on('error', (e) => finish(() => reject(new Error(`启动 claude.exe 失败：${e.message}`))))
    p.on('close', (code) => {
      if (buf.trim()) handle(buf.trim())
      const seconds = Math.round((Date.now() - t0) / 100) / 10
      finish(() => {
        const r = result as Record<string, unknown> | null
        if (!r) {
          return reject(new Error(`Claude Code 退出（代码 ${code}），没有返回结果。${stderr.trim() ? `stderr：${stderr.trim().slice(-1500)}` : ''}`))
        }
        const text = typeof r.result === 'string' && r.result.trim() ? r.result : lastText
        const denials = Array.isArray(r.permission_denials) ? r.permission_denials.map(denialText) : []
        resolve({ text, turns: Number(r.num_turns) || steps, seconds, isError: !!r.is_error, denials, gitStatus: gitStatus(o.cwd) })
      })
    })
  })
}
