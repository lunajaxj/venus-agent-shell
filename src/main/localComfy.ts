/**
 * 本机生图：直接调这台电脑（或局域网里另一台）上的 ComfyUI（默认 http://127.0.0.1:8188）。
 * 与 Spark 的 generate_image 并存：GLM 双机模式下 Spark 不能生图，就用这个；重型改图仍走 Spark 的 single 模式。
 *
 * 工作流（API 格式）按 16G 显存设计：
 *  - flux   : FLUX.1-dev fp8（UNETLoader weight_dtype fp8）+ t5xxl fp8 + clip_l + ae
 *  - sdxl   : Illustrious / Pony / SD1.5 底模 + 道具 LoRA（文件名在 models/loras 里）
 *  - kontext: FLUX Kontext fp8 按参考图改图
 */
import { randomUUID } from 'crypto'
import { getSettings } from './settings'

export interface ComfyResult {
  images: { data: string; mime: string }[]
  text: string
}

const SIZES: Record<string, [number, number]> = { 方图: [1024, 1024], 横图: [1344, 768], 竖图: [768, 1344], square: [1024, 1024], landscape: [1344, 768], portrait: [768, 1344] }

function base(): string {
  return (getSettings().localComfyUrl || 'http://127.0.0.1:8188').replace(/\/+$/, '')
}

async function api(path: string, init?: RequestInit): Promise<any> {
  const r = await fetch(base() + path, { ...init, signal: AbortSignal.timeout(30_000) })
  if (!r.ok) throw new Error(`ComfyUI ${path} ${r.status}: ${(await r.text()).slice(0, 200)}`)
  const ct = r.headers.get('content-type') || ''
  return ct.includes('json') ? r.json() : r.arrayBuffer()
}

export async function health(): Promise<string> {
  const j = await api('/system_stats')
  const dev = j?.devices?.[0]
  return `${j?.system?.comfyui_version ?? ''} ${dev?.name ?? ''} 显存 ${dev ? Math.round(dev.vram_total / 1073741824) : '?'}G`
}

/** 列出可用的底模 / LoRA 文件名（给模型选用） */
export async function listModels(): Promise<{ checkpoints: string[]; loras: string[]; diffusion: string[] }> {
  const get = async (t: string): Promise<string[]> => {
    try {
      return (await api(`/models/${t}`)) as string[]
    } catch {
      return []
    }
  }
  return { checkpoints: await get('checkpoints'), loras: await get('loras'), diffusion: await get('diffusion_models') }
}

function fluxGraph(prompt: string, w: number, h: number, seed: number, steps: number, unet: string): Record<string, unknown> {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'fp8_e4m3fn' } },
    '2': { class_type: 'DualCLIPLoader', inputs: { clip_name1: 't5xxl_fp8_e4m3fn_scaled.safetensors', clip_name2: 'clip_l.safetensors', type: 'flux' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: prompt } },
    '5': { class_type: 'FluxGuidance', inputs: { conditioning: ['4', 0], guidance: 3.5 } },
    '6': { class_type: 'EmptySD3LatentImage', inputs: { width: w, height: h, batch_size: 1 } },
    '7': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['5', 0], negative: ['4', 0], latent_image: ['6', 0], seed, steps, cfg: 1.0, sampler_name: 'euler', scheduler: 'simple', denoise: 1.0 } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'venus/flux' } }
  }
}

function sdxlGraph(prompt: string, negative: string, w: number, h: number, seed: number, steps: number, ckpt: string, loras: { file: string; strength: number }[]): Record<string, unknown> {
  const g: Record<string, any> = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } }
  }
  let model: [string, number] = ['1', 0]
  let clip: [string, number] = ['1', 1]
  loras.forEach((l, i) => {
    const id = `l${i}`
    g[id] = { class_type: 'LoraLoader', inputs: { model, clip, lora_name: l.file, strength_model: l.strength, strength_clip: l.strength } }
    model = [id, 0]
    clip = [id, 1]
  })
  Object.assign(g, {
    '4': { class_type: 'CLIPTextEncode', inputs: { clip, text: prompt } },
    '5': { class_type: 'CLIPTextEncode', inputs: { clip, text: negative } },
    '6': { class_type: 'EmptyLatentImage', inputs: { width: w, height: h, batch_size: 1 } },
    '7': { class_type: 'KSampler', inputs: { model, positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0], seed, steps, cfg: 6.0, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise: 1.0 } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['1', 2] } },
    '9': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'venus/sdxl' } }
  })
  return g
}

function kontextGraph(prompt: string, imageName: string, seed: number, steps: number): Record<string, unknown> {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'flux1-dev-kontext_fp8_scaled.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'DualCLIPLoader', inputs: { clip_name1: 't5xxl_fp8_e4m3fn_scaled.safetensors', clip_name2: 'clip_l.safetensors', type: 'flux' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
    '10': { class_type: 'LoadImage', inputs: { image: imageName } },
    '11': { class_type: 'FluxKontextImageScale', inputs: { image: ['10', 0] } },
    '12': { class_type: 'VAEEncode', inputs: { pixels: ['11', 0], vae: ['3', 0] } },
    '4': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: prompt } },
    '13': { class_type: 'ReferenceLatent', inputs: { conditioning: ['4', 0], latent: ['12', 0] } },
    '5': { class_type: 'FluxGuidance', inputs: { conditioning: ['13', 0], guidance: 3.0 } },
    '7': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['5', 0], negative: ['4', 0], latent_image: ['12', 0], seed, steps, cfg: 1.0, sampler_name: 'euler', scheduler: 'simple', denoise: 1.0 } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'venus/kontext' } }
  }
}

