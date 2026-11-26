/**
 * 长文写作辅助：
 *  - detectWordTarget：从用户的话里识别字数要求（"不少于 8000 字""8000-10000 字""每章一万字，写两章"）
 *  - styleReport：按规则统计 AI 腔（"不是…而是…"、破折号、套话、设问自答、段尾升华），给模型一份可操作的修改清单
 *  - DEFAULT_WRITING_STYLE：默认写作要求，设置里可改
 */

export const DEFAULT_WRITING_STYLE = `写文章时避免 AI 腔：
- 不用"不是…而是…""不仅…更…""既不…也不…""不能…也不能…"这类对比套话；想强调就直接陈述。
- 不用破折号（——），不用省略号拖尾；一句话说一件事。
- 不写空话和总结式废话：值得注意的是、不得不说、总的来说、综上所述、换句话说、某种意义上、毫无疑问、不可否认、归根结底、与其说…不如说。
- 不排比三连，不设问自答，不在段尾升华主题，不用"让我们…"号召读者。
- 少堆形容词，多写具体的名词、动作、细节、对话和数字；场景要落到实处。
- 不替读者总结感受（"这是一种…的力量"），把判断留给读者。`

/** 中文数字 / 阿拉伯数字（含 万、千、小数、逗号）转成整数；解析不了返回 0 */
export function cnNumber(raw: string): number {
  const s = raw.replace(/[,，\s]/g, '')
  if (!s) return 0
  // 纯阿拉伯数字，可带 万 / 千 / k / w
  const m = s.match(/^(\d+(?:\.\d+)?)(万|w|W|千|k|K)?$/)
  if (m) {
    const n = parseFloat(m[1])
    const unit = m[2]
    return Math.round(n * (unit === '万' || unit === 'w' || unit === 'W' ? 10000 : unit ? 1000 : 1))
  }
  // 中文数字：一万二、八千、两万五千、三千五
  const digit: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const unit: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 }
  let total = 0
  let section = 0
  let num = 0
  let lastUnit = 0
  for (const ch of s) {
    if (ch in digit) num = digit[ch]
    else if (ch in unit) {
      const u = unit[ch]
      lastUnit = u
      if (u === 10000) {
        total = (total + section + num) * u
        section = 0
        num = 0
      } else {
        section += (num || 1) * u
        num = 0
      }
    } else return 0
  }
  // 口语省略：“一万二”= 12000、“三千五”= 3500、“两百五”= 250（末尾孤数按上一单位的十分之一算）
  if (num && lastUnit >= 100) num *= lastUnit / 10
  return total + section + num
}

export interface WordTarget {
  /** 全文最少字数 */
  min: number
  /** 全文最多字数（可选） */
  max?: number
  /** 识别依据（原话片段） */
  from: string
}

const NUM = '[0-9一二两三四五六七八九十百千万\\.,，]+(?:万|w|W|千|k|K)?'

