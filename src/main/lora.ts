/**
 * LoRA 一键安装：Civitai 链接 / 任意下载地址 / 本机已下载的文件 → 识别适用的底模 → 放进有这个底模的 ComfyUI。
 *
 * 识别底模：Civitai 的 baseModel 字段，加上 safetensors 文件头（训练元数据、键名、张量形状）。两者都看，
 *   结构对不上时以文件为准并提示；同为 SDXL 结构时用 Civitai 标的细分（Illustrious / NoobAI / Pony）。
 * 放到哪：Spark B 的 ComfyUI（生图 :8188 和视频 :8189 共用一个 loras 目录）、Spark A 的视频 ComfyUI（video 模式）、
 *   这台电脑上的 ComfyUI（设置里的本机 ComfyUI 和 loras 目录）。Spark 端由 luna-mcp 的隐藏工具 luna_lora_place 完成。
 * 下载：Civitai 的文件先在本机用内嵌浏览器的登录态（cookie）或设置里的 API token 换成签名下载地址，
 *   Spark 拿签名地址自己下载（经 A 的代理，比经 ZeroTier 传快得多）；本机换不到时，Spark 用 B 上存的 key 下载。
 *   token 只放在发往 civitai.com 的请求头里，不写日志、不出现在工具结果里。
 * 本机文件：先按 SHA256 在 Civitai 上找原版本，找到就让 Spark 直接从 Civitai 下；找不到才上传到 Spark（要登录 Venus 账户）。
 * 想登记成生图工具的"道具"（按中文名调用）时，复用 Spark 上原有的 install_lora 工具（文件名与它一致，不会重复下载）。
 */
import { createHash } from 'crypto'
import { closeSync, copyFileSync, createReadStream, createWriteStream, existsSync, openSync, readSync, renameSync, statSync } from 'fs'
import { basename, join } from 'path'
import { Readable } from 'stream'
import { net, session, type Session } from 'electron'
import { PARTITION } from './browser'
import * as comfy from './localComfy'
import * as mcp from './mcp'
import { getSettings } from './settings'

type Status = (s: string) => void

export type Family =
  | 'sd15' | 'sdxl' | 'illustrious' | 'noobai' | 'pony' | 'flux1' | 'flux1-kontext' | 'flux2' | 'sd3'
  | 'qwen-image' | 'qwen-image-edit' | 'z-image' | 'lumina' | 'wan21-14b' | 'wan21-1.3b' | 'wan22-a14b' | 'wan22-5b'
  | 'hunyuan-video' | 'hidream' | 'chroma' | 'ltxv' | 'unknown'

const LABEL: Record<Family, string> = {
  sd15: 'SD 1.5', sdxl: 'SDXL', illustrious: 'Illustrious（SDXL 结构）', noobai: 'NoobAI（SDXL 结构）', pony: 'Pony（SDXL 结构）',
  flux1: 'FLUX.1', 'flux1-kontext': 'FLUX.1 Kontext', flux2: 'FLUX.2', sd3: 'SD 3 / 3.5', 'qwen-image': 'Qwen-Image', 'qwen-image-edit': 'Qwen-Image-Edit',
  'z-image': 'Z-Image', lumina: 'Lumina 2', 'wan21-14b': 'Wan 2.1 14B', 'wan21-1.3b': 'Wan 2.1 1.3B', 'wan22-a14b': 'Wan 2.2 A14B', 'wan22-5b': 'Wan 2.2 TI2V-5B',
  'hunyuan-video': 'HunyuanVideo', hidream: 'HiDream', chroma: 'Chroma', ltxv: 'LTX-Video', unknown: '未知'
}

/** 网络结构相同的家族：LoRA 能互相加载，但效果不一定好 */
const ARCH: Partial<Record<Family, string>> = { sdxl: 'sdxl', illustrious: 'sdxl', noobai: 'sdxl', pony: 'sdxl', flux1: 'flux1', 'flux1-kontext': 'flux1', 'qwen-image': 'qwen', 'qwen-image-edit': 'qwen', 'wan21-14b': 'wan14b', 'wan22-a14b': 'wan14b' }
const ARCH_NOTE: Record<string, string> = {
  sdxl: 'Illustrious / NoobAI / Pony / SDXL 都是 SDXL 结构，LoRA 能互相加载，但不配套的底模效果会打折扣（Pony 的 LoRA 最好配 Pony 底模）',
  flux1: 'FLUX.1 dev 和 Kontext 结构相同，LoRA 能加载',
  qwen: 'Qwen-Image 和 Qwen-Image-Edit 结构相同，LoRA 能加载，效果不保证',
  wan14b: 'Wan 2.1 14B 和 Wan 2.2 A14B 结构相同，LoRA 能加载，效果不保证'
}
const archOf = (f: Family): string => ARCH[f] ?? f

/** Civitai 没写推荐权重时的常用范围 */
const DEFAULT_WEIGHT: Partial<Record<string, string>> = { sd15: '0.7~0.9', sdxl: '0.7~0.9', flux1: '0.8~1.0', qwen: '0.8~1.0', 'z-image': '0.8~1.0', wan14b: '0.8~1.0' }

/** 文件名里的家族简写；il / pony / flux / sd15 与 Spark 上 install_lora 的命名一致 */
const ENG: Partial<Record<Family, string>> = {
  sdxl: 'il', illustrious: 'il', noobai: 'il', pony: 'pony', flux1: 'flux', 'flux1-kontext': 'flux', sd15: 'sd15', 'z-image': 'zimage', 'qwen-image': 'qwen',
  'qwen-image-edit': 'qwenedit', 'wan21-14b': 'wan21', 'wan22-a14b': 'wan22', 'wan21-1.3b': 'wan21s', 'wan22-5b': 'wan22s', 'hunyuan-video': 'hunyuan', hidream: 'hidream', chroma: 'chroma', lumina: 'lumina'
}

// ---------- 各台机器上有哪些底模 ----------
export type TargetId = 'spark-b' | 'spark-a-video' | 'local'
interface Host {
  id: TargetId
  label: string
  /** 家族 → 那台机器上对应的底模文件 */
  bases: Partial<Record<Family, string[]>>
  /** 能不能往里放（本机没有 ComfyUI / loras 目录时为 false） */
  ready: boolean
  why?: string
}

