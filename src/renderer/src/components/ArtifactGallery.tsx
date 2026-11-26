import { useEffect, useState } from 'react'
import { ImageIcon, X } from 'lucide-react'
import { useStore } from '../store'

/** 全局 Artifacts 画廊：汇总所有生成 / 保存过的图片，点开在中间预览 */
export default function ArtifactGallery(): JSX.Element {
  const close = (): void => useStore.setState({ galleryOpen: false })
  const [imgs, setImgs] = useState<{ url: string; file: string; time: number }[]>([])
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    window.luna.media
      .listImages()
      .then((r) => setImgs(r))
      .finally(() => setLoading(false))
  }, [])
  return (
    <div className="fixed bottom-0 left-0 right-0 top-[38px] z-50 flex items-center justify-center bg-black/30" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="flex h-[680px] max-h-[92vh] w-[860px] max-w-[95vw] flex-col overflow-hidden rounded-2xl border border-line bg-page shadow-2xl">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div className="flex items-center gap-2 font-serif text-[16px] font-semibold text-ink">
            <ImageIcon size={16} className="text-accent" /> Artifacts 画廊
            <span className="text-[12px] font-normal text-ink-3">{imgs.length} 张</span>
          </div>
          <button className="rounded-md p-1 text-ink-3 hover:bg-bubble hover:text-ink" onClick={close}>
            <X size={18} />
          </button>
        </div>
        <div className="flex-1 overflow-auto p-4">
          {loading ? (
            <div className="flex h-full items-center justify-center text-[13px] text-ink-3">加载中…</div>
          ) : imgs.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center text-center text-ink-3">
              <ImageIcon size={28} />
              <div className="mt-2 text-[13px]">还没有生成的图片</div>
              <div className="mt-1 text-[12px]">让模型生图、或保存的截图都会出现在这里</div>
            </div>
          ) : (
            <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">
              {imgs.map((im) => (
                <button key={im.file} className="group relative aspect-square overflow-hidden rounded-lg border border-line bg-card" onClick={() => useStore.setState({ preview: im.url })} title={new Date(im.time).toLocaleString('zh-CN', { hour12: false })}>
                  <img src={im.url} className="h-full w-full cursor-zoom-in object-cover transition group-hover:scale-105" alt="" loading="lazy" />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
