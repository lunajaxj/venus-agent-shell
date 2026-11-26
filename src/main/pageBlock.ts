// 补读到的页面是不是验证页 / 登录墙 / 付费墙（纯文本规则，不依赖 Electron，tests/unit/pageRescue.test.ts 直接测）

/** 被拦的类型：verify = 真人验证页（Cloudflare、彭博的"unusual activity"）；login = 只有"请登录"的登录墙；empty = 几乎没字 */
export type BlockKind = 'verify' | 'login' | 'empty'

export function blockKind(text: string): BlockKind | null {
  const t = text.trim()
  const head = t.slice(0, 800)
  if (/verify you are human|are you a robot|security verification|unusual activity|checking your browser|请完成安全验证|访问验证|captcha/i.test(head)) return 'verify'
  // 短页面里出现登录 / 注册提示：多半是登录墙（Instagram、LinkedIn 未登录等）
  if (t.length < 1500 && /\b(log ?in|sign ?up|sign in)\b|登录|注册/i.test(head)) return 'login'
  if (t.length < 200) return 'empty'
  return null
}

/** 验证页、登录墙、几乎没字的页面：不算读到，免得把这些文字当正文交给模型 */
export function isBlocked(text: string): boolean {
  return blockKind(text) !== null
}

/** 被拦时写进结果、让模型转告用户的话（Venus 右侧浏览器和后台补读共用登录状态，用户在那里登录 / 过一次验证后就能重读） */
export function blockedHint(kind: BlockKind): string {
  if (kind === 'verify') return 'Venus 浏览器打开也被拦在了真人验证页。请告诉用户：在 Venus 右侧浏览器打开这个网址，自己过一次验证，再让你重读，不要自己去点验证'
  if (kind === 'login') return 'Venus 浏览器打开也只看到登录页。请告诉用户：在 Venus 右侧浏览器打开这个网站并登录，再让你重读'
  return 'Venus 浏览器打开也没有读到正文'
}

/** 付费墙：读到的只是开头（纽约时报、华尔街日报等），给模型标明 */
export function isPaywalled(text: string): boolean {
  if (/subscribe to (continue|read)|subscribers? only|already a subscriber|this article is for subscribers|continue reading your article with|preview view of this article|checking your access|订阅后阅读/i.test(text)) return true
  // 新闻页读到的字很少、又提到订阅：多半只露了开头（华尔街日报这类）
  return text.length < 4000 && /\bsubscri(be|ption)\b/i.test(text)
}
