// 相对导入没写扩展名时依次试 .ts / .mts / .js（TypeScript 源码里按 bundler 风格省略扩展名，Node 原生 ESM 不认）
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

export async function resolve(specifier, context, next) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z]+$/i.test(specifier) && context.parentURL) {
    const p = fileURLToPath(new URL(specifier, context.parentURL))
    for (const ext of ['.ts', '.mts', '.js']) if (existsSync(p + ext)) return next(pathToFileURL(p + ext).href, context)
  }
  return next(specifier, context)
}
