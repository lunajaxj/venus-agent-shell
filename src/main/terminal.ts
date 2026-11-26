/**
 * 终端面板：在主进程用子进程跑一条命令（PowerShell / cmd / Git Bash），输出按行推给渲染层。
 * 不是完整的交互式终端（没有 pty），适合跑脚本、看输出、git 之类的一次性命令。
 */
import { spawn, type ChildProcess } from 'child_process'
import type { BrowserWindow } from 'electron'
import { getSettings } from './settings'

let win: BrowserWindow | null = null
let proc: ChildProcess | null = null
let cwd = process.env.USERPROFILE || process.cwd()

export function attach(w: BrowserWindow): void {
  win = w
}

function send(type: 'out' | 'err' | 'exit' | 'info', data: string): void {
  win?.webContents.send('terminal:data', { type, data })
}

export function getCwd(): string {
  return cwd
}

export function run(command: string): string {
  if (proc) return '上一条命令还在运行，先停止它。'
  const cmd = command.trim()
  if (!cmd) return ''
  // cd 单独处理，让工作目录在命令之间保持
  const m = /^cd\s+(.+)$/i.exec(cmd)
  if (m) {
    const target = m[1].trim().replace(/^"|"$/g, '')
    const { resolve } = require('path') as typeof import('path')
    const { existsSync } = require('fs') as typeof import('fs')
    const next = resolve(cwd, target)
    if (existsSync(next)) {
      cwd = next
      send('info', `工作目录：${cwd}`)
    } else send('err', `目录不存在：${next}`)
    send('exit', '0')
    return ''
  }
  const shell = getSettings().shell
  const spec =
    shell === 'cmd'
      ? { file: 'cmd.exe', args: ['/d', '/s', '/c', cmd] }
      : shell === 'bash'
        ? { file: 'bash', args: ['-lc', cmd] }
        : { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${cmd}`] }
  try {
    proc = spawn(spec.file, spec.args, { cwd, env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, windowsHide: true })
  } catch (e: any) {
    return `启动失败：${e?.message ?? e}`
  }
  proc.stdout?.on('data', (d: Buffer) => send('out', d.toString('utf-8')))
  proc.stderr?.on('data', (d: Buffer) => send('err', d.toString('utf-8')))
  proc.on('close', (code) => {
    send('exit', String(code ?? 0))
    proc = null
  })
  proc.on('error', (e) => {
    send('err', String(e))
    send('exit', '1')
    proc = null
  })
  return ''
}

export function kill(): void {
  if (!proc) return
  try {
    if (process.platform === 'win32' && proc.pid) spawn('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true })
    else proc.kill()
  } catch {
    /* 忽略 */
  }
}