/** Spark 上的底模（2026-10-18 盘点；B 的 ~/ai/apps/comfyui/ComfyUI/models，A 的 ~/ai/apps/comfyui-video/models） */
const SPARK_HOSTS: Host[] = [
  {
    id: 'spark-b',
    label: 'Spark B 的 ComfyUI（生图 :8188 / 视频 :8189 共用）',
    ready: true,
    bases: {
      sd15: ['sd15_base'], sdxl: ['waiIllustriousSDXL_v150'], illustrious: ['waiIllustriousSDXL_v150'], noobai: ['waiIllustriousSDXL_v150'], pony: ['waiANIPONYXL_v140'],
      flux1: ['flux1-dev'], 'flux1-kontext': ['flux1-kontext-dev'], 'qwen-image-edit': ['qwen_image_edit_2511_fp8mixed'],
      'wan21-14b': ['wan2.1_t2v_14B', 'wan2.1_i2v_720p_14B'], 'hunyuan-video': ['hunyuan_video_t2v_720p'], hidream: ['hidream_i1_full']
    }
  },
  {
    id: 'spark-a-video',
    label: 'Spark A 的视频 ComfyUI（只在 video 模式运行）',
    ready: true,
    bases: { flux1: ['flux1-dev'], 'flux1-kontext': ['flux1-kontext-dev'], 'qwen-image-edit': ['qwen_image_edit_2511_fp8mixed'], 'wan21-14b': ['wan2.1_i2v_720p_14B'], 'z-image': ['z_image', 'z_image_turbo'] }
  }
]

/** 本机 ComfyUI：按它实际有的模型文件名判断有哪些底模 */
async function localHost(): Promise<Host> {
  const st = getSettings()
  const h: Host = { id: 'local', label: '这台电脑上的 ComfyUI', ready: false, bases: {} }
  if (!st.localComfyUrl?.trim()) return { ...h, why: '设置里没有填本机 ComfyUI 地址' }
  if (!st.localLoraDir?.trim() || !existsSync(st.localLoraDir.trim())) return { ...h, why: `这台电脑上没有 loras 目录（${st.localLoraDir || '未设置'}，设置 → 本地文件与终端 可改）` }
  let m: { checkpoints: string[]; diffusion: string[] }
  try {
    m = await comfy.listModels()
  } catch {
    return { ...h, why: '本机 ComfyUI 连不上' }
  }
  const add = (f: Family, name: string): void => {
    ;(h.bases[f] ??= []).push(name.replace(/\.(safetensors|gguf|ckpt)$/i, ''))
  }
  for (const c of m.checkpoints) {
    const n = c.toLowerCase()
    if (/pony/.test(n)) add('pony', c)
    else if (/illustrious|noob|wai.*il|sdxl|xl/.test(n)) {
      add('sdxl', c)
      add(/noob/.test(n) ? 'noobai' : 'illustrious', c)
    } else if (/meina|sd15|v1-5|1\.5/.test(n)) add('sd15', c)
  }
  for (const d of m.diffusion) {
    const n = d.toLowerCase()
    if (/kontext/.test(n)) add('flux1-kontext', d)
    else if (/flux.*(dev|schnell|krea)|flux1/.test(n)) add('flux1', d)
    else if (/qwen.*edit/.test(n)) add('qwen-image-edit', d)
    else if (/qwen/.test(n)) add('qwen-image', d)
    else if (/z_?image/.test(n)) add('z-image', d)
    else if (/wan2\.?2.*5b/.test(n)) add('wan22-5b', d)
    else if (/wan2\.?2/.test(n)) add('wan22-a14b', d)
    else if (/wan2\.?1.*1\.3b/.test(n)) add('wan21-1.3b', d)
    else if (/wan/.test(n)) add('wan21-14b', d)
  }
  return { ...h, ready: true }
}

export interface TargetInfo {
  id: TargetId
  label: string
  ok: boolean
  /** exact = 有同一底模；arch = 只有同结构的底模 */
  level?: 'exact' | 'arch'
  bases?: string[]
  note?: string
}

function targetsFor(f: Family, hosts: Host[]): TargetInfo[] {
  return hosts.map((h) => {
    if (!h.ready) return { id: h.id, label: h.label, ok: false, note: h.why }
    if (h.bases[f]?.length) return { id: h.id, label: h.label, ok: true, level: 'exact' as const, bases: h.bases[f] }
    const a = archOf(f)
    const same = (Object.keys(h.bases) as Family[]).filter((k) => k !== f && archOf(k) === a && h.bases[k]?.length)
    if (same.length) return { id: h.id, label: h.label, ok: true, level: 'arch' as const, bases: [...new Set(same.flatMap((k) => h.bases[k] ?? []))], note: ARCH_NOTE[a] }
    return { id: h.id, label: h.label, ok: false, note: `没有 ${LABEL[f]} 底模` }
  })
}

// ---------- 底模识别 ----------
/** Civitai 的 baseModel 字段 → 家族 */
export function familyOf(base: string): Family {
  const b = (base || '').toLowerCase()
  if (/kontext/.test(b)) return 'flux1-kontext'
  if (/flux\.?\s*2/.test(b)) return 'flux2'
  if (/flux/.test(b)) return 'flux1'
  if (/illustrious/.test(b)) return 'illustrious'
  if (/noob/.test(b)) return 'noobai'
  if (/pony/.test(b)) return 'pony'
  if (/sd\s*xl/.test(b)) return 'sdxl'
  if (/sd\s*1\.[45]/.test(b)) return 'sd15'
  if (/sd\s*3/.test(b)) return 'sd3'
  if (/wan/.test(b)) {
    if (/2\.[3-9]/.test(b)) return 'unknown'
    if (/2\.2/.test(b)) return /5b/.test(b) ? 'wan22-5b' : 'wan22-a14b'
    return /1\.3b/.test(b) ? 'wan21-1.3b' : 'wan21-14b'
  }
  if (/qwen/.test(b)) return /edit/.test(b) ? 'qwen-image-edit' : 'qwen-image'
  if (/z[-\s_]?image/.test(b)) return 'z-image'
  if (/hunyuan.*video/.test(b)) return 'hunyuan-video'
  if (/hidream/.test(b)) return 'hidream'
  if (/chroma/.test(b)) return 'chroma'
  if (/lumina/.test(b)) return 'lumina'
  if (/ltx/.test(b)) return 'ltxv'
  return 'unknown'
}

