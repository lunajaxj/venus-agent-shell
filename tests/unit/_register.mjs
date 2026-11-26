// 单元测试用：注册 resolve 钩子，让 src/main 里不带扩展名的相对导入（'./reqDiff'）在 node --test 下也能解析到 .ts
import { register } from 'node:module'

register('./_resolve.mjs', import.meta.url)