/** 识别用户话里的字数要求；没有返回 null */
export function detectWordTarget(text: string): WordTarget | null {
  const t = text.replace(/\s+/g, '')
  let min = 0
  let max: number | undefined
  let from = ''
  let m: RegExpMatchArray | null
  // 只有上限（“5000 字以内”“不超过 5000 字”）：没有需要补足的下限，不处理
  if (new RegExp(`(${NUM})(?:个)?字(?:以内|以下|之内|为限)`).test(t) || new RegExp(`(?:不超过|最多|至多|不得超过)(${NUM})(?:个)?字`).test(t)) return null
  // 8000-10000 字 / 8000 到 10000 字 / 8000～10000 字
  if ((m = t.match(new RegExp(`(${NUM})[-~～—至到](${NUM})(?:个)?字`)))) {
    min = cnNumber(m[1])
    max = cnNumber(m[2])
    from = m[0]
  } else if ((m = t.match(new RegExp(`(?:不少于|至少|不低于|不下于|起码|最少)(${NUM})(?:个)?字`)))) {
    min = cnNumber(m[1])
    from = m[0]
  } else if ((m = t.match(new RegExp(`(${NUM})(?:个)?字(?:以上|起|打底)`)))) {
    min = cnNumber(m[1])
    from = m[0]
  } else if ((m = t.match(new RegExp(`(${NUM})(?:个)?字(?:左右|上下|大概|大约|差不多)`)))) {
    min = Math.round(cnNumber(m[1]) * 0.9)
    from = m[0]
  } else if ((m = t.match(new RegExp(`(?:大概|大约|约|差不多|控制在|写(?:个|一篇|一个|一段|一章|一份)?|凑够|凑到|达到)(${NUM})(?:个)?字`)))) {
    min = Math.round(cnNumber(m[1]) * 0.9)
    from = m[0]
  }
  if (!min || min < 100 || min > 500_000) return null
  if (max && max < min) max = undefined
  // "每章 / 每节 N 字" 且说了章数：总字数按章数相乘
  if (/(每章|每节|每篇|每回|一章|单章)/.test(from) || /(每章|每节|每篇|每回)[^。]{0,8}$/.test(t.slice(0, t.indexOf(from)))) {
    const c = t.match(/(?:写|共|分|一共|总共|分成|分为)([0-9一二两三四五六七八九十]+)(?:章|节|篇|回|部分)/)
    const n = c ? cnNumber(c[1]) : 0
    if (n > 1) {
      min *= n
      if (max) max *= n
      from += `×${n}`
    }
  }
  return { min, max, from }
}

interface StyleRule {
  label: string
  re: RegExp
}

const RULES: StyleRule[] = [
  { label: '不是…而是', re: /不是[^。！？\n]{1,30}?而是/g },
  { label: '不仅…更/还', re: /不仅[^。！？\n]{1,30}?(?:更|还|也|甚至)/g },
  { label: '既不…也不 / 不能…也不能', re: /(?:既不|不能|不会|无法|不是)[^。！？\n]{1,24}?也(?:不|不能|不会|无法|不是)/g },
  { label: '破折号', re: /——|—/g },
  { label: '套话', re: /值得注意的是|不得不说|总的来说|综上所述|换句话说|某种意义上|从某种程度上|毫无疑问|不可否认|归根结底|说到底|与其说|让我们|不言而喻|事实上，|可以说，|众所周知/g },
  { label: '设问自答', re: /[？?]\s*(?:答案是|答案很简单|其实|是的|没错|当然)/g },
  { label: '升华句', re: /这(?:就|也|才|或许)?是[^。！？\n]{0,14}(?:的力量|的意义|的答案|的真谛|的开始|的全部)/g }
]

export interface StyleIssue {
  label: string
  count: number
  samples: string[]
}

/** 统计一段文字里的 AI 腔 */
export function styleIssues(text: string): StyleIssue[] {
  const out: StyleIssue[] = []
  for (const r of RULES) {
    const samples: string[] = []
    let count = 0
    for (const m of text.matchAll(r.re)) {
      count++
      if (samples.length < 2) {
        const i = m.index ?? 0
        samples.push(text.slice(Math.max(0, i - 6), Math.min(text.length, i + m[0].length + 8)).replace(/\s+/g, ' '))
      }
    }
    if (count) out.push({ label: r.label, count, samples })
  }
  return out
}

/** 给工具结果用的风格检查文字；没有问题返回空串 */
export function styleReport(text: string): string {
  const issues = styleIssues(text)
  if (!issues.length) return ''
  const total = issues.reduce((a, b) => a + b.count, 0)
  const parts = issues.map((i) => `${i.label} ×${i.count}（例：${i.samples.map((s) => `"${s}"`).join('、')}）`)
  return `\n【风格检查】这段里有 ${total} 处 AI 腔：${parts.join('；')}。请用 doc_replace 逐处改成直接陈述（删掉对比套话和破折号，拆成短句），改完不必再汇报清单。`
}