interface Header {
  meta: Record<string, string>
  keys: string[]
  shapes: Record<string, number[]>
}

function parseHeader(json: string): Header {
  const h = JSON.parse(json) as Record<string, any>
  const meta = (h.__metadata__ ?? {}) as Record<string, string>
  delete h.__metadata__
  const shapes: Record<string, number[]> = {}
  for (const [k, v] of Object.entries(h)) if (Array.isArray(v?.shape)) shapes[k] = v.shape
  return { meta, keys: Object.keys(h), shapes }
}

/** 按文件头判断底模：先看键名和张量形状（网络结构），再用训练元数据细分 */
export function detectFromHeader(h: Header): { family: Family; evidence: string } {
  const md = (k: string): string => String(h.meta[k] ?? '').toLowerCase()
  const keys = h.keys.map((k) => k.toLowerCase())
  const has = (re: RegExp): boolean => keys.some((k) => re.test(k))
  // LoRA 降维矩阵的输入维度 = 被训练层的隐藏维度（lora_down / lora_A / .lora.down. 的形状是 [rank, in]）
  const inDim = (re: RegExp): number => {
    const k = h.keys.find((x) => re.test(x.toLowerCase()) && /lora[._]down|lora_a/i.test(x))
    return k ? h.shapes[k]?.[1] ?? 0 : 0
  }
  // diffusers 写法的 MMDiT（transformer_blocks.N）：按块数和维度分 Qwen-Image（60 块）、SD3（24 / 38 块）、FLUX（19 块 + single）
  // UNet 里的 transformer_blocks 前面总有层号（input_blocks_4_1_transformer_blocks_0、attentions.0.transformer_blocks.0），不算
  const maxBlock = keys.reduce((n, k) => Math.max(n, Number(k.match(/(?<!\d[._])transformer_blocks[._](\d+)[._]/)?.[1] ?? -1)), -1)
  const single = has(/single_transformer_blocks|single_blocks/)
  const mmDim = inDim(/transformer_blocks[._]\d+[._]attn[._]to_k/)
  const named = `${md('ss_sd_model_name')} ${md('ss_output_name')} ${md('modelspec.title')} ${md('ss_base_model_version')} ${md('modelspec.architecture')}`
  if (has(/img_mlp|txt_mlp|img_mod|txt_mod/) || (!single && maxBlock >= 50))
    return { family: /edit/.test(named) ? 'qwen-image-edit' : 'qwen-image', evidence: has(/img_mlp|txt_mod/) ? '键名有 img_mlp / txt_mod（Qwen-Image 的结构）' : `transformer_blocks 共 ${maxBlock + 1} 块（Qwen-Image 的结构）` }
  if (!single && maxBlock >= 19 && (mmDim === 1536 || mmDim === 2432 || maxBlock < 50))
    return { family: 'sd3', evidence: `transformer_blocks 共 ${maxBlock + 1} 块${mmDim ? `，隐藏维度 ${mmDim}` : ''}（SD3 的结构）` }
  if (has(/context_refiner|noise_refiner/) || (has(/layers[._]\d+[._]attention[._]/) && has(/feed_forward[._]w[123]/))) {
    const d = inDim(/attention[._](to_q|qkv)/)
    return { family: d === 2304 ? 'lumina' : 'z-image', evidence: `键名有 layers.N.attention / feed_forward（Z-Image / Lumina 的结构）${d ? `，隐藏维度 ${d}` : ''}` }
  }
  if (has(/(^|[._])blocks[._]\d+[._](cross_attn|self_attn)[._]/)) {
    const d = inDim(/self_attn[._]q[._]/)
    const i2v = has(/k_img|v_img/)
    const fam: Family = d === 1536 ? 'wan21-1.3b' : d === 3072 ? 'wan22-5b' : /wan\s*_?2\.?2/.test(named) ? 'wan22-a14b' : 'wan21-14b'
    return { family: fam, evidence: `键名有 blocks.N.cross_attn（Wan 的结构）${d ? `，隐藏维度 ${d}` : ''}${i2v ? '，带图生视频的图像注意力层（I2V）' : ''}` }
  }
  if (has(/double_stream_blocks|single_stream_blocks/)) return { family: 'hidream', evidence: '键名有 double_stream_blocks（HiDream 的结构）' }
  if (has(/double_blocks|single_blocks|single_transformer_blocks|transformer_blocks[._]\d+[._]attn[._]add_q_proj/) || (maxBlock >= 0 && maxBlock <= 18)) {
    if (has(/individual_token_refiner|txt_in[._]/) || /hunyuan/.test(named)) return { family: 'hunyuan-video', evidence: '键名有 double_blocks + txt_in（HunyuanVideo 的结构）' }
    if (has(/distilled_guidance_layer/) || /chroma/.test(named)) return { family: 'chroma', evidence: '键名有 distilled_guidance_layer（Chroma）' }
    return { family: /kontext/.test(named) ? 'flux1-kontext' : 'flux1', evidence: '键名有 double_blocks / single_blocks（FLUX.1 的结构）' }
  }
  // UNet 系：交叉注意力 to_k 的输入维度 = 文本编码器维度（768 = SD1.5，2048 = SDXL）
  const ctx = inDim(/attn2[._]to_k/)
  const sdxlKeys = has(/lora_te2_|text_encoder_2|lora_unet_input_blocks_[4-8]_1_transformer_blocks_[1-9]/)
  if (ctx === 2048 || (!ctx && sdxlKeys)) {
    const fam: Family = /pony/.test(named) ? 'pony' : /noob/.test(named) ? 'noobai' : /illustrious/.test(named) ? 'illustrious' : 'sdxl'
    return { family: fam, evidence: `UNet 交叉注意力输入维度 ${ctx || '（看 te2 键名）'}，SDXL 结构${fam !== 'sdxl' ? `；训练元数据写的底模像 ${LABEL[fam]}` : ''}` }
  }
  if (ctx === 768 || has(/down_blocks[._]0[._]attentions|lora_te_text_model/)) return { family: 'sd15', evidence: `UNet 交叉注意力输入维度 ${ctx || '（看键名）'}，SD 1.5 结构` }
  // 只剩元数据
  const viaMeta = familyOf(named.replace(/sdxl_base_v1-0|stable-diffusion-xl/, 'sdxl').replace(/sd_v1|stable-diffusion-v1/, 'sd 1.5'))
  if (viaMeta !== 'unknown') return { family: viaMeta, evidence: `训练元数据：${named.trim().slice(0, 80)}` }
  return { family: 'unknown', evidence: `键名认不出（共 ${h.keys.length} 个，例如 ${h.keys.slice(0, 2).join('、')}）` }
}

