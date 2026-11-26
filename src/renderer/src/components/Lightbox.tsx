import { useEffect } from 'react'
import { X } from 'lucide-react'
import { useStore } from '../store'

/** 图片灯箱：点开的图片在页面中间预览，点背景 / X / Esc 关闭 */
export default function Lightbox(): JSX.Element {
  const src = useStore((s) => s.preview)!
  const close = (): void => useStore.setState({ preview: null })
  useEffect(() => {
    const on = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [])
  return (
    <div className="fixed bottom-0 left-0 right-0 top-[38px] z-[70] flex items-center justify-center bg-black/80 p-8" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <button className="absolute right-4 top-4 rounded-full bg-white/10 p-2 text-white hover:bg-white/20" title="关闭（Esc）" onClick={close}>
        <X size={20} />
      </button>
      <img src={src} alt="" className="max-h-full max-w-full rounded-lg object-contain shadow-2xl" />
    </div>
  )
}
