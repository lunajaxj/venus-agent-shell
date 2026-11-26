/** 文件转文字：txt / md / 代码直接读，pdf 用 pdf-parse，docx 用 mammoth（附件和查资料共用） */
export async function extractText(name: string, buf: Buffer): Promise<{ text?: string; info?: string; error?: string }> {
  const ext = (name.toLowerCase().split('.').pop() ?? '').trim()
  try {
    if (ext === 'pdf') {
      const pdf = (await import('pdf-parse')).default as unknown as (b: Buffer) => Promise<{ text: string; numpages: number }>
      const r = await pdf(buf)
      return { text: r.text, info: `${r.numpages} 页` }
    }
    if (ext === 'docx') {
      const mammoth = await import('mammoth')
      const r = await mammoth.extractRawText({ buffer: buf })
      return { text: r.value, info: 'docx' }
    }
    if (['xlsx', 'xls', 'pptx', 'doc'].includes(ext)) return { error: `暂不支持 .${ext}，请先转成 txt / csv / pdf` }
    let bad = 0
    for (const b of buf.subarray(0, 4000)) if (b === 0) bad++
    if (bad > 2) return { error: '二进制文件，无法作为文本读取' }
    return { text: buf.toString('utf-8').replace(/^﻿/, ''), info: '' }
  } catch (e: any) {
    return { error: String(e?.message ?? e) }
  }
}