// ---------- 访问 Civitai（内嵌浏览器的代理和登录态） ----------
const ses = (): Session => session.fromPartition(PARTITION)

/** token 只发给 civitai.com，跳到签名地址时浏览器网络栈会去掉 Authorization 头 */
function authFor(url: string): Record<string, string> {
  const t = getSettings().civitaiToken?.trim()
  return t && /^https:\/\/civitai\.(com|red)\//.test(url) ? { Authorization: `Bearer ${t}` } : {}
}

async function civitai(path: string): Promise<any> {
  const url = `https://civitai.com${path}`
  const r = await ses().fetch(url, { headers: { Accept: 'application/json', ...authFor(url) }, credentials: 'include', signal: AbortSignal.timeout(40_000) })
  if (!r.ok) throw Object.assign(new Error(`Civitai ${r.status}`), { status: r.status })
  return r.json()
}

/**
 * Civitai 下载接口 → 它跳转到的签名 CDN 地址（带本机的登录态 / token）。
 * session.fetch 跟随跳转后 response.url 仍是原地址、redirect:'manual' 会直接报错，所以用 net.request 的 redirect 事件。
 */
function resolveSigned(url: string): Promise<{ url?: string; status?: number }> {
  return new Promise((resolve) => {
    const req = net.request({ url, method: 'GET', session: ses(), useSessionCookies: true, redirect: 'manual' })
    for (const [k, v] of Object.entries(authFor(url))) req.setHeader(k, v)
    const timer = setTimeout(() => {
      req.abort()
      resolve({})
    }, 40_000)
    const done = (r: { url?: string; status?: number }): void => {
      clearTimeout(timer)
      req.abort()
      resolve(r)
    }
    req.on('redirect', (status, _method, redirectUrl) => done(/\/login|signin/i.test(redirectUrl) ? { status: 401 } : { url: redirectUrl, status }))
    req.on('response', (res) => done({ status: res.statusCode }))
    req.on('error', () => done({}))
    req.end()
  })
}

/** 从下载地址读出 safetensors 头（流式读到头部结束就断开） */
async function headerFromUrl(url: string): Promise<{ header: Header; sizeMB?: number }> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 90_000)
  try {
    const r = await ses().fetch(url, { headers: { Range: 'bytes=0-33554431', ...authFor(url) }, credentials: 'include', signal: ac.signal })
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status })
    if (!r.ok || !r.body) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status })
    if ((r.headers.get('content-type') || '').includes('text/html')) throw Object.assign(new Error('返回的是网页，可能要先登录'), { status: 401 })
    const total = Number(r.headers.get('content-range')?.split('/')[1] || r.headers.get('content-length') || 0)
    const reader = r.body.getReader()
    let buf = Buffer.alloc(0)
    let need = 8
    while (buf.length < need) {
      const { value, done } = await reader.read()
      if (done) break
      buf = Buffer.concat([buf, Buffer.from(value)])
      if (need === 8 && buf.length >= 8) {
        const n = Number(buf.readBigUInt64LE(0))
        if (n <= 0 || n > 32 * 1024 * 1024) throw new Error('不是 safetensors 文件（头部长度异常）')
        need = 8 + n
      }
    }
    if (buf.length < need) throw new Error('文件不完整')
    return { header: parseHeader(buf.subarray(8, need).toString('utf8')), sizeMB: total ? Math.round(total / 1048576) : undefined }
  } finally {
    clearTimeout(timer)
    ac.abort()
  }
}

function headerFromFile(p: string): Header {
  const fd = openSync(p, 'r')
  try {
    const b8 = Buffer.alloc(8)
    readSync(fd, b8, 0, 8, 0)
    const n = Number(b8.readBigUInt64LE(0))
    if (n <= 0 || n > 32 * 1024 * 1024) throw new Error('不是 safetensors 文件（头部长度异常）')
    const b = Buffer.alloc(n)
    readSync(fd, b, 0, n, 8)
    return parseHeader(b.toString('utf8'))
  } finally {
    closeSync(fd)
  }
}

function sha256File(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(p)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject)
  })
}

// ---------- Civitai 页面信息 ----------
function stripHtml(s: string): string {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
}

/** 推荐权重：先看作者的说明文字，再看示例图实际用的权重 */
function weightOf(model: any, version: any): { text: string; from: string } | undefined {
  const text = stripHtml(`${version?.description ?? ''} ${model?.description ?? ''}`)
  const re = /(?:weight|strength|权重|强度|lora scale)\s*(?:of|is|:|：|=|at|around|between|from|建议|推荐)?\s*(?:about|around|~)?\s*(\d(?:\.\d+)?)(?:\s*(?:-|~|～|–|to|至|到)\s*(\d(?:\.\d+)?))?/gi
  for (const m of text.matchAll(re)) {
    const a = Number(m[1])
    const b = m[2] ? Number(m[2]) : NaN
    if (a > 0 && a <= 2) return { text: b > 0 && b <= 2 ? `${a}~${b}` : `${a}`, from: 'Civitai 页面的作者说明' }
  }
  const vals: number[] = []
  for (const im of version?.images ?? []) {
    const meta = im?.meta
    if (!meta) continue
    const res = (meta.resources ?? []).filter((r: any) => /lora|locon|dora/i.test(String(r?.type ?? '')) && typeof r?.weight === 'number')
    if (res.length === 1) vals.push(res[0].weight)
    else {
      const tags = [...String(meta.prompt ?? '').matchAll(/<lora:[^:>]+:(-?\d(?:\.\d+)?)>/gi)]
      if (tags.length === 1) vals.push(Number(tags[0][1]))
    }
  }
  const ok = vals.filter((v) => v > 0 && v <= 2).sort((a, b) => a - b)
  if (ok.length) return { text: `${ok[Math.floor(ok.length / 2)]}`, from: `Civitai 示例图（${ok.length} 张）用的权重` }
  return undefined
}