async function upload(data: Buffer, name: string, mime: string): Promise<string> {
  const form = new FormData()
  form.append('image', new Blob([data], { type: mime }), name)
  form.append('overwrite', 'true')
  const r = await fetch(base() + '/upload/image', { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) })
  if (!r.ok) throw new Error(`上传参考图失败 ${r.status}`)
  return ((await r.json()) as { name: string }).name
}

/** 提交工作流并等待完成，返回图片 */
async function run(graph: Record<string, unknown>, onStatus: (s: string) => void, timeoutMs: number): Promise<Buffer[]> {
  const clientId = randomUUID()
  const r = await api('/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: graph, client_id: clientId }) })
  if (r?.error) throw new Error(`ComfyUI 拒绝了工作流：${JSON.stringify(r.error).slice(0, 300)} ${JSON.stringify(r.node_errors ?? {}).slice(0, 300)}`)
  const id = r.prompt_id as string
  const t0 = Date.now()
  for (;;) {
    await new Promise((res) => setTimeout(res, 1500))
    if (Date.now() - t0 > timeoutMs) throw new Error('生图超时')
    const hist = (await api(`/history/${id}`)) as Record<string, any>
    const h = hist?.[id]
    if (h?.status?.status_str === 'error') throw new Error(`ComfyUI 执行出错：${JSON.stringify(h.status.messages ?? '').slice(0, 300)}`)
    if (h?.outputs) {
      const out: Buffer[] = []
      for (const node of Object.values(h.outputs) as any[]) {
        for (const im of node.images ?? []) {
          const buf = (await api(`/view?filename=${encodeURIComponent(im.filename)}&subfolder=${encodeURIComponent(im.subfolder ?? '')}&type=${im.type ?? 'output'}`)) as ArrayBuffer
          out.push(Buffer.from(buf))
        }
      }
      if (out.length) return out
    }
    try {
      const q = (await api('/queue')) as { queue_running: any[]; queue_pending: any[] }
      const pos = q.queue_pending.findIndex((x) => x[1] === id)
      onStatus(pos >= 0 ? `排队中，前面 ${pos + 1 + q.queue_running.length} 个任务…` : `正在生成… ${Math.round((Date.now() - t0) / 1000)} 秒`)
    } catch {
      /* 忽略 */
    }
  }
}

export async function generate(args: Record<string, unknown>, onStatus: (s: string) => void, reference?: { data: Buffer; mime: string }): Promise<ComfyResult> {
  const prompt = String(args.prompt ?? '').trim()
  if (!prompt) return { images: [], text: '[本机生图] 没有提示词。' }
  const engine = String(args.engine ?? 'flux')
  const seed = Number(args.seed) > 0 ? Number(args.seed) : Math.floor(Math.random() * 2 ** 31)
  const [w, h] = SIZES[String(args.size ?? '方图')] ?? SIZES['方图']
  let graph: Record<string, unknown>
  let label = ''
  const models = await listModels()
  if (engine === 'kontext' || reference) {
    if (!reference) return { images: [], text: '[本机生图] 改图模式需要参考图：用户要先在对话里附一张图。' }
    onStatus('上传参考图…')
    const name = await upload(reference.data, `venus_ref_${Date.now()}.png`, reference.mime)
    graph = kontextGraph(prompt, name, seed, Number(args.steps) || 20)
    label = 'Kontext 改图'
  } else if (engine === 'sdxl') {
    const want = String(args.checkpoint ?? '')
    const ckpt = models.checkpoints.find((c) => c.toLowerCase().includes(want.toLowerCase())) ?? models.checkpoints.find((c) => /illustrious/i.test(c)) ?? models.checkpoints[0]
    if (!ckpt) return { images: [], text: '[本机生图] ComfyUI 里没有任何 checkpoints。' }
    const loras = String(args.loras ?? '')
      .split(/[,，\s]+/)
      .filter(Boolean)
      .map((n) => {
        const [file, s] = n.split(':')
        const f = models.loras.find((l) => l.toLowerCase().includes(file.toLowerCase()))
        return f ? { file: f, strength: Number(s) || 0.9 } : null
      })
      .filter((x): x is { file: string; strength: number } => !!x)
    graph = sdxlGraph(prompt, String(args.negative ?? 'lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, jpeg artifacts, signature, watermark, username, blurry'), w, h, seed, Number(args.steps) || 28, ckpt, loras)
    label = `SDXL（${ckpt}${loras.length ? ' + ' + loras.map((l) => l.file).join(', ') : ''}）`
  } else {
    const unet = models.diffusion.find((d) => /flux1-dev-fp8/i.test(d)) ?? models.diffusion.find((d) => /flux1-dev\.safetensors/i.test(d))
    if (!unet) return { images: [], text: '[本机生图] 没有找到 FLUX 模型文件（diffusion_models/flux1-dev-fp8.safetensors）。' }
    graph = fluxGraph(prompt, w, h, seed, Number(args.steps) || 20, unet)
    label = 'FLUX 文生图'
  }
  onStatus(`${label} ${w}×${h}，seed ${seed}…`)
  const t0 = Date.now()
  const imgs = await run(graph, onStatus, 15 * 60 * 1000)
  const dt = Math.round((Date.now() - t0) / 1000)
  onStatus(`完成（${dt} 秒）`)
  return { images: imgs.map((b) => ({ data: b.toString('base64'), mime: 'image/png' })), text: `[本机生图] ${label} 完成，${w}×${h}，seed ${seed}，用时 ${dt} 秒，${imgs.length} 张图已显示给用户。` }
}
