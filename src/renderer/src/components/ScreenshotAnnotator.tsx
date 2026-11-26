import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Circle, Copy, Minus, MousePointer2, Pencil, Save, Send, Square, Type, Undo2, X } from 'lucide-react'
import { useStore } from '../store'

type Tool = 'select' | 'pen' | 'line' | 'arrow' | 'rect' | 'ellipse' | 'step' | 'text'
interface Shape {
  tool: Tool
  color: string
  width: number
  x0: number
  y0: number
  x1: number
  y1: number
  points?: { x: number; y: number }[]
  text?: string
  step?: number
}

const COLORS = ['#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#ffffff', '#111111']

/** 截图标注：把当前网页截图画在画布上，加箭头 / 框 / 文字等，再复制 / 保存 / 发给模型 */
export default function ScreenshotAnnotator(): JSX.Element {
  const dataUrl = useStore((s) => s.annotate)!
  const close = (): void => useStore.setState({ annotate: null })
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const [tool, setTool] = useState<Tool>('arrow')
  const [color, setColor] = useState('#ef4444')
  const [shapes, setShapes] = useState<Shape[]>([])
  const [draft, setDraft] = useState<Shape | null>(null)
  const [stepNo, setStepNo] = useState(1)
  const [textInput, setTextInput] = useState<{ x: number; y: number; cx: number; cy: number; value: string } | null>(null)
  const width = 3

  // 载入截图，确定画布尺寸
  useEffect(() => {
    const img = new Image()
    img.onload = () => {
      imgRef.current = img
      const c = canvasRef.current
      if (c) {
        c.width = img.naturalWidth
        c.height = img.naturalHeight
        redraw(shapes, null)
      }
    }
    img.src = dataUrl
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataUrl])

  useEffect(() => {
    redraw(shapes, draft)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shapes, draft])

  function drawShape(ctx: CanvasRenderingContext2D, s: Shape): void {
    ctx.strokeStyle = s.color
    ctx.fillStyle = s.color
    ctx.lineWidth = s.width
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    const dx = s.x1 - s.x0
    const dy = s.y1 - s.y0
    if (s.tool === 'pen' && s.points) {
      ctx.beginPath()
      s.points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)))
      ctx.stroke()
    } else if (s.tool === 'line') {
      ctx.beginPath()
      ctx.moveTo(s.x0, s.y0)
      ctx.lineTo(s.x1, s.y1)
      ctx.stroke()
    } else if (s.tool === 'arrow') {
      ctx.beginPath()
      ctx.moveTo(s.x0, s.y0)
      ctx.lineTo(s.x1, s.y1)
      ctx.stroke()
      const a = Math.atan2(dy, dx)
      const h = 10 + s.width * 2
      ctx.beginPath()
      ctx.moveTo(s.x1, s.y1)
      ctx.lineTo(s.x1 - h * Math.cos(a - Math.PI / 6), s.y1 - h * Math.sin(a - Math.PI / 6))
      ctx.lineTo(s.x1 - h * Math.cos(a + Math.PI / 6), s.y1 - h * Math.sin(a + Math.PI / 6))
      ctx.closePath()
      ctx.fill()
    } else if (s.tool === 'rect') {
      ctx.strokeRect(s.x0, s.y0, dx, dy)
    } else if (s.tool === 'ellipse') {
      ctx.beginPath()
      ctx.ellipse(s.x0 + dx / 2, s.y0 + dy / 2, Math.abs(dx / 2), Math.abs(dy / 2), 0, 0, Math.PI * 2)
      ctx.stroke()
    } else if (s.tool === 'step') {
      ctx.beginPath()
      ctx.arc(s.x0, s.y0, 14, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#fff'
      ctx.font = 'bold 16px system-ui'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(String(s.step ?? 1), s.x0, s.y0 + 1)
    } else if (s.tool === 'text' && s.text) {
      ctx.font = `bold ${14 + s.width * 4}px system-ui`
      ctx.textBaseline = 'top'
      ctx.fillText(s.text, s.x0, s.y0)
    }
  }

  function redraw(list: Shape[], d: Shape | null): void {
    const c = canvasRef.current
    const ctx = c?.getContext('2d')
    if (!c || !ctx || !imgRef.current) return
    ctx.clearRect(0, 0, c.width, c.height)
    ctx.drawImage(imgRef.current, 0, 0)
    for (const s of list) drawShape(ctx, s)
    if (d) drawShape(ctx, d)
  }

  // 画布坐标（从显示坐标换算回原图像素）
  function pos(e: React.MouseEvent): { x: number; y: number } {
    const c = canvasRef.current!
    const r = c.getBoundingClientRect()
    return { x: ((e.clientX - r.left) / r.width) * c.width, y: ((e.clientY - r.top) / r.height) * c.height }
  }

  function onDown(e: React.MouseEvent): void {
    if (tool === 'select') return
    const p = pos(e)
    if (tool === 'text') {
      const r = canvasRef.current!.getBoundingClientRect()
      setTextInput({ x: p.x, y: p.y, cx: e.clientX - r.left, cy: e.clientY - r.top, value: '' })
      return
    }
    if (tool === 'step') {
      setShapes((prev) => [...prev, { tool, color, width, x0: p.x, y0: p.y, x1: p.x, y1: p.y, step: stepNo }])
      setStepNo((n) => n + 1)
      return
    }
    setDraft({ tool, color, width, x0: p.x, y0: p.y, x1: p.x, y1: p.y, points: tool === 'pen' ? [p] : undefined })
  }
  function onMove(e: React.MouseEvent): void {
    if (!draft) return
    const p = pos(e)
    setDraft((d) => (d ? { ...d, x1: p.x, y1: p.y, points: d.tool === 'pen' ? [...(d.points ?? []), p] : d.points } : d))
  }
  function onUp(): void {
    if (draft) {
      setShapes((prev) => [...prev, draft])
      setDraft(null)
    }
  }
  function commitText(): void {
    if (textInput && textInput.value.trim()) setShapes((prev) => [...prev, { tool: 'text', color, width, x0: textInput.x, y0: textInput.y, x1: textInput.x, y1: textInput.y, text: textInput.value }])
    setTextInput(null)
  }

  function toDataUrl(): string {
    return canvasRef.current!.toDataURL('image/png')
  }
  async function copyImg(): Promise<void> {
    try {
      const blob = await new Promise<Blob | null>((res) => canvasRef.current!.toBlob(res, 'image/png'))
      if (blob) await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
    } catch {
      /* 剪贴板可能不可用 */
    }
  }
  function saveImg(): void {
    const a = document.createElement('a')
    a.href = toDataUrl()
    a.download = `venus-标注-${Date.now()}.png`
    a.click()
  }
  function sendToModel(): void {
    useStore.setState({ pendingImage: { dataUrl: toDataUrl(), mime: 'image/png' } })
    close()
  }

  const tools: { k: Tool; icon: JSX.Element; label: string }[] = [
    { k: 'select', icon: <MousePointer2 size={16} />, label: '选择' },
    { k: 'pen', icon: <Pencil size={16} />, label: '画笔' },
    { k: 'line', icon: <Minus size={16} />, label: '直线' },
    { k: 'arrow', icon: <ArrowUpRight size={16} />, label: '箭头' },
    { k: 'rect', icon: <Square size={16} />, label: '矩形' },
    { k: 'ellipse', icon: <Circle size={16} />, label: '椭圆' },
    { k: 'step', icon: <span className="text-[13px] font-bold">①</span>, label: '步骤' },
    { k: 'text', icon: <Type size={16} />, label: '文字' }
  ]

  return (
    <div className="fixed bottom-0 left-0 right-0 top-[38px] z-[60] flex flex-col bg-black/70" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      {/* 画布（居中，占满上方） */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto px-4 pt-4">
        <div className="relative w-fit">
          <canvas
            ref={canvasRef}
            className="max-h-full max-w-full rounded-lg bg-white shadow-2xl"
            style={{ cursor: tool === 'select' ? 'default' : 'crosshair' }}
            onMouseDown={onDown}
            onMouseMove={onMove}
            onMouseUp={onUp}
            onMouseLeave={onUp}
          />
          {textInput && (
            <input
              autoFocus
              className="absolute rounded border border-accent bg-white px-1 text-[14px] text-black shadow"
              style={{ left: textInput.cx, top: textInput.cy }}
              value={textInput.value}
              placeholder="输入文字，回车确认"
              onChange={(e) => setTextInput({ ...textInput, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitText()
                if (e.key === 'Escape') setTextInput(null)
              }}
              onBlur={commitText}
            />
          )}
        </div>
      </div>
      {/* 底部：工具条（跟 Claude 一样放在下面） */}
      <div className="flex flex-wrap items-center justify-center gap-1 px-3 py-3">
        <div className="flex items-center gap-0.5 rounded-xl border border-line bg-card p-1 shadow-lg">
          {tools.map((t) => (
            <button key={t.k} title={t.label} className={`rounded-lg p-2 ${tool === t.k ? 'bg-accent/15 text-accent' : 'text-ink-2 hover:bg-bubble hover:text-ink'}`} onClick={() => setTool(t.k)}>
              {t.icon}
            </button>
          ))}
          <div className="mx-1 h-6 w-px bg-line" />
          {COLORS.map((c) => (
            <button key={c} title="颜色" className={`h-6 w-6 rounded-full border ${color === c ? 'border-ink ring-2 ring-accent/40' : 'border-line'}`} style={{ background: c }} onClick={() => setColor(c)} />
          ))}
          <div className="mx-1 h-6 w-px bg-line" />
          <button title="撤销" className="rounded-lg p-2 text-ink-2 hover:bg-bubble hover:text-ink disabled:opacity-30" disabled={!shapes.length} onClick={() => setShapes((p) => p.slice(0, -1))}>
            <Undo2 size={16} />
          </button>
        </div>
        <div className="flex items-center gap-0.5 rounded-xl border border-line bg-card p-1 shadow-lg">
          <button title="复制到剪贴板" className="flex h-9 items-center gap-1 rounded-lg px-2.5 text-[13px] text-ink-2 hover:bg-bubble hover:text-ink" onClick={copyImg}>
            <Copy size={15} /> 复制
          </button>
          <button title="保存为图片" className="flex h-9 items-center gap-1 rounded-lg px-2.5 text-[13px] text-ink-2 hover:bg-bubble hover:text-ink" onClick={saveImg}>
            <Save size={15} /> 保存
          </button>
          <button title="把标注好的图加到输入框" className="flex h-9 items-center gap-1 rounded-lg px-2.5 text-[13px] text-white" style={{ background: 'var(--c-accent, #d97757)' }} onClick={sendToModel}>
            <Send size={15} /> 发给模型
          </button>
          <button title="关闭" className="flex h-9 w-9 items-center justify-center rounded-lg text-ink-2 hover:bg-bubble hover:text-ink" onClick={close}>
            <X size={16} />
          </button>
        </div>
      </div>
    </div>
  )
}