function modelFile(v: any): any {
  const files = (v?.files ?? []).filter((f: any) => (f?.type ?? 'Model') === 'Model' && /\.safetensors$/i.test(String(f?.name ?? '')))
  return files.find((f: any) => f.primary) ?? files[0]
}

/** install_lora 的 slug 规则（Python：re.sub(r"[^A-Za-z0-9]+", "_", name).strip("_").lower()[:40]） */
function slugOf(name: string, mid: number): string {
  return name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase().slice(0, 40) || `lora${mid}`
}

function safeName(s: string): string {
  let n = basename(s.split('?')[0]).replace(/\.safetensors$/i, '').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '').slice(0, 100)
  if (!n) n = `lora_${Date.now()}`
  return `${n}.safetensors`
}

// ---------- 解析来源 ----------
export interface LoraInfo {
  source: 'civitai' | 'url' | 'file'
  title: string
  modelId?: number
  versionId?: number
  versionName?: string
  civitaiBase?: string
  family: Family
  familyFrom: string
  headerEvidence?: string
  fileName: string
  sizeMB?: number
  triggerWords: string[]
  weight?: { text: string; from: string }
  nsfw?: boolean
  otherVersions: { id: number; name: string; base: string }[]
  targets: TargetInfo[]
  warnings: string[]
  /** Civitai 是否要登录才能下载（本机的登录态 / token 不够） */
  needLogin?: boolean
  /** 内部用：本机能用的下载地址（签名地址或直链）、本机文件路径；不展示给模型 */
  _url?: string
  _path?: string
}

function parseCivitai(s: string): { modelId?: number; versionId?: number } | null {
  const m = s.match(/civitai\.[a-z]+\/models\/(\d+)/i)
  const v = s.match(/modelVersionId=(\d+)/i) ?? s.match(/civitai\.[a-z]+\/api\/(?:download\/models|v1\/model-versions)\/(\d+)/i)
  if (!m && !v) return null
  return { modelId: m ? Number(m[1]) : undefined, versionId: v ? Number(v[1]) : undefined }
}

/** 已知 Civitai 版本：拉模型信息、选版本、尝试读文件头 */
async function fromCivitai(modelId: number | undefined, versionId: number | undefined, info: LoraInfo, wantFamily?: (f: Family) => Promise<boolean>): Promise<void> {
  let model: any
  if (!modelId && versionId) {
    const v = await civitai(`/api/v1/model-versions/${versionId}`)
    modelId = v.modelId
  }
  model = await civitai(`/api/v1/models/${modelId}`)
  if (!/lora|locon|dora|lycoris/i.test(String(model.type ?? ''))) info.warnings.push(`Civitai 上这个模型的类型是 ${model.type}，不是 LoRA`)
  const versions = (model.modelVersions ?? []).filter((v: any) => modelFile(v))
  if (!versions.length) throw new Error('这个模型没有 .safetensors 格式的文件（.pt / .ckpt 不安全，不装）')
  let ver = versionId ? versions.find((v: any) => v.id === versionId) : undefined
  if (versionId && !ver) throw new Error(`没有找到版本 ${versionId}`)
  if (!ver && wantFamily) for (const v of versions) if (await wantFamily(familyOf(v.baseModel))) { ver = v; break }
  ver ??= versions[0]
  const f = modelFile(ver)
  Object.assign(info, {
    source: info.source === 'file' ? 'file' : 'civitai',
    title: `${model.name}（版本 ${ver.name}）`,
    modelId: model.id,
    versionId: ver.id,
    versionName: ver.name,
    civitaiBase: ver.baseModel,
    family: familyOf(ver.baseModel),
    familyFrom: `Civitai 标的底模「${ver.baseModel}」`,
    sizeMB: f?.sizeKB ? Math.round(f.sizeKB / 1024) : info.sizeMB,
    triggerWords: (ver.trainedWords ?? []).map((w: string) => String(w).trim()).filter(Boolean),
    weight: weightOf(model, ver),
    nsfw: !!model.nsfw,
    otherVersions: versions.filter((v: any) => v.id !== ver.id).slice(0, 12).map((v: any) => ({ id: v.id, name: v.name, base: v.baseModel })),
    fileName: `${slugOf(String(model.name ?? ''), model.id)}_${ENG[familyOf(ver.baseModel)] ?? 'lora'}_v${ver.id}.safetensors`
  })
}

/** 文件头的判断和 Civitai 的说法合起来 */
function mergeHeader(info: LoraInfo, h: Header): void {
  const d = detectFromHeader(h)
  info.headerEvidence = d.evidence
  if (d.family === 'unknown') return
  if (info.family === 'unknown') {
    info.family = d.family
    info.familyFrom = `文件头：${d.evidence}`
  } else if (archOf(d.family) !== archOf(info.family)) {
    info.warnings.push(`Civitai 标的是 ${LABEL[info.family]}，但文件实际是 ${LABEL[d.family]} 的结构，以文件为准`)
    info.family = d.family
    info.familyFrom = `文件头：${d.evidence}`
  } else if (info.family === 'sdxl' && d.family !== 'sdxl') info.family = d.family
}

/** 识别一个 LoRA：Civitai 链接 / 版本号 / https 直链 / 本机文件路径 */
export async function inspect(source: string, versionId?: number): Promise<LoraInfo> {
  const s = String(source || '').trim().replace(/^["']|["']$/g, '')
  const info: LoraInfo = { source: 'url', title: '', family: 'unknown', familyFrom: '', fileName: '', triggerWords: [], otherVersions: [], targets: [], warnings: [] }
  const hosts = [...SPARK_HOSTS, await localHost()]
  const usable = async (f: Family): Promise<boolean> => targetsFor(f, hosts).some((t) => t.ok && t.level === 'exact')
  if (/^[a-z]:[\\/]|^\\\\|^\//i.test(s) && existsSync(s)) {
    // 本机文件：读文件头；按 SHA256 去 Civitai 找原版本（找到了 Spark 就能直接从 Civitai 下，不用上传）
    info.source = 'file'
    info._path = s
    info.title = basename(s)
    info.fileName = safeName(s)
    info.sizeMB = Math.round(statSync(s).size / 1048576)
    mergeHeader(info, headerFromFile(s))
    try {
      const v = await civitai(`/api/v1/model-versions/by-hash/${await sha256File(s)}`)
      if (v?.id) {
        await fromCivitai(v.modelId, v.id, info)
        mergeHeader(info, headerFromFile(s))
        info.title += `（Civitai 上找到了这个文件的原版本）`
      }
    } catch {
      info.warnings.push('Civitai 上没找到这个文件（按 SHA256 查），触发词和推荐权重只能看文件里的训练信息')
    }
    if (!info.triggerWords.length) {
      const h = headerFromFile(s)
      const tags = Object.entries(JSON.parse(h.meta.ss_tag_frequency || '{}') as Record<string, Record<string, number>>)
        .flatMap(([, t]) => Object.entries(t))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([t]) => t.trim())
      if (tags.length) info.warnings.push(`训练标签里最常见的：${tags.join('、')}（可能就是触发词）`)
    }
  } else {
    const c = parseCivitai(s)
    if (c || (versionId && !/^https?:/i.test(s))) {
      info.source = 'civitai'
      await fromCivitai(c?.modelId, versionId ?? c?.versionId, info, usable)
    } else if (/^https:\/\//i.test(s)) {
      // 其他直链（Hugging Face 的 blob 页面换成 resolve 下载地址）
      info._url = s.replace(/huggingface\.co\/([^/]+\/[^/]+)\/blob\//, 'huggingface.co/$1/resolve/')
      info.title = basename(info._url.split('?')[0])
      info.fileName = safeName(info._url)
      info.familyFrom = ''
    } else throw new Error('没认出来源：请给 Civitai 模型链接、https 下载地址，或这台电脑上 .safetensors 文件的完整路径')
    // 读文件头：Civitai 先用本机的登录态 / token 换签名下载地址（换到了，Spark 和本机都直接用它下载）
    let dl = info.source === 'civitai' ? `https://civitai.com/api/download/models/${info.versionId}` : info._url!
    let denied = false
    if (info.source === 'civitai') {
      const sgn = await resolveSigned(dl)
      if (sgn.url && !/^https:\/\/civitai\.[a-z]+\//i.test(sgn.url)) dl = sgn.url
      else if (sgn.status === 401 || sgn.status === 403) denied = true
    }
    try {
      if (denied) throw Object.assign(new Error('要登录'), { status: 401 })
      const r = await headerFromUrl(dl)
      mergeHeader(info, r.header)
      info._url = dl
      if (r.sizeMB) info.sizeMB ??= r.sizeMB
    } catch (e: any) {
      if (e?.status === 401 || e?.status === 403) {
        info.needLogin = true
        info._url = undefined
        info.warnings.push('本机下载这个文件要登录 Civitai（内嵌浏览器里没有登录态，设置里也没有 API token）。装到 Spark 时会改用 Spark 上存的 Civitai key；装到本机要先登录')
      } else info.warnings.push(`读文件头失败（${String(e?.message ?? e).slice(0, 80)}），底模只按 Civitai 的说法判断`)
    }
  }
  if (info.family === 'unknown' && info.civitaiBase) info.warnings.push(`Civitai 标的底模「${info.civitaiBase}」这里还不认识`)
  info.targets = targetsFor(info.family, hosts)
  if (!info.weight) {
    const d = DEFAULT_WEIGHT[archOf(info.family)] ?? DEFAULT_WEIGHT[info.family]
    if (d) info.weight = { text: d, from: `${LABEL[info.family]} LoRA 的常用范围（Civitai 页面没写）` }
  }
  return info
}

/** 给模型看的识别结果（不含下载地址） */
export function describe(info: LoraInfo): string {
  const lines = [`[LoRA] ${info.title || info.fileName}`]
  if (info.modelId) lines.push(`Civitai：模型 ${info.modelId}，版本 ${info.versionId}（${info.versionName}）${info.nsfw ? '，NSFW' : ''}`)
  lines.push(`适用底模：${LABEL[info.family]}（依据：${info.familyFrom || '无'}）${info.headerEvidence && !info.familyFrom.startsWith('文件头') ? `；文件头：${info.headerEvidence}` : ''}`)
  lines.push(`文件：${info.fileName}${info.sizeMB ? `，约 ${info.sizeMB} MB` : ''}`)
  lines.push(`触发词：${info.triggerWords.length ? info.triggerWords.join('、') : '（作者没写）'}`)
  if (info.weight) lines.push(`推荐权重：${info.weight.text}（${info.weight.from}）`)
  lines.push('能放到：')
  for (const t of info.targets) lines.push(`- ${t.label}：${t.ok ? (t.level === 'exact' ? `可以，有 ${t.bases?.join('、')}` : `结构相同，能加载（${t.bases?.join('、')}）。${t.note}`) : `不行，${t.note}`}`)
  if (!info.targets.some((t) => t.ok)) {
    lines.push(`Spark 和本机都没有 ${LABEL[info.family]} 底模，这个 LoRA 装了也用不了。`)
    const alt = info.otherVersions.filter((v) => familyOf(v.base) !== info.family)
    if (alt.length) lines.push(`这个模型的其他版本：${alt.map((v) => `${v.name}（${v.base}，版本号 ${v.id}）`).join('；')}，可以换一个 Spark 上有底模的版本（lora_install 传 version_id）。`)
  }
  for (const w of info.warnings) lines.push(`注意：${w}`)
  return lines.join('\n')
}

// ---------- 安装 ----------
function sparkBase(): string {
  const srv = getSettings().mcpServers.find((m) => m.name === 'spark' && m.enabled) ?? getSettings().mcpServers.find((m) => /:8800\//.test(m.url))
  if (!srv) throw new Error('设置里没有 spark MCP 服务')
  return new URL(srv.url).origin
}

/** 本机文件上传到 luna-mcp 的暂存目录（Civitai 上查不到原版本时） */
async function upload(p: string, file: string, onStatus: Status): Promise<void> {
  const st = getSettings()
  if (!st.authToken) throw new Error('上传本机文件要先登录 Venus 账户（设置 → 账户）')
  onStatus(`正在把本机文件上传到 Spark（${Math.round(statSync(p).size / 1048576)} MB）…`)
  const r = await fetch(`${sparkBase()}/lora/upload?file=${encodeURIComponent(file)}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${st.authToken}`, 'Content-Type': 'application/octet-stream', 'Content-Length': String(statSync(p).size) },
    body: Readable.toWeb(createReadStream(p)) as any,
    duplex: 'half'
  } as RequestInit)
  const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string }
  if (!r.ok || !j.ok) throw new Error(j.error || `上传失败 HTTP ${r.status}`)
}

/** 下载到本机 ComfyUI 的 loras 目录（经内嵌浏览器的会话：代理 + 登录态） */
async function downloadLocal(url: string, dest: string, onStatus: Status): Promise<void> {
  const r = await ses().fetch(url, { headers: authFor(url), credentials: 'include' })
  if (!r.ok || !r.body) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status })
  if ((r.headers.get('content-type') || '').includes('text/html')) throw Object.assign(new Error('返回的是网页，可能要先登录 Civitai'), { status: 401 })
  const total = Number(r.headers.get('content-length') || 0)
  const out = createWriteStream(dest + '.part')
  let got = 0
  let last = 0
  const reader = r.body.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      got += value.length
      if (!out.write(Buffer.from(value))) await new Promise<void>((res) => out.once('drain', () => res()))
      if (total && got - last > total / 10) {
        last = got
        onStatus(`本机下载中 ${Math.round((got * 100) / total)}%（${got >> 20} / ${total >> 20} MB）`)
      }
    }
  } finally {
    await new Promise<void>((res) => out.end(() => res()))
  }
  renameSync(dest + '.part', dest)
}

async function sparkMode(): Promise<{ mode: string; bMedia: string } | null> {
  const st = getSettings()
  if (!st.sparkModeUrl) return null
  try {
    const r = await fetch(`${st.sparkModeUrl.replace(/\/+$/, '')}/status?k=${encodeURIComponent(st.sparkModeToken)}`, { signal: AbortSignal.timeout(8000) })
    const j = (await r.json()) as { mode?: string; b_media?: string }
    return { mode: String(j.mode ?? ''), bMedia: String(j.b_media ?? '') }
  } catch {
    return null
  }
}

export interface InstallArgs {
  source: string
  versionId?: number
  /** 逗号分隔：spark-b, spark-a-video, local；空 = 所有能用的 */
  targets?: string
  /** 登记成生图道具用的中文名（只对 SDXL 系 / FLUX / SD1.5 的 Civitai LoRA 有效） */
  name?: string
  aliases?: string
  strength?: number
}

export async function install(a: InstallArgs, onStatus: Status): Promise<string> {
  onStatus('正在识别 LoRA…')
  const info = await inspect(a.source, a.versionId)
  const want = String(a.targets ?? '')
    .split(/[,，\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
  const usable = info.targets.filter((t) => t.ok)
  const chosen = want.length ? usable.filter((t) => want.includes(t.id)) : usable
  if (!chosen.length) {
    const skipped = want.length ? `指定的目标（${want.join('、')}）都放不了。` : ''
    return `${describe(info)}\n[LoRA 没有安装] ${skipped}没有能用这个 LoRA 的 ComfyUI，没有下载。请把上面的情况如实告诉用户。`
  }
  const done: string[] = []
  const failed: string[] = []
  const file = info.fileName
  // ---- Spark ----
  const spark = chosen.filter((t) => t.id !== 'local').map((t) => t.id)
  let bListed: boolean | null | undefined
  if (spark.length) {
    const args: Record<string, unknown> = { file, targets: spark }
    // 本机换到的签名地址 / 直链优先（还是 civitai.com 的接口地址说明没换成，Spark 拿去也没用）；
    // 换不到就让 Spark 用 B 上的 key 按版本号下；本机文件在 Civitai 上也查不到就上传
    if (info._url && !/^https:\/\/civitai\.[a-z]+\//i.test(info._url)) args.url = info._url
    else if (info.versionId) args.civitai_version = info.versionId
    else if (info._path) {
      try {
        await upload(info._path, file, onStatus)
        args.staged = true
      } catch (e: any) {
        failed.push(`Spark：${e?.message ?? e}`)
      }
    } else failed.push('Spark：没有可用的下载地址')
    if (args.url || args.civitai_version || args.staged) {
      const r = await mcp.callTool('luna_lora_place', args, { chat_id: 'lora', message_id: String(Date.now()), model_id: '' }, onStatus)
      let j: any = r.structured
      if (!j || !('results' in j)) {
        try {
          j = JSON.parse(r.text)
        } catch {
          j = { ok: false, error: r.text.slice(0, 300) }
        }
      }
      if (j.error && !j.results) failed.push(`Spark：${j.error}${j.need_login ? '（Spark 上的 Civitai key 也下不了，要用户在内嵌浏览器登录 Civitai 或在设置里填 API token）' : ''}`)
      for (const [id, res] of Object.entries<any>(j.results ?? {})) {
        const label = info.targets.find((t) => t.id === id)?.label ?? id
        if (res.ok) {
          done.push(`${label}：${res.path}${res.skipped ? '（已经有同名文件，没重复下载）' : `（${res.sizeMB ?? '?'} MB）`}`)
          if (id === 'spark-b') bListed = res.comfy_listed
        } else failed.push(`${label}：${res.error}`)
      }
    }
  }
  // ---- 本机 ----
  let localListed: boolean | undefined
  if (chosen.some((t) => t.id === 'local')) {
    const dir = getSettings().localLoraDir.trim()
    const dest = join(dir, file)
    try {
      if (existsSync(dest)) done.push(`这台电脑：${dest}（已经有同名文件）`)
      else if (info._path) {
        copyFileSync(info._path, dest)
        done.push(`这台电脑：${dest}`)
      } else if (info._url) {
        onStatus('正在下载到这台电脑的 ComfyUI…')
        await downloadLocal(info._url, dest, onStatus)
        done.push(`这台电脑：${dest}（${Math.round(statSync(dest).size / 1048576)} MB）`)
      } else failed.push('这台电脑：下载要先登录 Civitai（在右侧内嵌浏览器登录 civitai.com，或在设置 → 本地文件与终端 填 Civitai API token）')
      if (existsSync(dest)) localListed = (await comfy.listModels()).loras.includes(file)
    } catch (e: any) {
      failed.push(`这台电脑：${e?.status === 401 || e?.status === 403 ? '下载要先登录 Civitai' : String(e?.message ?? e).slice(0, 200)}`)
    }
  }
  // ---- 登记成生图道具（复用 Spark 上的 install_lora：文件名一致，它会跳过下载，只做加载验证和登记） ----
  let registered = ''
  const propFamily = ['il', 'pony', 'flux', 'sd15'].includes(ENG[info.family] ?? '')
  if (a.name?.trim() && done.some((d) => d.startsWith(SPARK_HOSTS[0].label))) {
    if (!propFamily || !info.modelId) registered = '没有登记成生图道具：只有 Civitai 上的 SDXL 系（Illustrious / NoobAI / Pony）、FLUX.1、SD1.5 LoRA 能登记。'
    else {
      onStatus('正在登记成生图道具（install_lora）…')
      const r = await mcp.callTool(
        'install_lora',
        { url: `https://civitai.com/models/${info.modelId}?modelVersionId=${info.versionId}`, name: a.name.trim(), aliases: a.aliases ?? '', strength: a.strength ?? 0 },
        { chat_id: 'lora', message_id: String(Date.now()), model_id: '' },
        onStatus
      )
      registered = r.text
    }
  }
  // ---- 汇总 ----
  const mode = await sparkMode()
  const lines = [describe(info), '']
  lines.push(done.length ? `[LoRA 已安装] 文件 ${file}：\n${done.map((d) => '- ' + d).join('\n')}` : '[LoRA 没有装上]')
  if (failed.length) lines.push(`失败：\n${failed.map((d) => '- ' + d).join('\n')}`)
  if (bListed === true) lines.push('Spark B 的 ComfyUI 已经能在 LoRA 列表里看到它。')
  else if (bListed === null && done.some((d) => d.startsWith(SPARK_HOSTS[0].label))) lines.push(`Spark B 的 ComfyUI 现在没在运行${mode ? `（Spark 是 ${mode.mode} 模式）` : ''}，文件已经放好，B 恢复生图后会自动出现在 LoRA 列表里。`)
  if (done.some((d) => d.startsWith(SPARK_HOSTS[1].label)) && mode && mode.mode !== 'video') lines.push(`Spark A 的视频 ComfyUI 只在 video 模式运行，现在是 ${mode.mode} 模式。切到 video 会停掉当前的语言模型，要先问用户，不要自己切。`)
  if (localListed !== undefined) lines.push(localListed ? '本机 ComfyUI 已经能在 LoRA 列表里看到它。' : '本机 ComfyUI 的 LoRA 列表里暂时没看到它，可能要在 ComfyUI 里刷新一下。')
  if (done.length) {
    const w = info.weight?.text ?? '1.0'
    const tw = info.triggerWords.length ? `，提示词里要带触发词 ${info.triggerWords.slice(0, 3).join(', ')}` : ''
    if (['il', 'pony', 'sd15'].includes(ENG[info.family] ?? '') && done.some((d) => d.startsWith('这台电脑'))) lines.push(`用法：local_image_generate(engine=sdxl, loras="${file.replace(/\.safetensors$/, '')}:${w.split('~').pop()}")${tw}。`)
    else lines.push(`用法：在 ComfyUI 工作流里用 LoraLoader / LoraLoaderModelOnly 选 ${file}，权重 ${w}${tw}。`)
  }
  if (registered) lines.push(`登记生图道具：${registered}`)
  lines.push('请把安装位置、适用底模、触发词和推荐权重如实告诉用户。')
  return lines.join('\n')
}

/** 列出已经装在各处的 LoRA 文件 */
export async function listAll(): Promise<string> {
  const parts: string[] = []
  try {
    const r = await mcp.callTool('luna_lora_list', {}, { chat_id: 'lora', message_id: String(Date.now()), model_id: '' })
    const j: any = r.structured ?? JSON.parse(r.text)
    if (j['spark-b']) parts.push(`${SPARK_HOSTS[0].label}（${j['spark-b'].length} 个）：${j['spark-b'].map((f: any) => f.file).join('、')}`)
    else if (j['spark-b-error']) parts.push(`Spark B：读不到（${j['spark-b-error']}）`)
    if (j['spark-a-video']) parts.push(`${SPARK_HOSTS[1].label}（${j['spark-a-video'].length} 个）：${j['spark-a-video'].map((f: any) => f.file).join('、')}`)
  } catch (e: any) {
    parts.push(`Spark：读不到（${String(e?.message ?? e).slice(0, 100)}）`)
  }
  const local = await localHost()
  if (local.ready) {
    try {
      const l = (await comfy.listModels()).loras
      parts.push(`这台电脑的 ComfyUI（${l.length} 个）：${l.join('、')}`)
    } catch {
      /* localHost 已经判断过能连上 */
    }
  } else parts.push(`这台电脑：${local.why}`)
  return '[LoRA 列表]\n' + parts.join('\n')
}
