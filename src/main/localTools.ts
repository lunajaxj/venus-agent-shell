/**
 * 桌面端内置工具（不经 MCP，在主进程里直接执行）：
 * - memory_search / memory_save / memory_update / memory_delete：结构化长期记忆（memory.ts，设置里可查看 / 编辑）
 * - knowledge_search：在设置里登记的知识库文件里按关键词检索
 * - list_local_dir / read_local_file / search_local_files：读这台电脑上的文件（限设置里允许的目录）
 * - browser_open / browser_read：操作右侧本机浏览器（打开网址 / 读取用户正在看的页面，含截图）
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { basename, join, resolve, sep } from 'path'
import { listModels } from './llm'
import * as confirm from './confirm'
import { extractText } from './textExtract'
import * as mcp from './mcp'
import * as browser from './browser'
import * as webapi from './webapi'
import * as vault from './vault'
import * as agentLog from './agentLog'
import { cookiePlaceholder, headerPlaceholder, isSensitiveHeader, parsePlaceholders, resolvedPath } from './vaultCore'
import * as reqDiff from './reqDiff'
import * as trace from './trace'
import * as record from './record'
import * as apiDocMod from './apiDoc'
import * as apiCheckMod from './apiCheck'
import { formatFrame, selectFrames, summarizeWs } from './wsCore'
import * as mitm from './mitm'
import * as video from './video'
import * as beautify from 'js-beautify'
import * as comfy from './localComfy'
import { styleReport } from './writing'
import * as docs from './docs'
import { readMediaBase64 } from './media'
import { getSettings } from './settings'
import { getSession, saveSession } from './store'
import * as memory from './memory'
import * as lora from './lora'
import * as claudeCode from './claudeCode'
import type { MemoryDraft, SessionDoc } from '@shared/types'

/** 当前正在执行工具的会话（agent 在调用前设置） */
let currentSessionId = ''
/** 本轮的停止信号（长时间运行的内置工具要跟着停） */
let currentSignal: AbortSignal | undefined
export function setSessionContext(id: string, signal?: AbortSignal): void {
  currentSessionId = id
  currentSignal = signal
}
/** 内置工具的进度上报（agent 在调用前设置，用于工具卡片的状态行） */
let statusSink: ((s: string) => void) | null = null
export function setStatusSink(fn: ((s: string) => void) | null): void {
  statusSink = fn
}
/** 文稿被模型改动后的回调（agent 用它把新会话推给界面） */
export let onDocChanged: ((sessionId: string) => void) | null = null
export function setDocChangedHandler(fn: (sessionId: string) => void): void {
  onDocChanged = fn
}

export interface LocalToolResult {
  text: string
  images?: { data: string; mime: string }[]
  /** 工具本身判定为失败（如 browser_click 被刹车拒绝） */
  error?: boolean
  /** 浏览器工具给 agent 刹车用的信息：这次点的目标键、页面有没有变化、操作后的页面指纹 */
  meta?: BrowserMeta
}

export interface BrowserMeta {
  /** 点击类工具这次操作的目标键（ref:5 / text:广告 / selector:… / el:li 广告），同一元素反复点无效时按它计数 */
  targets?: string[]
  /** 操作后页面有没有可见变化（点击类工具才有） */
  changed?: boolean
  /** 操作后的页面指纹（URL + 可见文字摘要） */
  page?: string
}

/** 每个会话里本轮被刹车拦住的点击目标键（agent.ts 每轮开始时换一个新 Set） */
const blockedClickTargets = new Map<string, Set<string>>()
export function setBlockedClickTargets(sessionId: string, set: Set<string>): void {
  blockedClickTargets.set(sessionId, set)
}

/** 点击目标的计数键：参数键（ref / text / selector）+ 元素键（标签名 + 文字，不同参数点到同一个元素时归为一个） */
function clickKeys(argKey: string, label: string | null | undefined): string[] {
  const keys: string[] = []
  if (argKey) keys.push(argKey)
  if (label) keys.push(`el:${label}`)
  return keys
}

/** browser_eval 的代码里有没有点击 / 跳转动作：有就按点击类工具处理（结果带"变化"对比） */
const EVAL_CLICK_RE = /\.click\s*\(|dispatchEvent\s*\(|\.submit\s*\(|window\.open\s*\(|location\.(href\s*=|assign\s*\(|replace\s*\()/

const DEFS: Record<string, Record<string, unknown>> = {
  claude_code: {
    type: 'function',
    function: {
      name: 'claude_code',
      description: '【编码 Agent】把一个编程任务交给 Claude Code 在本机某个项目目录里执行：它会自己读代码、改文件、跑命令、看报错再改，做完返回它做了什么和改了哪些文件。适用于加功能、修 bug、重构、写测试、排查报错、解释项目代码。它用的是和你同一个本地模型，但带完整的代码工具链，所以改代码一律交给它，不要自己用 read_local_file / write_local_file 一点点改。任务描述要具体：改什么、在哪个模块、怎么算做完；一次交一个任务，大任务拆开交。执行前会弹窗请用户确认。',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '任务描述（可多行）：要做什么、相关的类 / 文件 / 接口、验收标准。用户原话里有的细节都带上' },
          cwd: { type: 'string', description: '项目根目录的绝对路径，例如 D:/JavaProjects/xxx（必须在允许访问的目录下）' },
          max_turns: { type: 'integer', description: '最多多少轮工具调用；不填不限制。只是问问题、看代码的小任务可以给 15' }
        },
        required: ['task', 'cwd']
      }
    }
  },
  memory_save: {
    type: 'function',
    function: {
      name: 'memory_save',
      description: '新建一条长期记忆（以后的对话会按相关性带上）。写之前先用 memory_search 查重，已有相近的就改用 memory_update。用户纠正你、提出"以后要 / 不要…"时记成 feedback；关于用户本人的事实记 user；进行中的事记 project；外部资料位置记 reference。一次一条，简短具体。',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['feedback', 'user', 'project', 'reference'], description: '类型' },
          name: { type: 'string', description: '简短名称，英文小写短横线词组，例如 python-utf8-header' },
          description: { type: 'string', description: '一句话摘要，会出现在每次对话的记忆索引里' },
          content: { type: 'string', description: '规则或事实本身，写清楚什么情况下怎么做' },
          why: { type: 'string', description: '原因：用户为什么这样要求（feedback / project 必填）' },
          how: { type: 'string', description: '怎么用：以后在什么情况下照做（feedback / project 必填）' }
        },
        required: ['type', 'name', 'description', 'content']
      }
    }
  },
  memory_search: {
    type: 'function',
    function: {
      name: 'memory_search',
      description: '按关键词搜索长期记忆，返回最相关的几条全文。写记忆前先用它查重；需要某条记忆的细节时也用它。query 留空列出全部。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '关键词或一句话' }, type: { type: 'string', description: '只看某类：feedback / user / project / reference' }, limit: { type: 'integer', description: '最多返回几条，默认 5' } }
      }
    }
  },
  memory_update: {
    type: 'function',
    function: {
      name: 'memory_update',
      description: '修改一条已有的记忆（按 name 找），只填要改的字段。用户的新要求和旧记忆有出入、或要补充时用它，不要另建一条重复的。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '要改的那条记忆的 name' },
          new_name: { type: 'string', description: '改名（可选）' },
          type: { type: 'string', enum: ['feedback', 'user', 'project', 'reference'] },
          description: { type: 'string' },
          content: { type: 'string', description: '新的正文（整段替换）' },
          why: { type: 'string' },
          how: { type: 'string' }
        },
        required: ['name']
      }
    }
  },
  memory_delete: {
    type: 'function',
    function: {
      name: 'memory_delete',
      description: '删除一条过时或错误的记忆（按 name）。用户说"忘掉 / 不用再记…"时用。',
      parameters: { type: 'object', properties: { name: { type: 'string', description: '记忆的 name' }, reason: { type: 'string', description: '为什么删' } }, required: ['name'] }
    }
  },
  lora_inspect: {
    type: 'function',
    function: {
      name: 'lora_inspect',
      description: '识别一个 LoRA 适用哪个底模、能放到哪台机器的 ComfyUI、触发词和推荐权重（不下载）。用户发来 Civitai 链接、LoRA 下载地址或电脑上的 .safetensors 文件，问"这个能不能用 / 是哪个底模的"时调用；要安装时直接用 lora_install。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Civitai 模型链接（civitai.com/models/…，可带 ?modelVersionId=）、https 下载地址，或这台电脑上 .safetensors 文件的完整路径' },
          version_id: { type: 'integer', description: '指定 Civitai 版本号（可选）' }
        },
        required: ['source']
      }
    }
  },
  lora_install: {
    type: 'function',
    function: {
      name: 'lora_install',
      description: 'LoRA 一键安装：识别底模，下载并放进有这个底模的 ComfyUI（Spark B 生图 / 视频、Spark A 视频 ComfyUI、这台电脑的 ComfyUI），刷新 LoRA 列表，返回触发词和推荐权重。底模不兼容时不下载，并说明该配哪个底模。支持 Civitai 链接、任意 https 下载地址、电脑上已下载的文件。比 install_lora 更通用，用户要装 LoRA 时优先用它；要同时登记成生图道具（画图时说中文名就用上）就填 name。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Civitai 模型链接、https 下载地址，或这台电脑上 .safetensors 文件的完整路径' },
          version_id: { type: 'integer', description: '指定 Civitai 版本号（可选；不填自动挑 Spark 上有底模的版本）' },
          targets: { type: 'string', description: '只装到哪些地方，逗号分隔：spark-b、spark-a-video、local；不填 = 所有能用的' },
          name: { type: 'string', description: '可选：登记成生图道具的中文名（只对 Civitai 上的 Illustrious / Pony / SDXL / FLUX.1 / SD1.5 LoRA 有效）' },
          aliases: { type: 'string', description: '可选：道具的其他说法，逗号分隔' },
          strength: { type: 'number', description: '可选：道具默认强度' }
        },
        required: ['source']
      }
    }
  },
  lora_list: {
    type: 'function',
    function: {
      name: 'lora_list',
      description: '列出 Spark B、Spark A 视频 ComfyUI 和这台电脑的 ComfyUI 里已有的 LoRA 文件。',
      parameters: { type: 'object', properties: {} }
    }
  },
  knowledge_search: {
    type: 'function',
    function: {
      name: 'knowledge_search',
      description: '在用户的知识库文件里按关键词检索，返回命中的段落。用户问到他自己的资料、文档、项目说明时先用它查。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '关键词，多个用空格分开（任一命中即可）' }, max_results: { type: 'integer', description: '最多返回几段，默认 8' } },
        required: ['query']
      }
    }
  },
  list_local_dir: {
    type: 'function',
    function: {
      name: 'list_local_dir',
      description: '列出用户这台电脑上某个目录的文件和子目录（名称、大小、修改时间）。用户问"我的 D 盘 / 某个文件夹里有什么"时调用。',
      parameters: { type: 'object', properties: { path: { type: 'string', description: '目录路径，例如 D:\\\\ 或 D:\\\\项目；留空列出允许访问的根目录' } } }
    }
  },
  read_local_file: {
    type: 'function',
    function: {
      name: 'read_local_file',
      description: '读取用户这台电脑上一个文本文件的内容（txt / md / 代码 / csv / json 等）。文件长时可用 offset 接着读。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '文件完整路径' }, offset: { type: 'integer', description: '从第几个字符开始读，默认 0' }, max_chars: { type: 'integer', description: '最多读多少字，默认 12000' } },
        required: ['path']
      }
    }
  },
  write_local_file: {
    type: 'function',
    function: {
      name: 'write_local_file',
      description: '把内容写到用户电脑上的一个文件（只限设置里允许访问的目录里；父目录不存在会自动创建）。用户让你"存到 / 写到 某个路径 / 某个 .md 文件"时用。默认覆盖整个文件，append=true 则追加到末尾。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '完整文件路径，例如 D:\\\\claude\\\\erp-demo-ad-board\\\\ads_requests.md' },
          content: { type: 'string', description: '要写入的文本内容' },
          append: { type: 'boolean', description: '追加到文件末尾（默认 false = 覆盖）' }
        },
        required: ['path', 'content']
      }
    }
  },
  search_local_files: {
    type: 'function',
    function: {
      name: 'search_local_files',
      description: '在用户电脑的某个目录下按文件名关键字递归查找文件。用户说"帮我找一下 xx 文件"时调用。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '文件名里包含的关键字（不区分大小写）' }, path: { type: 'string', description: '从哪个目录开始找，默认第一个允许的根目录' }, max_results: { type: 'integer', description: '最多返回几条，默认 50' } },
        required: ['query']
      }
    }
  },
  browser_open: {
    type: 'function',
    function: {
      name: 'browser_open',
      description: '在用户电脑右侧的内嵌浏览器里打开网址并读取页面（标题、正文文字；screenshot=true 才附截图）。网址在本会话里已经开着时直接切到那个标签、不重新加载（抓到的请求记录保留）。用的是用户自己的浏览器环境和代理，能看到用户已登录的站点。用户说"在我的浏览器里打开 / 用本机浏览器看"时用它；一般网页浏览用 browse。',
      parameters: { type: 'object', properties: { url: { type: 'string', description: '要打开的网址' }, wait_ms: { type: 'integer', description: '打开后等待多少毫秒再读取（默认 2500）' }, screenshot: { type: 'boolean', description: '是否附页面截图（默认 false）。要看页面布局或图片时才传 true，文字内容用返回的正文就够' } }, required: ['url'] }
    }
  },
  browser_eval: {
    type: 'function',
    function: {
      name: 'browser_eval',
      description: '在用户右侧内嵌浏览器当前页面里执行一段 JavaScript 并返回结果（可以查 DOM 元素、取属性、点击、滚动）。要分析用户正在看的页面上某个按钮 / 元素时用它，不要用 Playwright 另开页面。代码里有 .click() / dispatchEvent 时，结果末尾会带「变化：…」说明点了之后页面有没有变；写「页面没有可见变化」就不要再点同一个元素。',
      parameters: { type: 'object', properties: { code: { type: 'string', description: 'JS 表达式或函数体，返回值会序列化成 JSON；例如 document.title 或 (() => {...})()' } }, required: ['code'] }
    }
  },
  browser_requests: {
    type: 'function',
    function: {
      name: 'browser_requests',
      description: '列出用户右侧内嵌浏览器最近发出的网络请求（方法、URL、状态码、类型、POST 数据，种了 cookie 的会标出 cookie 名），用来回答"这个页面 / 按钮请求了哪个接口"。window.open 弹出的页面直接就是本会话的标签页，从它第一次跳转（如登录换 cookie 的 302）起的请求都在记录里。默认汇总本会话所有标签页（含点开的弹窗转成的标签）的记录，每条前面方括号标明来自哪个标签，所以点「广告」弹出新标签后，ERP 首页那条请求照样查得到，不要为了找请求重新 browser_open 页面（重开会清掉记录）。可按关键字过滤；tab 填 URL / 标题关键字只查某个标签。当前会话没有标签页时会自动接管用户最近看的页面（结果里会说明）。',
      parameters: { type: 'object', properties: { filter: { type: 'string', description: 'URL 关键字，或类型（xhr / fetch / document / script）、方法（post）' }, tab: { type: 'string', description: '可选：只查 URL 或标题含这个关键字的标签（如 erp.erp-demo / 广告）；不填 = 本会话所有标签' }, limit: { type: 'integer', description: '最多返回几条，默认 60' } } }
    }
  },
  browser_snapshot: {
    type: 'function',
    function: {
      name: 'browser_snapshot',
      description: '列出用户本机浏览器当前页面上所有可交互元素（链接、按钮、输入框等），每个带编号 ref。要点击 / 输入之前先用它拿到 ref。多步网页操作（搜索、翻页、填表、登录后操作）全部在用户本机浏览器里做：browser_snapshot → browser_click / browser_type → 再 browser_snapshot 或 browser_read。作用于当前操作的页面，包括点开的弹窗。当前会话没有标签页时会自动接管用户最近看的页面（结果里会说明接管了哪个）。',
      parameters: { type: 'object', properties: {} }
    }
  },
  browser_click: {
    type: 'function',
    function: {
      name: 'browser_click',
      description: '点击用户本机浏览器当前页面上的元素。优先用 browser_snapshot 给的 ref；也可以用 CSS 选择器或按钮 / 链接文字。结果末尾的「变化：…」说明点了之后页面有没有变（URL、标题、新开的标签页、新出现的文字）；写「页面没有可见变化」就说明这一下没用，不要再点同一个元素（同一元素点 3 次没变化后会被直接拒绝），换 browser_hover 父菜单、换别的元素或如实告诉用户。',
      parameters: { type: 'object', properties: { ref: { type: 'integer', description: 'browser_snapshot 里的元素编号' }, selector: { type: 'string', description: 'CSS 选择器' }, text: { type: 'string', description: '按钮 / 链接上的文字（包含匹配）' } } }
    }
  },
  browser_type: {
    type: 'function',
    function: {
      name: 'browser_type',
      description: '在用户本机浏览器当前页面的输入框里输入文字（会替换原内容），可选回车提交。',
      parameters: { type: 'object', properties: { text: { type: 'string', description: '要输入的文字' }, ref: { type: 'integer', description: 'browser_snapshot 里的输入框编号' }, selector: { type: 'string', description: 'CSS 选择器；不给 ref 和 selector 时用当前焦点元素' }, submit: { type: 'boolean', description: '输入后按回车' } }, required: ['text'] }
    }
  },
  browser_press_key: {
    type: 'function',
    function: {
      name: 'browser_press_key',
      description: '给当前页面发一个键盘按键：Enter（提交 / 确认）、Escape（关弹层）、Tab（切下一个输入）、ArrowDown/ArrowUp（在下拉选项里移动）、Backspace 等。下拉选项、日期选择器这类用鼠标不好点的，常可以 browser_click 展开后用方向键 + Enter 选。',
      parameters: { type: 'object', properties: { key: { type: 'string', description: 'Enter / Escape / Tab / ArrowDown / ArrowUp / ArrowLeft / ArrowRight / Backspace / Delete / Space / PageDown / PageUp 等' } }, required: ['key'] }
    }
  },
  browser_scroll: {
    type: 'function',
    function: {
      name: 'browser_scroll',
      description: '滚动用户本机浏览器当前页面（加载更多内容、看到视口外的元素）。',
      parameters: { type: 'object', properties: { direction: { type: 'string', description: 'down / up / top / bottom' }, amount: { type: 'integer', description: '像素，默认 600' } }, required: ['direction'] }
    }
  },
  browser_nav: {
    type: 'function',
    function: {
      name: 'browser_nav',
      description: '用户本机浏览器当前标签页 后退 / 前进 / 刷新。',
      parameters: { type: 'object', properties: { action: { type: 'string', description: 'back / forward / reload' } }, required: ['action'] }
    }
  },
  browser_viewport: {
    type: 'function',
    function: {
      name: 'browser_viewport',
      description: '设置页面的渲染视口大小。页面因为窗口太窄把侧边栏 / 按钮折叠藏起来了(如某 ERP"下载中心"找不到)时,用 wide 让它按宽屏(1600)渲染,折叠的菜单就会展开——这样不用把窗口铺开、甚至隐藏浏览器也能正常操作。做完可以 desktop 还原。',
      parameters: { type: 'object', properties: { preset: { type: 'string', enum: ['wide', 'desktop', 'tablet', 'mobile'], description: 'wide=1600 宽屏(找不到折叠菜单时用);desktop=还原;tablet/mobile=移动端调试' } }, required: ['preset'] }
    }
  },
  browser_downloads: {
    type: 'function',
    function: {
      name: 'browser_downloads',
      description: '列出右侧内嵌浏览器里本会话最近的下载（网页上点"导出 / 下载"触发的文件）。下载不会弹"另存为"，自动存到设置里的下载目录，这里能看到每个文件的完整路径、大小、状态；下载完成后也会在下一次浏览器工具的结果里附上「已下载：<路径>」。拿到路径后可用 read_local_file 读（csv / txt / json 等文本）。',
      parameters: { type: 'object', properties: { limit: { type: 'integer', description: '最多列几条，默认 20' } } }
    }
  },
  browser_hover: {
    type: 'function',
    function: {
      name: 'browser_hover',
      description: '把鼠标悬停到某个元素上。很多后台（某 ERP等 Element-UI）的侧边栏 / 下拉的子菜单是鼠标悬停才展开的，click 点不出来——想进"工具→下载中心"这类二级菜单，先用它 hover 父级（如"工具"），再 browser_snapshot 看展开的项、browser_click 点目标。',
      parameters: { type: 'object', properties: { ref: { type: 'integer', description: 'browser_snapshot 里的元素编号' }, selector: { type: 'string', description: 'CSS 选择器' }, text: { type: 'string', description: '按文字找元素（如"工具"）' } } }
    }
  },
  browser_wait_for: {
    type: 'function',
    function: {
      name: 'browser_wait_for',
      description: '等某个文字或元素在当前页面出现（轮询，最多 30 秒）。点完按钮、切换页面后，内容是异步加载的，先用它等目标出现再 browser_snapshot / 操作，别盲冲导致找不到元素。',
      parameters: { type: 'object', properties: { text: { type: 'string', description: '要等待出现的文字（如"下载中心""创建报告"）' }, selector: { type: 'string', description: '或等某个 CSS 选择器出现' }, timeout_ms: { type: 'integer', description: '最多等多久，默认 8000，上限 30000' } } }
    }
  },
  doc_write: {
    type: 'function',
    function: {
      name: 'doc_write',
      description: '把一篇完整的文稿（文章、章节、方案、长文）写进右侧的"文稿"面板，整篇替换。写长文一律用它，不要把全文贴在对话里；写完只需在对话里简短说明。后续修改用 doc_replace 改局部，不要重写整篇。',
      parameters: { type: 'object', properties: { title: { type: 'string', description: '标题' }, content: { type: 'string', description: '正文（Markdown），完整内容' } }, required: ['content'] }
    }
  },
  doc_read: {
    type: 'function',
    function: {
      name: 'doc_read',
      description: '读取右侧文稿面板当前的内容（用户可能已经手动改过）。需要了解现状再修改时调用；可以只读一段。',
      parameters: { type: 'object', properties: { offset: { type: 'integer', description: '从第几个字开始，默认 0' }, max_chars: { type: 'integer', description: '最多读多少字，默认 20000' } } }
    }
  },
  doc_replace: {
    type: 'function',
    function: {
      name: 'doc_replace',
      description: '局部修改文稿：把文稿里的一段原文替换成新文字（精确匹配，原文要从 doc_read 或上下文里原样复制，至少包含一整句以避免歧义）。改一处调一次；要插入内容就用包含锚点句的原文替换成"锚点句 + 新内容"。',
      parameters: { type: 'object', properties: { find: { type: 'string', description: '要替换的原文（精确匹配）' }, replace: { type: 'string', description: '替换成的新文字' }, all: { type: 'boolean', description: '匹配多处时是否全部替换，默认 false（多处匹配会报错让你给更长的原文）' } }, required: ['find', 'replace'] }
    }
  },
  doc_list: {
    type: 'function',
    function: {
      name: 'doc_list',
      description: '列出文稿库里所有文稿（以前各个会话写过的文章，都存成了 md 文件）。用户提到"之前那篇 / 上次写的《xx》/ 接着写"时先用它找。',
      parameters: { type: 'object', properties: {} }
    }
  },
  doc_open: {
    type: 'function',
    function: {
      name: 'doc_open',
      description: '把文稿库里的一篇打开到当前会话的文稿面板，之后 doc_read / doc_replace / doc_append 就作用在这篇上（当前会话原来那篇仍保存在文稿库里）。',
      parameters: { type: 'object', properties: { title: { type: 'string', description: '文稿标题（可以只写一部分）或 doc_list 返回的 id' } }, required: ['title'] }
    }
  },
  doc_append: {
    type: 'function',
    function: {
      name: 'doc_append',
      description: '在文稿末尾追加内容（续写下一段 / 下一节）。',
      parameters: { type: 'object', properties: { content: { type: 'string', description: '要追加的文字（Markdown）' } }, required: ['content'] }
    }
  },
  local_image_generate: {
    type: 'function',
    function: {
      name: 'local_image_generate',
      description: '用这台电脑上的 ComfyUI 生成图片（RTX 5060 Ti 16G，约 20~60 秒一张）。Spark 处于 GLM 模式、generate_image 不可用时用它。engine=flux：FLUX 文生图（写实 / 插画 / 海报，英文提示词）；engine=sdxl：动漫底模 + 道具 LoRA（loras 填 LoRA 文件名关键字，逗号分隔，可加 :强度）；engine=kontext：按用户最近附的图改图（英文描述改完后的样子）。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '英文提示词，详细描述画面' },
          engine: { type: 'string', description: 'flux / sdxl / kontext，默认 flux' },
          size: { type: 'string', description: '方图（1024×1024，默认）、横图（1344×768）、竖图（768×1344）；kontext 跟随参考图' },
          loras: { type: 'string', description: 'sdxl 用：LoRA 文件名关键字，逗号分隔，如 "nosehook_illustrious:0.9, blindfold_bdsm_il"' },
          checkpoint: { type: 'string', description: 'sdxl 用：底模文件名关键字（illustrious / pony / meina），默认 illustrious' },
          negative: { type: 'string', description: 'sdxl 用：负面提示词，可不填' },
          steps: { type: 'integer', description: '步数：flux 默认 20，sdxl 28，kontext 20' },
          seed: { type: 'integer', description: '随机种子，-1 随机' }
        },
        required: ['prompt']
      }
    }
  },
  local_image_models: {
    type: 'function',
    function: {
      name: 'local_image_models',
      description: '列出本机 ComfyUI 里可用的底模、LoRA 和 FLUX 文件名，以及服务状态。',
      parameters: { type: 'object', properties: {} }
    }
  },
  browser_read: {
    type: 'function',
    function: {
      name: 'browser_read',
      description: '读取用户此刻在右侧内嵌浏览器里正在看的页面：网址、标题、正文文字（screenshot=true 才附截图）。用户说"看看我打开的这个页面 / 我浏览器里这个 / 当前页面"时调用，不需要网址。当前会话没有标签页时会自动接管用户最近看的页面（任何会话的，结果里会说明）。',
      parameters: { type: 'object', properties: { include_html: { type: 'boolean', description: '是否附上页面 HTML（默认 false）' }, screenshot: { type: 'boolean', description: '是否附页面截图（默认 false）。要看页面布局或图片时才传 true，文字内容用返回的正文就够' } } }
    }
  },
  browser_request_detail: {
    type: 'function',
    function: {
      name: 'browser_request_detail',
      description: '看右侧浏览器里抓到的某条请求的全部细节：请求头（逆向签名 / token 用）、完整请求体、响应头、响应体。逆向接口的关键一步——先 browser_requests 看页面调了哪些接口，再用它看清某个接口怎么传、返回什么，然后照着写 http_request 复现。要看接口背后的 JS 逻辑就用 http_request GET 那个 .js，或 browser_eval 在页面里读。',
      parameters: { type: 'object', properties: { match: { type: 'string', description: 'URL 关键字（在本会话所有标签里匹配），或 browser_requests 里的某条请求 URL。同一 URL 的 OPTIONS 预检默认跳过，多条命中时优先取非 OPTIONS、2xx、收到了响应的最近一条' }, method: { type: 'string', description: '可选：只要这个方法的（GET / POST / OPTIONS …）' }, status: { type: 'integer', description: '可选：只要这个状态码的（如 200）' }, tab: { type: 'string', description: '可选：只在 URL 或标题含这个关键字的标签里找' } }, required: ['match'] }
    }
  },
  vault_export_file: {
    type: 'function',
    function: {
      name: 'vault_export_file',
      description: '把一个本机文本文件里的凭据占位符（{{cookie:域:名}} / {{header:请求id:名}}）解析成真值写出去。只在用户明确要把凭据导出到文件给自己用（如粘进 Nacos / 配置中心、给别的程序用）时用：先按占位符用 write_local_file 把文件写好，再调它。执行前会弹"需要确认"框给用户看文件路径和占位符名字（不显示值），用户点允许才写。默认写到同名 .resolved 文件（a.yml → a.resolved.yml，原文件仍是占位符模板），in_place=true 原地写回。结果只告诉你替换了多少个、哪些解析不出来，不会给你任何真值。导出后提醒用户：文件里是真实 cookie / token，用完删除。',
      parameters: { type: 'object', properties: { path: { type: 'string', description: '文件完整路径（要在允许访问的目录里）' }, confirm_note: { type: 'string', description: '给用户看的一句说明：这些凭据要用在哪（如"粘进 Nacos 的 erp-demo-web 配置"）' }, in_place: { type: 'boolean', description: 'true = 原地写回原文件；默认 false = 写到同名 .resolved 文件' } }, required: ['path', 'confirm_note'] }
    }
  },
  mitm_import: {
    type: 'function',
    function: {
      name: 'mitm_import',
      description: '导入 mitmproxy 抓到的流量（用户自己手机 / 其它设备上的 App 请求）：path_or_url 填 mitmdump -w 保存的流文件或 HAR 的本机路径（要在允许访问的目录里），或 mitmweb 的地址 http://<主机>:8081；不填用设置「mitmproxy 流文件 / 事件地址」。导入后这些记录并入 browser_requests（来源标 mitm），browser_request_detail / request_diff / api_doc / browser_ws_frames 都能用。只用于用户自己设备和账号的流量。clear=true 清空已导入的。',
      parameters: { type: 'object', properties: { path_or_url: { type: 'string', description: '流文件 / HAR 路径，或 mitmweb 地址；不填读设置' }, clear: { type: 'boolean', description: 'true = 清空已导入的 mitm 记录' } } }
    }
  },
  browser_ws_frames: {
    type: 'function',
    function: {
      name: 'browser_ws_frames',
      description: '看右侧浏览器里某个 WebSocket 连接的帧内容（browser_requests 列表里标 WS 的那些）：文本帧直接显示（截 500 字），二进制帧给长度 + 前 64 字节 hex；可按方向筛（in = 服务端发来，out = 页面发出）。连接的握手头用 browser_request_detail 看。',
      parameters: { type: 'object', properties: { url_keyword: { type: 'string', description: 'WebSocket 地址关键字；不填 = 最新的一个连接' }, limit: { type: 'integer', description: '最多显示几帧（最近的，默认 50）' }, direction: { type: 'string', enum: ['both', 'in', 'out'], description: '方向，默认 both' }, tab: { type: 'string', description: '可选：只看 URL / 标题含这个关键字的标签' } } }
    }
  },
  api_check: {
    type: 'function',
    function: {
      name: 'api_check',
      description: '接口回归：把 api_save 保存的请求重放一遍（凭据占位符自动注入），比较响应的 JSON 结构（字段集合、类型）和上次保存的快照，报告新增 / 消失 / 类型变化的字段和状态码变化；第一次运行保存基线。结果存历史（userData/luna/apichecks/<name>.json）。name 填接口名或 all；history=true 只看某个接口的历史不重放。设置 → 自动化 可定每天几点自动跑并在变化时推通知。',
      parameters: { type: 'object', properties: { name: { type: 'string', description: '接口名（不带 api_）或 all（默认）' }, history: { type: 'boolean', description: 'true = 只看这个接口最近的检查历史，不重放' } } }
    }
  },
  api_doc: {
    type: 'function',
    function: {
      name: 'api_doc',
      description: '把接口整理成文档：api_save 保存的接口和 / 或本会话 browser_requests 抓到的接口（按 URL / 名字关键字筛），归并成一份 Markdown（总览 + 每个接口一节：地址、方法、请求头名字、参数表含位置 / 类型 / 必填 / 示例、请求体示例、响应结构、鉴权方式、抓到的时间和页面）和一份 OpenAPI 3.0 YAML，存到 userData/luna/apidocs/，返回路径。add_to_knowledge=true 顺便加入知识库。文档里凭据是占位符、签名 / token 类参数值写成「略」。用户说"把这些接口整理成文档 / 写个接口说明"时用。',
      parameters: { type: 'object', properties: { name_or_filter: { type: 'string', description: 'api_save 的名字或 URL 关键字（如 ads.erp-demo / download_center）；不填 = 全部' }, title: { type: 'string', description: '文档标题，不填自动' }, source: { type: 'string', enum: ['all', 'saved', 'captured'], description: '来源：all（默认）= api_save + 抓包；saved = 只要 api_save；captured = 只要抓包' }, add_to_knowledge: { type: 'boolean', description: '生成后加入知识库（默认 false）' }, tab: { type: 'string', description: '可选：只用 URL / 标题含这个关键字的标签里抓到的请求' } } }
    }
  },
  browser_record_start: {
    type: 'function',
    function: {
      name: 'browser_record_start',
      description: '开始录制用户在右侧浏览器里的操作：点击、输入、回车、页面跳转（带稳定的元素选择器）和期间本会话的接口请求。用户说"我操作一遍你记下来 / 录一下"时用。录完调用 browser_record_stop。密码框的值不记录；请求头里的 Cookie / token 存成占位符，文件里没有真值。',
      parameters: { type: 'object', properties: {} }
    }
  },
  browser_record_stop: {
    type: 'function',
    function: {
      name: 'browser_record_stop',
      description: '停止录制，把结果存到 userData/luna/recordings/<时间>/：recording.json（步骤 + 请求）、replay.playwright.js（Playwright 脚本）、replay.http.json（http_request 调用序列，凭据是占位符）、README.md（步骤与接口清单）。返回目录和清单，之后可用 browser_replay 回放。',
      parameters: { type: 'object', properties: {} }
    }
  },
  browser_replay: {
    type: 'function',
    function: {
      name: 'browser_replay',
      description: '回放一次录制。mode=local（默认）：在右侧浏览器按录下的选择器逐步重做（打开页面、点击、输入、回车），每步给结果；mode=http：按 replay.http.json 的 http_request 序列重放接口（占位符自动换成当前凭据），报每条状态码；mode=playwright：经 Spark 上的 Playwright MCP（browser_navigate / browser_evaluate）重放。name 不填或不存在时列出已有录制。',
      parameters: { type: 'object', properties: { name: { type: 'string', description: '录制名（目录名，如 20261026-120000）' }, mode: { type: 'string', enum: ['local', 'http', 'playwright'], description: '回放方式，默认 local' } } }
    }
  },
  browser_trace_request: {
    type: 'function',
    function: {
      name: 'browser_trace_request',
      description: '在右侧浏览器当前页面布一个"请求断点"（CDP，XHR 和 fetch 都覆盖）：下一次 URL 含关键字的请求发出时捕获调用栈并立刻恢复执行、不卡页面，返回栈帧列表（函数名、文件、行列、有无 source map）和前 6 帧每帧前后 20 行美化过的源码片段。逆向签名 / 加密参数的关键一步：从 #0 往上找拼参数、算 sign 的那一帧，再用 js_beautify 看整个文件或 browser_eval 挂钩拿输入输出。会先等 timeout_ms（默认 15 秒）；请求没在等待期内发出时断点保留，用 browser_click / browser_eval 触发请求后再调一次（同一关键字）直接取结果。不需要了传 stop=true 撤掉。',
      parameters: { type: 'object', properties: { url_keyword: { type: 'string', description: '请求 URL 里的关键字，如 oauth/adver、/api/sign' }, timeout_ms: { type: 'integer', description: '最多等多久（默认 15000，上限 60000）' }, stop: { type: 'boolean', description: 'true = 撤掉这个页面上的断点' }, inject_wrapper: { type: 'boolean', description: '兜底：站点把 fetch 存成局部变量导致断点抓不到时，注入 fetch / XMLHttpRequest.open 包装再试（默认 false）' } }, required: ['url_keyword'] }
    }
  },
  request_diff: {
    type: 'function',
    function: {
      name: 'request_diff',
      description: '对比两条请求哪里不一样：请求头、query、请求体（JSON 按键逐项、表单按字段）、响应头、响应体结构（字段集合与类型）和取值，只列出只在一边有或值不同的字段，值带类型标注（13 位数字 = 毫秒时间戳、32 / 40 / 64 位 hex = 可能是 md5 / sha1 / sha256、base64 样式、JWT、uuid…）。用来回答"为什么这条成功那条失败""签名 / 时间戳 / nonce 参数怎么变""两次翻页差在哪"。a、b 各是一条请求的定位写法：browser_requests 里的 URL 关键字，可加 method=GET、status=200、#2（按时间新→旧第几条，默认最新一条，默认跳过 OPTIONS 预检）；或 api:<名> 用 api_save 存过的接口定义（模板参数不填）。敏感请求头的值显示为占位符。',
      parameters: { type: 'object', properties: { a: { type: 'string', description: '第一条，例如 "oauth/adver method=GET status=200" 或 "api:get_order"' }, b: { type: 'string', description: '第二条，例如 "oauth/adver status=403" 或 "oauth/adver #2"' }, tab: { type: 'string', description: '可选：只在 URL / 标题含这个关键字的标签里找' } }, required: ['a', 'b'] }
    }
  },
  http_request: {
    type: 'function',
    function: {
      name: 'http_request',
      description: '发一个 HTTP 请求。默认带上右侧内嵌浏览器里已登录的 cookie（不用自己填 Cookie），也带浏览器的代理设置。用途：调用网站接口读写数据、复现 browser_requests / browser_request_detail 看到的接口、GET 一个 .js 文件看它的源码、把网上的文件存到本机（填 save_to）。响应体按文本返回（JSON / HTML / JS 都行）；二进制响应或填了 save_to 时直接存到下载目录并返回路径。沙箱 /work 里的文件 read_local_file 读不到，随工具结果带回的文件会自动取回到下载目录。访问哪些站点、要不要确认，由 Skill「网页接口」和输入框下方的权限模式决定，不在工具里写死。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '完整网址' },
          method: { type: 'string', description: 'GET（默认）/ POST / PUT / PATCH / DELETE / HEAD' },
          headers: { type: 'string', description: '可选：请求头，JSON 对象字符串，例如 {"X-Token":"{{header:26416.12:X-Token}}"}；值用 browser_request_detail / browser_cookies 给的占位符，发送前自动换成真值。登录 cookie 默认自动带上，不用写 Cookie' },
          query: { type: 'string', description: '可选：查询参数，JSON 对象字符串' },
          body: { type: 'string', description: '可选：请求体文本（json 时是 JSON 文本，form 时是 a=1&b=2）' },
          body_type: { type: 'string', enum: ['json', 'form', 'text', 'none'], description: '请求体类型，默认 none；给了 body 一般用 json' },
          with_cookies: { type: 'boolean', description: '是否带浏览器登录 cookie，默认 true；打公开接口不想带登录态时填 false' },
          max_bytes: { type: 'integer', description: '可选：响应体最多读多少字节，默认 20 万，上限 200 万' },
          extract: { type: 'string', description: '可选：只取响应里的这部分。JSON 路径（如 data.items[].name）或正则 /pattern/flags' },
          save_to: { type: 'string', description: '可选：把响应体直接存成本机文件的文件名（存到设置里的浏览器下载目录），不走文本返回。要把网上的文件（报表、导出、图片、压缩包）保存到本机优先用它；响应是二进制时即使不填也会自动落盘并返回路径' }
        },
        required: ['url']
      }
    }
  },
  api_save: {
    type: 'function',
    function: {
      name: 'api_save',
      description: '把摸清、验证过的一个接口存成工具 api_<name>，URL / query / headers / body 里可变的部分写成 {参数名} 占位符，下一轮起一句话就能调。同名旧版自动备份。存好的定义是 userData/luna/webapi/<name>.json，用户可以直接改。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '英文小写、数字、下划线，例如 get_order（工具名就是 api_get_order）' },
          title: { type: 'string', description: '中文名，例如"查订单"' },
          description: { type: 'string', description: '一句话说明这个接口做什么、什么时候用' },
          method: { type: 'string', description: 'GET / POST / PUT / PATCH / DELETE' },
          url: { type: 'string', description: 'URL 模板，可含 {参数名}，例如 https://shop.example.com/api/order/{id}' },
          query: { type: 'string', description: '可选：查询参数模板，JSON 对象字符串，值里可用 {参数名}' },
          headers: { type: 'string', description: '可选：请求头模板，JSON 对象字符串' },
          body: { type: 'string', description: '可选：请求体模板（配 body_type）' },
          body_type: { type: 'string', enum: ['json', 'form', 'text', 'none'], description: '请求体类型，默认 none' },
          params: { type: 'string', description: '参数说明，JSON 对象字符串：{"参数名":"说明"}' },
          defaults: { type: 'string', description: '参数默认值，JSON 对象字符串：不带参数调用时用它' },
          with_cookies: { type: 'boolean', description: '是否带浏览器登录 cookie，默认 true' },
          extract: { type: 'string', description: '可选：调用时只取响应里的这部分。JSON 路径（如 data.items[].name）或正则 /pattern/flags' }
        },
        required: ['name', 'title', 'description', 'method', 'url']
      }
    }
  },
  api_list: {
    type: 'function',
    function: {
      name: 'api_list',
      description: '列出已经存好的网页接口工具（名字、说明、方法、URL 模板、参数）。',
      parameters: { type: 'object', properties: {} }
    }
  },
  api_read: {
    type: 'function',
    function: {
      name: 'api_read',
      description: '读一个已存接口的完整定义（改它之前先读）。',
      parameters: { type: 'object', properties: { name: { type: 'string', description: '接口名（不带 api_）' } }, required: ['name'] }
    }
  },
  api_delete: {
    type: 'function',
    function: {
      name: 'api_delete',
      description: '删掉一个已存的接口工具（会先备份成 .bak.json）。',
      parameters: { type: 'object', properties: { name: { type: 'string', description: '接口名（不带 api_）' } }, required: ['name'] }
    }
  },
  curl_import: {
    type: 'function',
    function: {
      name: 'curl_import',
      description: '把一条 curl 命令解析成请求（浏览器 DevTools 里右键某个请求 → Copy → Copy as cURL，粘进来）。逆向最快的入口：解析出方法、URL、请求头、请求体后，直接用 http_request 发出来复现，或用 api_save 存成工具。只解析不发送。',
      parameters: { type: 'object', properties: { curl: { type: 'string', description: '完整的 curl 命令' } }, required: ['curl'] }
    }
  },
  decode: {
    type: 'function',
    function: {
      name: 'decode',
      description: '解码一段字符串，看懂 token / 签名 / 参数怎么构成：JWT（拆三段、解出 header 和 payload、换算 exp 过期时间）、base64 / base64url、URL 编码、hex。本地纯计算，不联网。',
      parameters: { type: 'object', properties: { text: { type: 'string', description: '要解码的字符串' }, type: { type: 'string', enum: ['auto', 'jwt', 'base64', 'url', 'hex'], description: '默认 auto 自动识别' } }, required: ['text'] }
    }
  },
  web_security_check: {
    type: 'function',
    function: {
      name: 'web_security_check',
      description: '体检一个网址的 HTTP 安全配置（防御视角，查自己站点的安全头对不对）：GET 这个地址，报告 CSP、HSTS、X-Content-Type-Options、X-Frame-Options、Referrer-Policy、Permissions-Policy 这些安全响应头有没有、Set-Cookie 的 HttpOnly/Secure/SameSite 标志、CORS 是否放开成 *、以及有没有泄露 Server / X-Powered-By 版本。每条附一句为什么重要。',
      parameters: { type: 'object', properties: { url: { type: 'string', description: '要检查的网址' } }, required: ['url'] }
    }
  },
  video_watch: {
    type: 'function',
    function: {
      name: 'video_watch',
      description: '真正"看"一段视频（连续画面，不是截图）：把本机视频文件、视频网址、或右侧浏览器里正在放的视频剪成 20 秒以内的小视频发给你，下一步你就能看到。用户让你看视频、问视频里发生了什么、某个动作 / 镜头怎么样时用它，不要用截图去猜。长视频分段看：每次最多 20 秒，用 start 往后挪。只有画面没有声音。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '本机视频文件完整路径（mp4 / mov / webm / mkv 等）' },
          url: { type: 'string', description: '视频文件的 http(s) 网址（用右侧浏览器的登录状态下载）' },
          from_page: { type: 'boolean', description: 'true = 看右侧浏览器当前页面里最大的那个视频（会自动下载；流媒体就边放边录）' },
          start: { type: 'number', description: '从第几秒开始，默认 0（from_page 不填则从当前播放位置）' },
          seconds: { type: 'number', description: '看多长，默认也是最多 20 秒' }
        }
      }
    }
  },
  har_read: {
    type: 'function',
    function: {
      name: 'har_read',
      description: '读取一个 .har 文件（浏览器 DevTools → Network → 右键 → Save all as HAR，存到本机允许访问的目录）离线分析一次会话抓到的所有请求。不给 match 时按条件列出请求；给 match 时返回某条的完整细节（请求头、请求体、响应头、响应体）。适合整段会话的接口梳理。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '.har 文件路径（要在设置里允许访问的本机目录下）' },
          filter: { type: 'string', description: '可选：URL 关键字，或方法（post）、类型（xhr/fetch）过滤' },
          match: { type: 'string', description: '可选：给了就返回第一条匹配请求的完整细节（URL 关键字）' }
        },
        required: ['path']
      }
    }
  },
  js_endpoints: {
    type: 'function',
    function: {
      name: 'js_endpoints',
      description: '从一段 JS / HTML 里扒出所有接口地址（fetch / axios / XHR 的 URL、以及像路径的字符串字面量），快速摸清一个站点的接口地图。给 url 就先 GET 回来再扒（压缩过的 .js 也行），或直接给 text。会滤掉图片 / 字体 / 样式这类静态资源。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要分析的 JS / 页面地址（GET 回来再扒）' },
          text: { type: 'string', description: '或直接给 JS / HTML 文本（给了 text 就不请求 url）' }
        }
      }
    }
  },
  browser_cookies: {
    type: 'function',
    function: {
      name: 'browser_cookies',
      description: '列出右侧内嵌浏览器会话里某个网址 / 域名的 cookie，带 HttpOnly / Secure / SameSite 标志和过期时间，理解这个站的登录态怎么维持。值一律显示为占位符 {{cookie:<域>:<名>}}：把占位符原样写进 http_request 的 headers / body / url 或 run_code 的代码里，发送前会自动换成真值，你不需要也不应该看到真值。reveal=true 只在用户明确说"把值给我看"时用。',
      parameters: { type: 'object', properties: { url: { type: 'string', description: '网址或域名，例如 https://shop.example.com 或 shop.example.com' }, reveal: { type: 'boolean', description: '是否显示 cookie 真值（默认 false，显示占位符）。只在用户明确要求看值时才传 true' } }, required: ['url'] }
    }
  },
  js_beautify: {
    type: 'function',
    function: {
      name: 'js_beautify',
      description: '把压缩 / 混淆的 JS 格式化成可读的缩进代码，便于读懂它的逻辑（逆向签名 / 加密函数常用）。给 code 直接格式化，或给 url 先 GET 回来再格式化。注意：只能还原排版，改不了被加密的变量名；遇到字符串数组加密、控制流平坦化、jsvmp 这类强混淆，静态读不动，要配合 browser_eval 动态调用 / 挂钩（见 Skill「JS 逆向解混淆」）。',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: '要格式化的 JS 源码' },
          url: { type: 'string', description: '或给一个 .js 地址，GET 回来再格式化（给了 code 就不请求）' },
          max_bytes: { type: 'integer', description: '可选：最多格式化多少字节，默认 20 万' }
        }
      }
    }
  }
}

export function hasLocalTool(name: string): boolean {
  return name in DEFS || name.startsWith('api_')
}

/** webapi/ 里存的接口，每个注册成 api_<name> 工具 */
function apiToolDefs(): Record<string, unknown>[] {
  try {
    return webapi.list().map((meta) => ({
      type: 'function',
      function: {
        name: `api_${meta.name}`,
        description: `【自建接口】${meta.title}：${meta.description}（${meta.method} ${meta.url}）`,
        parameters: {
          type: 'object',
          properties: Object.fromEntries(Object.entries(meta.params ?? {}).map(([k, v]) => [k, { type: 'string', description: String(v) }]))
        }
      }
    }))
  } catch {
    return []
  }
}

export function localToolDefs(): Record<string, unknown>[] {
  const s = getSettings()
  const out = [DEFS.memory_search, DEFS.memory_save, DEFS.memory_update, DEFS.memory_delete, DEFS.lora_inspect, DEFS.lora_install, DEFS.lora_list, DEFS.doc_write, DEFS.doc_read, DEFS.doc_replace, DEFS.doc_append, DEFS.doc_list, DEFS.doc_open, DEFS.browser_open, DEFS.browser_read, DEFS.browser_eval, DEFS.browser_requests, DEFS.browser_snapshot, DEFS.browser_click, DEFS.browser_type, DEFS.browser_hover, DEFS.browser_wait_for, DEFS.browser_press_key, DEFS.browser_scroll, DEFS.browser_nav, DEFS.browser_viewport, DEFS.browser_downloads, DEFS.browser_record_start, DEFS.browser_record_stop, DEFS.browser_replay]
  if (s.knowledgeFiles.some((f) => f.enabled)) out.push(DEFS.knowledge_search)
  if (s.localRoots.length) out.push(DEFS.list_local_dir, DEFS.read_local_file, DEFS.write_local_file, DEFS.search_local_files)
  out.push(DEFS.video_watch, DEFS.browser_request_detail, DEFS.browser_ws_frames, DEFS.mitm_import, DEFS.vault_export_file, DEFS.request_diff, DEFS.browser_trace_request, DEFS.api_doc, DEFS.api_check, DEFS.http_request, DEFS.curl_import, DEFS.decode, DEFS.web_security_check, DEFS.js_endpoints, DEFS.js_beautify, DEFS.browser_cookies, DEFS.api_save, DEFS.api_list, DEFS.api_read, DEFS.api_delete)
  if (s.localRoots.length) out.push(DEFS.har_read, DEFS.claude_code)
  out.push(...apiToolDefs())
  if (s.localComfyUrl?.trim()) out.push(DEFS.local_image_generate, DEFS.local_image_models)
  return out
}

/** agent 刹车用：某会话当前页面的指纹（URL + 可见文字摘要）；只读浏览器工具"参数相同且页面没变"才算重复调用 */
export async function pageFingerprintFor(sessionId: string): Promise<string | undefined> {
  browser.setToolSession(sessionId)
  try {
    return await browser.fingerprint()
  } catch {
    return undefined
  } finally {
    browser.setToolSession(null)
  }
}

/** 所有浏览器工具（含只读的抓包 / cookie / 下载列表）结果都附上页面指纹，agent 据此判断连续多步有没有进展 */
const PAGE_TOOLS = /^browser_/

export async function runLocalTool(name: string, args: Record<string, unknown>): Promise<LocalToolResult> {
  // 浏览器工具绑定到 agent 自己的会话（它在哪个会话跑就操作哪个会话的浏览器，和用户正在看的无关）
  const isBrowser = name.startsWith('browser_') || name === 'video_watch'
  if (isBrowser) browser.setToolSession(currentSessionId)
  try {
    const r = await runLocalToolInner(name, args)
    if (!name.startsWith('browser_')) return r
    // 非点击类工具补上页面指纹（点击类的变化对比已经带了）
    if (PAGE_TOOLS.test(name) && !r.meta?.page) {
      const fp = await browser.fingerprint().catch(() => undefined)
      if (fp) r.meta = { ...r.meta, page: fp }
    }
    // 这次调用接管了别的标签 / 子窗口、或一个页面都没找到：原因放结果最前面
    const note = browser.takeNote()
    if (note) r.text = `${note}\n${r.text}`
    // 上一次工具调用之后完成的下载（点击结果里来不及等到的），附在这次结果末尾
    if (name !== 'browser_downloads') {
      const ev = browser.takeEvents()
      if (ev.length) r.text = `${r.text}\n[下载] ${ev.join('；')}`
    }
    return r
  } finally {
    if (isBrowser) browser.setToolSession(null)
  }
}

async function runLocalToolInner(name: string, args: Record<string, unknown>): Promise<LocalToolResult> {
  switch (name) {
    case 'memory_save':
      return { text: memorySave(args) }
    case 'memory_search':
      return { text: memorySearch(String(args.query ?? ''), String(args.type ?? ''), Number(args.limit) || 5) }
    case 'memory_update':
      return { text: memoryUpdate(args) }
    case 'memory_delete': {
      const m = memory.remove(String(args.name ?? ''))
      return { text: m ? `[记忆] 已删除 ${m.name}（移到了回收目录，用户可以找回）。` : `[记忆] 没有叫"${args.name}"的记忆，先用 memory_search 查准确的 name。` }
    }
    case 'lora_inspect':
      try {
        return { text: lora.describe(await lora.inspect(String(args.source ?? ''), Number(args.version_id) || undefined)) }
      } catch (e: any) {
        return { text: `[LoRA] 识别失败：${String(e?.message ?? e).slice(0, 300)}` }
      }
    case 'lora_install':
      try {
        return { text: await lora.install({ source: String(args.source ?? ''), versionId: Number(args.version_id) || undefined, targets: args.targets ? String(args.targets) : undefined, name: args.name ? String(args.name) : undefined, aliases: args.aliases ? String(args.aliases) : undefined, strength: Number(args.strength) || undefined }, (s) => statusSink?.(s)) }
      } catch (e: any) {
        return { text: `[LoRA 没有安装] ${String(e?.message ?? e).slice(0, 300)}` }
      }
    case 'lora_list':
      return { text: await lora.listAll() }
    case 'knowledge_search':
      return { text: searchKnowledge(String(args.query ?? ''), Number(args.max_results) || 8) }
    case 'list_local_dir':
      return { text: listDir(String(args.path ?? '')) }
    case 'read_local_file':
      return { text: readFile(String(args.path ?? ''), Number(args.offset) || 0, Number(args.max_chars) || 12000) }
    case 'write_local_file':
      return { text: writeFile(String(args.path ?? ''), String(args.content ?? ''), !!args.append) }
    case 'search_local_files':
      return { text: searchFiles(String(args.query ?? ''), String(args.path ?? ''), Number(args.max_results) || 50) }
    case 'claude_code':
      return { text: await claudeCodeTask(args) }
    case 'browser_open': {
      const url = String(args.url ?? '').trim()
      if (!url) return { text: '[本机浏览器] 没有给网址。' }
      const r = await browser.openAndRead(url, Number(args.wait_ms) || 2500, !!args.screenshot)
      return pageResult(r, r?.reused ? '这个网址已经开着，已切到已有标签（没有重新加载，请求记录保留）' : '已在本机浏览器里打开')
    }
    case 'browser_read': {
      const r = await browser.readActive(!!args.include_html, !!args.screenshot)
      return pageResult(r, '用户正在看')
    }
    case 'doc_write':
      return { text: docWrite(String(args.title ?? ''), String(args.content ?? '')) }
    case 'doc_read':
      return { text: docRead(Number(args.offset) || 0, Number(args.max_chars) || 20000) }
    case 'doc_replace':
      return { text: docReplace(String(args.find ?? ''), String(args.replace ?? ''), !!args.all) }
    case 'doc_append':
      return { text: docAppend(String(args.content ?? '')) }
    case 'doc_list': {
      const all = docs.list()
      if (!all.length) return { text: '[文稿库] 还没有文稿。' }
      const cur = getSession(currentSessionId)?.docId
      return {
        text: `[文稿库] 共 ${all.length} 篇（保存在 ${docs.docsDir()}）：\n` + all.map((m) => `- 《${m.title}》${m.chars} 字，${new Date(m.updatedAt).toLocaleString('zh-CN', { hour12: false })}，id=${m.id}${m.id === cur ? '（当前会话正在用）' : ''}`).join('\n')
      }
    }
    case 'doc_open': {
      const s = getSession(currentSessionId)
      const meta = docs.find(String(args.title ?? ''))
      if (!s) return { text: '[文稿] 没有当前会话。' }
      if (!meta) return { text: `[文稿库] 没找到"${args.title}"，先用 doc_list 看看有哪些。` }
      docs.open(s, meta.id)
      onDocChanged?.(s.id)
      return { text: `[文稿] 已打开《${meta.title}》，共 ${s.doc?.content.length ?? 0} 字（${meta.path}）。用 doc_read 读内容后再改或续写。` }
    }
    case 'local_image_models': {
      try {
        const st = await comfy.health()
        const m = await comfy.listModels()
        return { text: `[本机 ComfyUI] ${st}\nFLUX / diffusion_models：${m.diffusion.join('、') || '无'}\ncheckpoints：${m.checkpoints.join('、') || '无'}\nloras（${m.loras.length}）：${m.loras.join('、')}` }
      } catch (e: any) {
        return { text: `[本机 ComfyUI] 连不上（${String(e?.message ?? e).slice(0, 120)}）。请确认家里机器上的 ComfyUI 已启动（D:\\VenusAI\\start_comfy.cmd）。` }
      }
    }
    case 'local_image_generate': {
      // 参考图：当前会话里用户最近附的一张图
      let ref: { data: Buffer; mime: string } | undefined
      if (String(args.engine ?? '') === 'kontext' || args.use_reference_image) {
        const s = getSession(currentSessionId)
        for (let i = (s?.messages.length ?? 0) - 1; i >= 0; i--) {
          const m = s!.messages[i]
          const im = m.role === 'user' && !m.hidden ? m.images?.[0] : undefined
          if (im) {
            const b64 = readMediaBase64(im)
            if (b64) ref = { data: Buffer.from(b64, 'base64'), mime: im.mime }
            break
          }
        }
      }
      try {
        const r = await comfy.generate(args, (st) => statusSink?.(st), ref)
        return { text: r.text, images: r.images }
      } catch (e: any) {
        return { text: `[本机生图失败] ${String(e?.message ?? e).slice(0, 300)}` }
      }
    }
    case 'browser_snapshot':
      return { text: await browser.snapshotActive() }
    case 'browser_click': {
      const ref = args.ref ? Number(args.ref) : undefined
      const selector = args.selector ? String(args.selector) : undefined
      const text = args.text ? String(args.text) : undefined
      const argKey = ref ? `ref:${ref}` : selector ? `selector:${selector}` : text ? `text:${text}` : ''
      // 刹车前置检查：先只查目标是哪个元素（不点），本轮已被拦住的目标直接拒绝
      const label = await browser.describeTarget(ref, selector, text)
      const blocked = blockedClickTargets.get(currentSessionId)
      const keys = clickKeys(argKey, label)
      if (blocked && keys.some((k) => blocked.has(k))) {
        return { text: `[本机浏览器] 已拒绝点击：「${label ?? argKey}」在这一轮已经点过 3 次、页面都没有变化，不会再点它。换方法——browser_hover 它的父菜单再 browser_snapshot 看展开的项、点别的元素、用 browser_requests 看页面调了什么接口——或如实告诉用户这个元素点不动。`, error: true, meta: { targets: keys, changed: false } }
      }
      const r = await browser.clickActive(ref, selector, text)
      return { text: r.text, meta: { targets: clickKeys(argKey, r.target ?? label), changed: r.changed, page: r.page } }
    }
    case 'browser_type':
      return { text: await browser.typeActive(String(args.text ?? ''), args.ref ? Number(args.ref) : undefined, args.selector ? String(args.selector) : undefined, !!args.submit) }
    case 'browser_hover':
      return { text: await browser.hoverActive(args.ref ? Number(args.ref) : undefined, args.selector ? String(args.selector) : undefined, args.text ? String(args.text) : undefined) }
    case 'browser_wait_for':
      return { text: await browser.waitFor(args.text ? String(args.text) : undefined, args.selector ? String(args.selector) : undefined, Number(args.timeout_ms) || undefined) }
    case 'browser_press_key': {
      const r = await browser.pressKey(String(args.key ?? 'Enter'))
      return { text: r.text, meta: { targets: r.target ? [`key:${r.target}`] : undefined, changed: r.changed, page: r.page } }
    }
    case 'browser_scroll':
      return { text: await browser.scrollActive(String(args.direction ?? 'down'), Number(args.amount) || undefined) }
    case 'browser_nav': {
      const a = String(args.action ?? 'back')
      return { text: await browser.navActive(a === 'forward' ? 'forward' : a === 'reload' ? 'reload' : 'back') }
    }
    case 'browser_downloads': {
      const list = browser.listDownloads(undefined, Number(args.limit) || 20)
      if (!list.length) return { text: `[本机浏览器] 本会话还没有下载记录。网页触发的下载会自动存到 ${browser.downloadDir()}，不弹对话框。` }
      const lines = list.map((d) => `${new Date(d.time).toLocaleTimeString('zh-CN', { hour12: false })} ${d.state === 'completed' ? '已完成' : d.state === 'failed' ? `失败（${d.error}）` : '进行中'} ${d.file}${d.size ? `（${d.size < 1024 * 1024 ? `${(d.size / 1024).toFixed(1)} KB` : `${(d.size / 1024 / 1024).toFixed(1)} MB`}）` : ''}  来源 ${d.url.slice(0, 160)}`)
      return { text: `[本机浏览器] 本会话最近 ${list.length} 条下载（新→旧），目录 ${browser.downloadDir()}：\n${lines.join('\n')}` }
    }
    case 'browser_viewport': {
      const p = String(args.preset ?? 'wide')
      browser.setViewport(p)
      return { text: `[本机浏览器] 已把视口切到 ${p}${p === 'wide' ? '(1600 宽屏,折叠的侧边栏/菜单应会展开;用 browser_snapshot 重新看)' : ''}。` }
    }
    case 'browser_eval': {
      const code = String(args.code ?? '')
      if (EVAL_CLICK_RE.test(code)) {
        // 带点击 / 跳转的代码按点击类工具处理：结果带前后变化，并记下它点到了哪个元素（刹车按元素计数）
        const r = await browser.evalWithChange(code)
        return { text: r.text, meta: { targets: r.target ? [`el:${r.target}`] : r.changed === undefined ? undefined : ['eval'], changed: r.changed, page: r.page } }
      }
      const r = await browser.evalActive(code)
      return { text: r.ok ? `[本机浏览器 ${r.url}] 执行结果：\n${r.value}` : `[本机浏览器] 执行失败：${r.value}` }
    }
    case 'browser_requests': {
      const tab = args.tab ? String(args.tab) : undefined
      const r = browser.activeRequests(args.filter ? String(args.filter) : undefined, Number(args.limit) || 60, tab)
      if (!r) return { text: '[本机浏览器] 没有打开的页面。' }
      if (!r.requests.length) return { text: `[本机浏览器 ${r.scope}] 没有记录到匹配的请求${args.filter ? `（过滤：${args.filter}）` : ''}。本会话的标签：${r.tabs.join('、') || '无'}。请求记录从标签页打开时开始，重新打开页面会清掉；可以让用户先操作一下页面再查。` }
      const multi = r.tabs.length > 1
      const lines = r.requests.map((q) => `${multi ? `[${q.tab}] ` : ''}${new Date(q.time).toLocaleTimeString('zh-CN', { hour12: false })} ${q.method} ${q.status ?? '-'} ${q.type}${q.mime ? '/' + q.mime.split('/').pop() : ''} ${q.url}${q.ws ? `（${summarizeWs(q.ws)}）` : ''}${q.method.toUpperCase() === 'OPTIONS' ? '（预检，无正文）' : ''}${q.setCookies?.length ? `（种了 ${q.setCookies.length} 个 cookie：${q.setCookies.slice(0, 5).join('、')}${q.setCookies.length > 5 ? '…' : ''}）` : ''}${q.phase ? `（${q.phase}）` : ''}${q.postData ? `\n    POST: ${q.postData.slice(0, 500)}` : ''}`)
      return { text: `[本机浏览器 ${r.scope}${multi ? `：${r.tabs.join('、')}` : ''}] 最近 ${r.requests.length} 条请求（旧→新${multi ? '，方括号里是来自哪个标签' : ''}）：\n` + lines.join('\n') }
    }
    case 'browser_request_detail': {
      const r = await browser.responseBody(String(args.match ?? ''), args.tab ? String(args.tab) : undefined, args.method ? String(args.method) : undefined, Number(args.status) || undefined)
      const q = r.req
      const hdr = (h?: Record<string, string>): string => (h ? Object.entries(h).map(([k, v]) => `  ${k}: ${v}`).join('\n') : '  （没抓到）')
      // 请求头里的 Cookie / Authorization / token 类换成占位符 {{header:<请求id>:<名>}}（真值登记在保险箱，http_request / run_code 发送前替换）
      const reqHdr = (x: typeof q): string => `${hdr(x ? vault.maskRequestHeaders(x.id, x.reqHeaders, isSensitiveHeader) : undefined)}${x?.reqHeaders && Object.keys(x.reqHeaders).some(isSensitiveHeader) ? '\n  （Cookie / Authorization / token 类的值是占位符，直接写进 http_request 的 headers 即可，发送前自动换成真值）' : ''}`
      // 响应头：CDP 的 responseReceived 不带 Set-Cookie，从 responseReceivedExtraInfo 记下的名字补上（值打码）
      const respHdr = (x: typeof q): string => `${hdr(x?.respHeaders)}${x?.setCookies?.length ? `\n  Set-Cookie: ${x.setCookies.map((n) => `${n}=<已打码>`).join('; ')}（${x.setCookies.length} 个，值已打码；要看完整值用 browser_cookies reveal=true）` : ''}`
      const tm = (t: number): string => new Date(t).toLocaleTimeString('zh-CN', { hour12: false })
      const hitList = r.hits.length > 1 ? `匹配到 ${r.hits.length} 条（方法 状态 时间 URL）：\n${r.hits.map((h) => `  - ${h.method} ${h.status ?? '-'} ${tm(h.time)} ${h.url.slice(0, 160)}${h.method.toUpperCase() === 'OPTIONS' ? '（预检，无正文）' : ''}${r.hits.some((x) => x.tab !== h.tab) ? ` [${h.tab}]` : ''}`).join('\n')}\n要看别的那条，用 method / status 参数限定。\n` : ''
      const head = q ? `[逆向${r.tab ? `，来自标签 ${r.tab}` : ''}] 选中：${q.method} ${q.url}（${q.status ?? '-'}${q.mime ? ' ' + q.mime : ''}，${tm(q.time)}）` : '[逆向]'
      if (q?.ws) {
        return { text: [hitList + head, `这是 WebSocket 连接：${summarizeWs(q.ws)}。`, `握手请求头：\n${reqHdr(q)}`, `握手响应头（${q.status ?? '-'}）：\n${respHdr(q)}`, `帧内容用 browser_ws_frames(url_keyword="${q.url.replace(/^wss?:\/\//, '').slice(0, 40)}") 看。`].join('\n') }
      }
      if (!r.ok) {
        const parts = [hitList + head, r.error ?? '']
        if (q) {
          parts.push(`请求头：\n${reqHdr(q)}`)
          if (q.postData) parts.push(`请求体：\n${q.postData}`)
          parts.push(`响应头：\n${respHdr(q)}`)
          if (r.released) parts.push(`响应体拿不到了，但请求头和参数都在：用 http_request 按上面的方法 / URL / 请求头 / 请求体复现一次就能拿到响应（它默认带浏览器 cookie）。不要反复换 match 写法重试。`)
        }
        return { text: parts.filter(Boolean).join('\n') }
      }
      return {
        text: [hitList + head, `请求头：\n${reqHdr(q)}`, q!.postData ? `请求体：\n${q!.postData}` : '', `响应头：\n${respHdr(q)}`, `响应体：\n${r.body}`].filter(Boolean).join('\n')
      }
    }
    case 'vault_export_file': {
      const p = String(args.path ?? '').trim()
      const note = String(args.confirm_note ?? '').trim()
      const inPlace = !!args.in_place
      const abs = allowed(p)
      if (!abs) return { text: `[凭据导出] 不允许访问 ${p}。允许的根目录：${roots().join('；') || '（无）'}。`, error: true }
      if (!existsSync(abs)) return { text: `[凭据导出] 文件不存在：${abs}`, error: true }
      if (statSync(abs).size > 2 * 1024 * 1024) return { text: '[凭据导出] 文件超过 2 MB，不像配置文件，没有处理。', error: true }
      const text = readFileSync(abs, 'utf-8')
      const ps = parsePlaceholders(text)
      if (!ps.length) return { text: `[凭据导出] ${abs} 里没有占位符（{{cookie:…}} / {{header:…}}），不用解析。` }
      const out = inPlace ? abs : resolvedPath(abs)
      const ok = await confirm.ask(
        `**把凭据真值写进文件**\n\n读取：\`${abs}\`\n写到：\`${out}\`${inPlace ? '（原地覆盖）' : '（原文件保留占位符模板）'}\n\n占位符 ${ps.length} 个（这里不显示值）：\n${ps.map((x) => `- \`${x.raw}\``).join('\n')}\n\n${note ? `模型的说明：${note}\n\n` : ''}允许后文件里会写入真实的 cookie / token，用完请删除。`,
        '把凭据导出到文件？'
      )
      if (ok !== true) return { text: '[凭据导出] 用户没有允许，没有写任何文件。如实告诉用户。', error: true }
      const r = await vault.substitute(text)
      writeFileSync(out, r.value, 'utf-8')
      const replaced = r.used.length
      const kinds = ps.filter((x) => !r.missing.includes(x.raw)).map((x) => x.raw)
      agentLog.log('vault', `vault_export_file：${abs} → ${out}，解析 ${kinds.length} 个占位符、替换 ${replaced} 处，未解析 ${r.missing.length} 个`)
      return {
        text: `[凭据导出] 已写入 ${out}：解析了 ${kinds.length} 个占位符（文件里共替换 ${replaced} 处）。${r.missing.length ? `\n解析不出来、原样保留的 ${r.missing.length} 个：\n${r.missing.map((m) => `- ${m}`).join('\n')}\n（cookie 的域 / 名字要和 browser_cookies 列出的一致、登录态可能已失效；header 的请求 id 在页面重新加载后会失效，重新抓一次）` : ''}\n请提醒用户：这个文件里现在是真实凭据，粘完就删除；原文件${inPlace ? '已被覆盖' : '仍是占位符模板，下次可以再导一次'}。`
      }
    }
    case 'mitm_import': {
      if (args.clear) return { text: `[mitm 导入] 已清空 ${browser.clearMitm()} 条导入记录。` }
      const src = String(args.path_or_url ?? '').trim() || getSettings().mitmSource?.trim() || ''
      if (!src) return { text: '[mitm 导入] 没有给来源：传 path_or_url（流文件 / HAR 路径或 mitmweb 地址），或在 设置 → 浏览器 → mitmproxy 流文件 / 事件地址 里填好。', error: true }
      if (/^https?:\/\//i.test(src)) return { text: await mitm.importMitmweb(src) }
      const abs = allowed(src)
      if (!abs) return { text: `[mitm 导入] 不允许访问 ${src}。允许的根目录：${roots().join('；') || '（无）'}。`, error: true }
      if (!existsSync(abs)) return { text: `[mitm 导入] 文件不存在：${abs}`, error: true }
      const st = statSync(abs)
      if (st.size > 200 * 1024 * 1024) return { text: `[mitm 导入] 文件 ${(st.size / 1024 / 1024).toFixed(0)} MB 太大（上限 200 MB），用 mitmdump -r 过滤后再存一份。`, error: true }
      return { text: await mitm.importBuffer(readFileSync(abs), abs) }
    }
    case 'browser_ws_frames': {
      const kw = args.url_keyword ? String(args.url_keyword) : undefined
      const conns = browser.wsConnections(kw, args.tab ? String(args.tab) : undefined)
      if (!conns.length) return { text: `[WebSocket] 本会话${kw ? `没有地址含"${kw}"的` : '还没有'} WebSocket 连接（browser_requests 列表里标 WS 的才是；页面要先建连接）。` }
      const dir = String(args.direction ?? 'both')
      const c = conns[0]
      const frames = selectFrames(c.req.ws!, dir === 'in' ? 'in' : dir === 'out' ? 'out' : 'both', Number(args.limit) || 50)
      const others = conns.length > 1 ? `\n还有 ${conns.length - 1} 个连接：${conns.slice(1, 6).map((x) => x.req.url.slice(0, 80)).join('、')}（用 url_keyword 指定）` : ''
      return { text: `[WebSocket] ${c.req.url}（${c.tab}，${summarizeWs(c.req.ws!)}）最近 ${frames.length} 帧（旧→新）：\n${frames.map((f) => formatFrame(f)).join('\n') || '（还没有帧）'}${others}` }
    }
    case 'api_check': {
      const n = String(args.name ?? 'all')
      if (args.history) return { text: apiCheckMod.history(n) }
      return { text: (await apiCheckMod.apiCheck(n)).text }
    }
    case 'api_doc': {
      const src = String(args.source ?? 'all')
      return { text: await apiDocMod.apiDoc(String(args.name_or_filter ?? ''), { addToKnowledge: !!args.add_to_knowledge, tab: args.tab ? String(args.tab) : undefined, title: args.title ? String(args.title) : undefined, source: src === 'saved' ? 'saved' : src === 'captured' ? 'captured' : 'all' }) }
    }
    case 'browser_record_start':
      return { text: await record.start() }
    case 'browser_record_stop':
      return { text: await record.stop() }
    case 'browser_replay': {
      const m = String(args.mode ?? 'local')
      return { text: await record.replay(String(args.name ?? ''), m === 'http' ? 'http' : m === 'playwright' ? 'playwright' : 'local') }
    }
    case 'browser_trace_request':
      return { text: await trace.traceRequest(String(args.url_keyword ?? ''), Number(args.timeout_ms) || 15_000, !!args.stop, !!args.inject_wrapper) }
    case 'request_diff': {
      type Snap = reqDiff.ReqSnapshot & { id?: string }
      const tab = args.tab ? String(args.tab) : undefined
      const tm = (t: number): string => new Date(t).toLocaleTimeString('zh-CN', { hour12: false })
      const snap = async (raw: string, which: 'A' | 'B'): Promise<Snap> => {
        const spec = reqDiff.parseSpec(raw)
        if (spec.api) {
          const meta = webapi.read(spec.api)
          const req = webapi.build(meta, meta.defaults ?? {})
          const qs = Object.entries(req.query ?? {}).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
          return { label: `api_${spec.api}（存好的接口定义，模板参数按默认值填）`, method: (req.method || 'GET').toUpperCase(), url: qs ? `${req.url}${req.url.includes('?') ? '&' : '?'}${qs}` : req.url, reqHeaders: req.headers, postData: req.body }
        }
        const loc = browser.locateRequest(spec, tab)
        if ('error' in loc) throw new Error(`${which}（${raw}）：${loc.error}`)
        const q = loc.req
        const body = await browser.bodyOf(loc.wcId, q)
        return { id: q.id, label: `[${loc.tab}] ${tm(q.time)}${q.phase ? ` ${q.phase}` : ''}`, method: q.method, url: q.url, status: q.status, mime: q.mime, reqHeaders: q.reqHeaders, postData: q.postData, respHeaders: q.respHeaders, body }
      }
      try {
        const A = await snap(String(args.a ?? ''), 'A')
        const B = await snap(String(args.b ?? ''), 'B')
        // 敏感请求头：抓包记录的换成 {{header:请求id:名}} 并登记真值；api 定义里的本来就是占位符或模板，照显示
        const mask = (s: reqDiff.ReqSnapshot, k: string, v: string): string => {
          if (!isSensitiveHeader(k)) return v
          const id = (s as Snap).id
          if (!id) return v
          const ph = headerPlaceholder(id, k)
          vault.remember(ph, v)
          return ph
        }
        return { text: reqDiff.formatDiff(A, B, mask) }
      } catch (e: any) {
        return { text: `[请求对比] ${String(e?.message ?? e)}`, error: true }
      }
    }
    case 'http_request': {
      // 凭据占位符（{{cookie:…}} / {{header:…}}）在这里换成真值再发；解析不出就不发
      const sub = await vault.substitute(args)
      if (sub.missing.length) return { text: vault.missingText(sub.missing), error: true }
      return { text: await httpRequest(sub.value) }
    }
    case 'api_save':
      return { text: await apiSave(args) }
    case 'api_list': {
      const all = webapi.list()
      if (!all.length) return { text: '[网页接口] 还没有存好的接口。摸清一个接口后用 api_save 存成工具。' }
      return { text: `[网页接口] 共 ${all.length} 个：\n` + all.map((m) => `- api_${m.name}（${m.title}）：${m.description}；${m.method} ${m.url}；参数：${Object.entries(m.params ?? {}).map(([k, v]) => `${k}=${v}`).join('；') || '无'}`).join('\n') }
    }
    case 'api_read': {
      try {
        return { text: `[网页接口] ${JSON.stringify(webapi.read(String(args.name ?? '').replace(/^api_/, '')), null, 2)}` }
      } catch (e: any) {
        return { text: `[网页接口] ${e?.message ?? e}` }
      }
    }
    case 'api_delete': {
      const n = String(args.name ?? '').replace(/^api_/, '')
      return { text: webapi.remove(n) ? `[网页接口] 已删除 api_${n}（已备份，下一轮起从工具列表消失）。` : `[网页接口] 没有叫 ${n} 的接口。` }
    }
    case 'curl_import': {
      const c = String(args.curl ?? '').trim()
      if (!c) return { text: '[curl] 没有给命令。' }
      try {
        const r = webapi.parseCurl(c)
        const lines = [
          `[curl 解析] 解析成功，确认后用 http_request 发出来，或用 api_save 存成工具（可变的部分改成 {参数名}）：`,
          `method: ${r.method}`,
          `url: ${r.url}`,
          r.query && Object.keys(r.query).length ? `query: ${JSON.stringify(r.query)}` : '',
          r.headers && Object.keys(r.headers).length ? `headers: ${JSON.stringify(r.headers, null, 1)}` : '',
          r.body ? `body（${r.bodyType}）: ${r.body.slice(0, 2000)}` : ''
        ]
        return { text: lines.filter(Boolean).join('\n') }
      } catch (e: any) {
        return { text: `[curl] 解析失败：${String(e?.message ?? e).slice(0, 300)}` }
      }
    }
    case 'decode':
      return { text: decodeText(String(args.text ?? ''), String(args.type ?? 'auto')) }
    case 'web_security_check':
      return { text: await webSecurityCheck(String(args.url ?? '')) }
    case 'video_watch': {
      let path = args.path ? String(args.path) : ''
      if (path) {
        const abs = allowed(path)
        if (!abs) return { text: `[看视频] 不允许访问 ${path}。允许的根目录：${roots().join('；') || '（无）'}（设置 → 本地文件与终端 里加）。` }
        path = abs
      }
      const r = await video.watch({ path: path || undefined, url: args.url ? String(args.url) : undefined, fromPage: !!args.from_page, start: args.start != null ? Number(args.start) : undefined, seconds: args.seconds != null ? Number(args.seconds) : undefined, onStatus: (m) => statusSink?.(m) })
      return { text: r.text, images: r.media }
    }
    case 'har_read':
      return { text: harRead(String(args.path ?? ''), String(args.filter ?? ''), String(args.match ?? '')) }
    case 'js_endpoints':
      return { text: await jsEndpoints(args.url ? String(args.url) : '', args.text ? String(args.text) : '') }
    case 'js_beautify':
      return { text: await jsBeautify(args.code ? String(args.code) : '', args.url ? String(args.url) : '', Number(args.max_bytes) || 200_000) }
    case 'browser_cookies':
      return { text: await browserCookies(String(args.url ?? ''), !!args.reveal) }
  }
  if (name.startsWith('api_')) {
    try {
      const meta = webapi.read(name.slice(4))
      const given = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== '' && v != null))
      // 存好的接口定义和这次的参数里都可能有凭据占位符（api_save 时模型写的就是占位符，文件里没有真值）：发送前替换
      const sub = await vault.substitute(webapi.build(meta, given))
      if (sub.missing.length) return { text: vault.missingText(sub.missing), error: true }
      const r = await webapi.request(sub.value)
      let text = meta.extract && r.ok && r.body ? `[网页接口] ${r.status} ${r.url}\n提取（${meta.extract}）：\n${webapi.applyExtract(r.body, meta.extract)}` : webapi.formatResult(r)
      // 自我更新的触发点：存好的接口打不通或返回异常，提示重新逆向后覆盖更新
      if (!r.ok || r.status >= 400) {
        text += `\n\n[提示] 这个存好的接口（api_${name.slice(4)}）可能变了（换了地址 / 参数 / 要新的签名或 token）。按 Skill「网页接口」重新走一遍：在浏览器里打开对应页面操作一下，用 browser_requests + browser_request_detail 看现在它怎么传，确认后用 api_save（name=${name.slice(4)}）覆盖更新；先 api_read 看看当前定义。`
      }
      return { text }
    } catch (e: any) {
      return { text: `[网页接口] ${e?.message ?? e}` }
    }
  }
  return { text: `[未知内置工具 ${name}]` }
}

// ---------- 网页接口（http_request / api_*） ----------
// 要不要确认、能访问哪些站——不在这里写死：确认走 agent.ts 的权限模式，站点策略写在 Skill「网页接口」里。

async function httpRequest(args: Record<string, unknown>): Promise<string> {
  const url = String(args.url ?? '').trim()
  if (!url) return '[网页接口] 没有给网址。'
  const bt = String(args.body_type ?? 'none')
  const r = await webapi.request({
    url,
    method: String(args.method ?? 'GET'),
    headers: parseArgs(args.headers) as Record<string, string>,
    query: parseArgs(args.query) as Record<string, string>,
    body: args.body != null && args.body !== '' ? String(args.body) : undefined,
    bodyType: (['json', 'form', 'text', 'none'].includes(bt) ? bt : 'none') as webapi.RawRequest['bodyType'],
    withCookies: args.with_cookies === false ? false : undefined,
    maxBytes: Number(args.max_bytes) || undefined,
    saveTo: args.save_to ? String(args.save_to) : undefined
  })
  const extract = String(args.extract ?? '').trim()
  if (extract && r.ok && r.body && !r.saved) return `[网页接口] ${r.status} ${r.url}\n提取（${extract}）：\n${webapi.applyExtract(r.body, extract)}`
  return webapi.formatResult(r)
}

function apiSave(args: Record<string, unknown>): string {
  const name = String(args.name ?? '').trim()
  const bt = String(args.body_type ?? 'none')
  const meta: webapi.ApiMeta = {
    name,
    title: String(args.title ?? name),
    description: String(args.description ?? ''),
    method: String(args.method ?? 'GET').toUpperCase(),
    url: String(args.url ?? ''),
    query: parseArgs(args.query) as Record<string, string>,
    headers: parseArgs(args.headers) as Record<string, string>,
    body: args.body != null && args.body !== '' ? String(args.body) : undefined,
    bodyType: (['json', 'form', 'text', 'none'].includes(bt) ? bt : 'none') as webapi.ApiMeta['bodyType'],
    params: parseArgs(args.params) as Record<string, string>,
    defaults: parseArgs(args.defaults),
    withCookies: args.with_cookies === false ? false : undefined,
    extract: args.extract != null && args.extract !== '' ? String(args.extract) : undefined
  }
  try {
    const r = webapi.save(meta)
    return `[网页接口] 已存为 ${r.file}${r.backup ? `，旧版备份在 ${r.backup}` : ''}。下一轮对话起可以直接调用工具 api_${name}；定义是 json 文件，可以直接改。`
  } catch (e: any) {
    return `[网页接口] 保存失败：${e?.message ?? e}`
  }
}

function b64urlDecode(s: string): string {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/')
  return Buffer.from(pad + '==='.slice((pad.length + 3) % 4), 'base64').toString('utf-8')
}

function decodeText(text: string, type: string): string {
  const s = text.trim()
  if (!s) return '[解码] 没有给字符串。'
  const isJwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(s)
  const t = type === 'auto' ? (isJwt ? 'jwt' : /%[0-9a-fA-F]{2}/.test(s) ? 'url' : /^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0 ? 'hex' : 'base64') : type
  try {
    if (t === 'jwt') {
      const parts = s.split('.')
      if (parts.length < 2) return '[解码] 不像 JWT（应有两到三段，用 . 分隔）。'
      const header = JSON.parse(b64urlDecode(parts[0]))
      const payload = JSON.parse(b64urlDecode(parts[1]))
      const when = (k: string): string => (payload[k] ? `${k}=${payload[k]}（${new Date(payload[k] * 1000).toLocaleString('zh-CN', { hour12: false })}${k === 'exp' && payload[k] * 1000 < Date.now() ? '，已过期' : ''}）` : '')
      const times = ['exp', 'iat', 'nbf'].map(when).filter(Boolean).join('；')
      return `[JWT]\nheader: ${JSON.stringify(header)}\npayload: ${JSON.stringify(payload, null, 1)}\n${times ? '时间：' + times : ''}\n注意：这只是解码（Base64URL），没有验签；签名段是第三段，验签需要密钥。`
    }
    if (t === 'url') return `[URL 解码]\n${decodeURIComponent(s.replace(/\+/g, ' '))}`
    if (t === 'hex') return `[Hex 解码]\n${Buffer.from(s, 'hex').toString('utf-8')}`
    return `[Base64 解码]\n${b64urlDecode(s)}`
  } catch (e: any) {
    return `[解码失败] 按 ${t} 解不出来：${String(e?.message ?? e).slice(0, 200)}`
  }
}

/** 防御视角：体检一个网址的安全响应头和 Cookie 标志 */
async function webSecurityCheck(url: string): Promise<string> {
  if (!url.trim()) return '[安全体检] 没有给网址。'
  const r = await webapi.request({ url: url.trim(), method: 'GET', withCookies: true })
  if (r.error) return `[安全体检] 请求失败：${r.error}`
  const h = r.headers
  const get = (k: string): string | undefined => h[k.toLowerCase()]
  const rows: string[] = []
  const check = (name: string, key: string, why: string): void => {
    const v = get(key)
    rows.push(v ? `✓ ${name}: ${v.slice(0, 160)}` : `✗ 缺少 ${name} —— ${why}`)
  }
  check('Content-Security-Policy', 'content-security-policy', '没有 CSP，XSS 注入的脚本能直接执行')
  check('Strict-Transport-Security', 'strict-transport-security', '没有 HSTS，可能被降级到 http 中间人')
  check('X-Content-Type-Options', 'x-content-type-options', '应为 nosniff，否则浏览器会猜 MIME 类型')
  check('X-Frame-Options / frame-ancestors', 'x-frame-options', '没有点击劫持防护（也可由 CSP frame-ancestors 提供）')
  check('Referrer-Policy', 'referrer-policy', '不限制 Referer 可能把路径 / 参数泄露给第三方')
  check('Permissions-Policy', 'permissions-policy', '没有限制摄像头 / 麦克风 / 地理位置等特性')
  const cors = get('access-control-allow-origin')
  if (cors) rows.push(cors.trim() === '*' ? `⚠ Access-Control-Allow-Origin: *（CORS 对所有域放开，若接口带凭证要特别小心）` : `· Access-Control-Allow-Origin: ${cors}`)
  const sc = get('set-cookie')
  if (sc) {
    const flags = ['HttpOnly', 'Secure', 'SameSite'].filter((f) => !new RegExp(f, 'i').test(sc))
    rows.push(flags.length ? `⚠ Set-Cookie 缺少 ${flags.join(' / ')} 标志` : `✓ Set-Cookie 含 HttpOnly / Secure / SameSite`)
  }
  const leak = ['server', 'x-powered-by', 'x-aspnet-version'].map((k) => (get(k) ? `${k}: ${get(k)}` : '')).filter(Boolean)
  if (leak.length) rows.push(`· 版本信息泄露：${leak.join('；')}（能帮攻击者按版本找已知漏洞，生产环境建议隐藏）`)
  return `[安全体检] ${r.status} ${r.url}\n${rows.join('\n')}\n\n（这是基于响应头的配置体检，防御视角；set-cookie 等头在部分情况下浏览器会话会过滤掉，看不到不等于没有。）`
}

/** 读 .har：列请求，或返回某条的完整细节 */
function harRead(path: string, filter: string, match: string): string {
  const abs = allowed(path)
  if (!abs) return `[HAR] 不允许访问 ${path}。允许的根目录：${roots().join('；') || '（无）'}。`
  if (!existsSync(abs)) return `[HAR] 文件不存在：${abs}`
  let entries: any[]
  try {
    entries = JSON.parse(readFileSync(abs, 'utf-8'))?.log?.entries ?? []
  } catch (e: any) {
    return `[HAR] 解析失败（不是合法的 .har）：${String(e?.message ?? e).slice(0, 200)}`
  }
  if (!entries.length) return '[HAR] 里面没有请求记录。'
  const f = filter.trim().toLowerCase()
  const hit = (e: any): boolean => {
    if (!f) return true
    const u = (e.request?.url || '').toLowerCase()
    return u.includes(f) || (e.request?.method || '').toLowerCase() === f || (e._resourceType || '').toLowerCase() === f
  }
  const list = entries.filter(hit)
  if (match.trim()) {
    const m = match.trim().toLowerCase()
    const e = list.find((x) => (x.request?.url || '').toLowerCase().includes(m)) || entries.find((x) => (x.request?.url || '').toLowerCase().includes(m))
    if (!e) return `[HAR] 没找到匹配"${match}"的请求。`
    const hdr = (a: any[]): string => (a?.length ? a.map((h) => `  ${h.name}: ${h.value}`).join('\n') : '  （无）')
    return [
      `[HAR] ${e.request?.method} ${e.request?.url}（${e.response?.status} ${e.response?.statusText || ''}）`,
      `请求头：\n${hdr(e.request?.headers)}`,
      e.request?.postData?.text ? `请求体：\n${String(e.request.postData.text).slice(0, 4000)}` : '',
      `响应头：\n${hdr(e.response?.headers)}`,
      e.response?.content?.text ? `响应体（${e.response.content.mimeType || ''}）：\n${String(e.response.content.text).slice(0, 8000)}` : '（响应体没存进 HAR）'
    ]
      .filter(Boolean)
      .join('\n')
  }
  const lines = list.slice(0, 120).map((e) => `${e.request?.method} ${e.response?.status ?? '-'} ${e._resourceType || ''} ${e.request?.url}`)
  return `[HAR] ${abs}：共 ${entries.length} 条请求${f ? `，匹配"${filter}" ${list.length} 条` : ''}（列前 ${lines.length}）：\n${lines.join('\n')}\n\n要看某一条的头和体，带 match=URL关键字 再调一次。`
}

/** 从 JS / HTML 里扒接口地址 */
async function jsEndpoints(url: string, text: string): Promise<string> {
  let body = text
  let from = '给定文本'
  if (!body && url) {
    const r = await webapi.request({ url, method: 'GET' })
    if (r.error) return `[接口地图] 取不到 ${url}：${r.error}`
    body = r.body
    from = `${r.status} ${r.url}`
  }
  if (!body) return '[接口地图] 要给 url 或 text。'
  const found = new Set<string>()
  // fetch / axios.xxx / $.ajax / url: 后面的字符串，以及像路径的字面量
  const patterns = [
    /(?:fetch|axios(?:\.\w+)?|\.(?:get|post|put|patch|delete)|url\s*:)\s*\(?\s*["'`]([^"'`]+)["'`]/g,
    /["'`]((?:https?:)?\/\/[^"'`\s]+|\/[a-zA-Z0-9_\-./{}$:]{2,})["'`]/g
  ]
  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(body))) {
      const u = m[1].trim()
      if (!u || u.length > 300) continue
      if (/\.(png|jpe?g|gif|svg|webp|ico|css|woff2?|ttf|eot|mp4|mp3|map)(\?|$)/i.test(u)) continue
      if (/^(data:|blob:|javascript:|#|mailto:|tel:)/i.test(u)) continue
      if (!/^https?:|^\/\/|^\//.test(u)) continue
      found.add(u)
    }
  }
  const arr = [...found].sort()
  if (!arr.length) return `[接口地图] 从 ${from} 里没扒到接口地址。`
  return `[接口地图] 从 ${from} 扒到 ${arr.length} 个候选接口（已滤掉静态资源）：\n${arr.slice(0, 200).join('\n')}${arr.length > 200 ? '\n…（只列前 200）' : ''}`
}

/** 格式化（美化）压缩 / 混淆的 JS */
async function jsBeautify(code: string, url: string, maxBytes: number): Promise<string> {
  let src = code
  let from = '给定代码'
  if (!src && url) {
    const r = await webapi.request({ url, method: 'GET', maxBytes })
    if (r.error) return `[JS 格式化] 取不到 ${url}：${r.error}`
    src = r.body
    from = `${r.status} ${r.url}`
  }
  if (!src) return '[JS 格式化] 要给 code 或 url。'
  if (src.length > maxBytes) src = src.slice(0, maxBytes)
  try {
    const out = beautify.js(src, { indent_size: 2, max_preserve_newlines: 2, brace_style: 'collapse', space_in_empty_paren: false })
    const note = /\b_0x[0-9a-f]{2,}\b/i.test(src) || /\['\\x/.test(src) ? '\n\n[提示] 代码里有 _0x…/\\x 字符串数组这类强混淆迹象，光格式化读不出真实逻辑；用 browser_eval 在页面里调它的函数或挂钩 fetch/JSON.stringify/crypto 动态截获（见 Skill「JS 逆向解混淆」）。' : ''
    return `[JS 格式化] 来自 ${from}（${out.length} 字${out.length >= maxBytes ? '，已截断' : ''}）：\n${out}${note}`
  } catch (e: any) {
    return `[JS 格式化] 失败：${String(e?.message ?? e).slice(0, 200)}`
  }
}

/** 列会话 cookie */
async function browserCookies(url: string, reveal: boolean): Promise<string> {
  if (!url.trim()) return '[Cookie] 没有给网址或域名。'
  let list: Electron.Cookie[]
  try {
    list = await browser.cookies(url)
  } catch (e: any) {
    return `[Cookie] 读取失败：${String(e?.message ?? e).slice(0, 200)}`
  }
  if (!list.length) return `[Cookie] 会话里没有 ${url} 的 cookie（可能还没在右侧浏览器打开 / 登录过这个站）。`
  const lines = list.map((c) => {
    const flags = [c.httpOnly ? 'HttpOnly' : '', c.secure ? 'Secure' : '', c.sameSite && c.sameSite !== 'unspecified' ? `SameSite=${c.sameSite}` : ''].filter(Boolean).join(' ')
    const exp = c.session ? '会话级' : c.expirationDate ? new Date(c.expirationDate * 1000).toLocaleString('zh-CN', { hour12: false }) : ''
    const ph = cookiePlaceholder(c.domain || '', c.name)
    vault.remember(ph, c.value)
    return `- ${c.name} = ${reveal ? c.value : ph}  [${c.domain}${c.path}]${flags ? '  ' + flags : '  （无 HttpOnly/Secure/SameSite）'}${exp ? '  ' + exp : ''}${c.value.length ? `  （${c.value.length} 位）` : ''}`
  })
  return `[Cookie] ${url} 共 ${list.length} 条${reveal ? '（用户要求显示真值）' : '（值是占位符：直接写进 http_request 的 headers / body / url 或 run_code 的代码，发送前自动换成真值）'}：\n${lines.join('\n')}`
}

function pageResult(r: browser.PageRead | null, prefix: string): LocalToolResult {
  if (!r) return { text: '[本机浏览器] 右侧浏览器里没有打开的页面。请让用户先打开一个网页，或用 browser_open 打开。' }
  const parts = [`[本机浏览器] ${prefix}：${r.url}（标题：${r.title || '无'}）。${r.screenshot ? '截图已附上。' : '（没有附截图；要看布局或图片时传 screenshot=true）'}`, `页面文字（节选，共 ${r.text.length} 字）：\n${r.text.slice(0, 6000)}`]
  if (r.html) parts.push(`页面 HTML（节选）：\n${r.html.slice(0, 8000)}`)
  return { text: parts.join('\n\n'), images: r.screenshot ? [{ data: r.screenshot, mime: 'image/jpeg' }] : [] }
}

// ---------- 文稿（画布） ----------
function docGet(): { s: ReturnType<typeof getSession>; doc: SessionDoc | undefined } {
  const s = getSession(currentSessionId)
  // 别的会话或用户在外面改过 md 文件时先同步回来
  docs.refresh(s)
  return { s, doc: s?.doc }
}

function docSave(s: NonNullable<ReturnType<typeof getSession>>, doc: SessionDoc, by: 'model' | 'user'): void {
  const prev = s.doc
  const history = [...(prev?.history ?? []), ...(prev ? [{ content: prev.content, at: prev.updatedAt, by }] : [])].slice(-20)
  s.doc = { ...doc, updatedAt: Date.now(), history }
  docs.persist(s)
  saveSession(s)
  onDocChanged?.(s.id)
}

function docWrite(title: string, content: string): string {
  const { s } = docGet()
  if (!s) return '[文稿] 没有当前会话。'
  docSave(s, { title: title || s.doc?.title || s.title || '文稿', content, updatedAt: 0 }, 'model')
  return `[文稿] 已写入《${s.doc!.title}》，共 ${content.length} 字（程序统计，以此为准），用户可以在右侧文稿面板看到和编辑，文件保存在 ${docs.pathOf(s) ?? docs.docsDir()}。对话里只需简短说明，不要重复全文。` + styleReport(content)
}

function docRead(offset: number, max: number): string {
  const { doc } = docGet()
  if (!doc) return '[文稿] 当前会话还没有文稿，用 doc_write 创建。'
  const slice = doc.content.slice(offset, offset + max)
  const rest = doc.content.length - (offset + slice.length)
  return `[文稿]《${doc.title}》共 ${doc.content.length} 字，最后修改 ${new Date(doc.updatedAt).toLocaleString('zh-CN', { hour12: false })}（从第 ${offset} 字起）：\n${slice}` + (rest > 0 ? `\n…（还有 ${rest} 字，next_offset=${offset + slice.length}）` : '')
}

function docReplace(find: string, replace: string, all: boolean): string {
  const { s, doc } = docGet()
  if (!s || !doc) return '[文稿] 当前会话还没有文稿。'
  if (!find) return '[文稿] find 为空。'
  const count = doc.content.split(find).length - 1
  if (count === 0) {
    // 容错：忽略首尾空白和换行差异再试一次
    const norm = (x: string): string => x.replace(/\s+/g, ' ').trim()
    const idx = norm(doc.content).indexOf(norm(find))
    return idx >= 0 ? '[文稿] 没有精确匹配到原文（空白 / 换行不一致）。请用 doc_read 取出原样文字再替换。' : '[文稿] 没有找到这段原文。请用 doc_read 确认当前内容（用户可能已经改过）。'
  }
  if (count > 1 && !all) return `[文稿] 这段原文出现了 ${count} 次，请给更长、唯一的原文，或设 all=true 全部替换。`
  const content = all ? doc.content.split(find).join(replace) : doc.content.replace(find, replace)
  docSave(s, { ...doc, content }, 'model')
  return `[文稿] 已替换 ${all ? count : 1} 处，现在共 ${content.length} 字。` + styleReport(replace)
}

function docAppend(content: string): string {
  const { s, doc } = docGet()
  if (!s) return '[文稿] 没有当前会话。'
  const base = doc?.content ?? ''
  const merged = base ? base.replace(/\s+$/, '') + '\n\n' + content : content
  docSave(s, { title: doc?.title || s.title || '文稿', content: merged, updatedAt: 0 }, 'model')
  return `[文稿] 已追加 ${content.length} 字，现在共 ${merged.length} 字（程序统计，以此为准）。` + styleReport(content)
}

// ---------- 参数解析 ----------
function parseArgs(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object') return v as Record<string, unknown>
  if (typeof v === 'string' && v.trim()) {
    try {
      const j = JSON.parse(v)
      if (j && typeof j === 'object') return j
    } catch {
      /* 不是 JSON 就当空 */
    }
  }
  return {}
}

// ---------- 记忆（文件存储见 memory.ts） ----------
const MEM_TYPES = ['feedback', 'user', 'project', 'reference']

function memDraft(args: Record<string, unknown>): Partial<MemoryDraft> {
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  return { type: (MEM_TYPES.includes(String(args.type)) ? args.type : undefined) as MemoryDraft['type'], name: str(args.name), description: str(args.description), body: str(args.content ?? args.body), why: str(args.why), how: str(args.how) }
}

function memorySearch(query: string, type: string, limit: number): string {
  memory.markSearched(currentSessionId)
  let items = memory.list()
  if (MEM_TYPES.includes(type)) items = items.filter((m) => m.type === type)
  if (!items.length) return '[记忆] 记忆库是空的。需要记的话直接 memory_save。'
  if (!query.trim()) return `[记忆] 共 ${items.length} 条：\n` + items.slice(0, 50).map((m) => memory.describe(m, false)).join('\n')
  const hits = memory.rank(query, items).slice(0, Math.max(1, Math.min(10, limit)))
  if (!hits.length) return `[记忆] 没有和"${query}"相关的记忆（共 ${items.length} 条）。要记新内容可以 memory_save。`
  return `[记忆] 和"${query}"最相关的 ${hits.length} 条（共 ${items.length} 条）：\n` + hits.map((h) => memory.describe(h.m)).join('\n') + '\n如果其中有同一件事，用 memory_update 改那条，不要重复新建。'
}

function memorySave(args: Record<string, unknown>): string {
  const d = memDraft(args)
  if (!d.body) return '[记忆] content 为空，没有保存。'
  if (!d.type) d.type = 'feedback'
  if ((d.type === 'feedback' || d.type === 'project') && (!d.why || !d.how)) return `[记忆] 没有保存：${d.type} 类记忆要写 why（原因）和 how（以后在什么情况下怎么用）。补上后再调用一次 memory_save。`
  const same = d.name ? memory.find(d.name) : undefined
  if (same) return `[记忆] 没有保存：已经有一条叫 ${same.name} 的记忆：\n${memory.describe(same)}\n要改它用 memory_update；确实是另一件事就换个 name。`
  // 写入前查重：本轮还没 memory_search 过、又有相近的，就先把相近的给模型看
  if (!memory.hasSearched(currentSessionId)) {
    memory.markSearched(currentSessionId)
    const near = memory.similar(d)
    if (near.length) return `[记忆] 还没有保存。写入前要先查重，下面是和这条相近的已有记忆：\n${near.map((m) => memory.describe(m)).join('\n')}\n是同一件事就用 memory_update 改那条；确实是新内容就再调用一次 memory_save。`
  }
  try {
    const m = memory.save(d, 'model')
    return `[记忆] 已保存 ${m.name}（${m.type}）：${m.description}。以后相关的对话会自动带上，用户可以在设置 → 记忆 里查看、修改或删除。`
  } catch (e: any) {
    return `[记忆] 保存失败：${e?.message ?? e}`
  }
}

function memoryUpdate(args: Record<string, unknown>): string {
  const m = memory.find(String(args.name ?? ''))
  if (!m) return `[记忆] 没有叫"${args.name}"的记忆，先用 memory_search 查准确的 name；要新建用 memory_save。`
  const d = memDraft(args)
  const patch: Partial<MemoryDraft> = {}
  if (typeof args.new_name === 'string' && args.new_name.trim()) patch.name = args.new_name.trim()
  for (const k of ['type', 'description', 'body', 'why', 'how'] as const) if (d[k]) (patch as Record<string, unknown>)[k] = d[k]
  if (!Object.keys(patch).length) return '[记忆] 没有给要修改的字段。'
  try {
    const n = memory.save({ ...m, ...patch }, 'model', m.name)
    return `[记忆] 已更新 ${n.name}：\n${memory.describe(n)}`
  } catch (e: any) {
    return `[记忆] 更新失败：${e?.message ?? e}`
  }
}

// ---------- 知识库 ----------
const CACHE = new Map<string, { mtime: number; text: string }>()

function readText(path: string): string | null {
  try {
    if (!existsSync(path)) return null
    const st = statSync(path)
    if (st.size > 20 * 1024 * 1024) return null
    const c = CACHE.get(path)
    if (c && c.mtime === st.mtimeMs) return c.text
    const text = readFileSync(path, 'utf-8')
    CACHE.set(path, { mtime: st.mtimeMs, text })
    return text
  } catch {
    return null
  }
}

function searchKnowledge(query: string, max: number): string {
  const files = getSettings().knowledgeFiles.filter((f) => f.enabled)
  if (!files.length) return '[知识库] 设置里没有启用任何知识库文件。'
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return '[知识库] 关键词为空。'
  const hits: { file: string; score: number; text: string }[] = []
  for (const f of files) {
    const text = readText(f.path)
    if (text == null) continue
    const paras = text.split(/\n\s*\n/).flatMap((p) => (p.length > 800 ? p.match(/[\s\S]{1,800}/g) ?? [] : [p]))
    for (const p of paras) {
      const low = p.toLowerCase()
      const score = terms.reduce((n, t) => n + (low.includes(t) ? 1 : 0), 0)
      if (score > 0) hits.push({ file: basename(f.path), score, text: p.trim() })
    }
  }
  if (!hits.length) return `[知识库] 在 ${files.length} 个文件里没有找到包含「${query}」的段落。`
  hits.sort((a, b) => b.score - a.score)
  const out = hits.slice(0, max).map((h, i) => `【${i + 1}】来自 ${h.file}：\n${h.text}`)
  return `[知识库] 共命中 ${hits.length} 段，返回前 ${out.length} 段：\n\n` + out.join('\n\n')
}

// ---------- 本机文件（限允许的根目录） ----------
function roots(): string[] {
  const st = getSettings()
  return st.localRoots.map((r) => resolve(r)).filter((r) => existsSync(r))
}

function allowed(p: string): string | null {
  const abs = resolve(p)
  const norm = abs.toLowerCase().replace(/[\\/]+$/, '') + sep
  for (const r of roots()) {
    const rn = r.toLowerCase().replace(/[\\/]+$/, '') + sep
    if (norm.startsWith(rn)) return abs
  }
  return null
}

// ---------- claude_code：把编程任务交给 Claude Code（claudeCode.ts） ----------
async function claudeCodeTask(args: Record<string, unknown>): Promise<string> {
  const task = String(args.task ?? '').trim()
  const cwdArg = String(args.cwd ?? '').trim()
  if (!task) return '[Claude Code] 没有给任务描述。'
  if (!cwdArg) return '[Claude Code] 没有给项目目录 cwd。'
  const abs = allowed(cwdArg)
  if (!abs) return `[Claude Code] 不允许访问 ${cwdArg}。允许的根目录：${roots().join('；') || '（无）'}。请让用户在设置 → 本地文件与终端 里添加。`
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return `[Claude Code] 目录不存在：${abs}`
  const allow = (getSettings().claudeCodeAllow ?? []).map((s) => s.trim()).filter(Boolean)
  const ok = await confirm.ask(
    `**Claude Code** 将在 \`${abs}\` 执行：\n\n${task}\n\n它会直接改这个目录里的文件（文件编辑自动放行；不经确认可执行的命令：${allow.join('、') || '无'}，其它命令会被拦下并在结果里列出）。`,
    '让 Claude Code 去做这个任务吗？'
  )
  if (ok !== true) return '[Claude Code] 用户没有同意，没有执行。告诉用户你本来打算让 Claude Code 做什么，问是否换个做法。'
  try {
    const r = await claudeCode.run({ task, cwd: abs, maxTurns: Number(args.max_turns) || undefined, signal: currentSignal, onStatus: (m) => statusSink?.(m) })
    const parts = [`[Claude Code] 在 ${abs} ${r.isError ? '执行出错' : '执行完成'}，${r.turns} 轮，${r.seconds} 秒。\n\n${r.text || '（没有返回文字）'}`]
    if (r.denials.length) parts.push(`【被权限拦下的操作】${r.denials.join('；')}\n这些没有执行。需要的话让用户在设置 → 本地文件与终端 → "Claude Code 允许直接执行的命令" 里放开，再交一次任务。`)
    if (r.gitStatus) parts.push(`【改动的文件（git status --short）】\n${r.gitStatus.slice(0, 3000)}`)
    return parts.join('\n\n')
  } catch (e: any) {
    return `[Claude Code 失败] ${String(e?.message ?? e).slice(0, 1500)}`
  }
}

function fmtSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`
}

function listDir(path: string): string {
  if (!path.trim()) return `[本机文件] 允许访问的根目录：\n${roots().map((r) => '- ' + r).join('\n') || '（设置里没有配置）'}`
  const abs = allowed(path)
  if (!abs) return `[本机文件] 不允许访问 ${path}。允许的根目录：${roots().join('；') || '（无）'}。请让用户在设置 → 本地文件与终端 里添加。`
  if (!existsSync(abs)) return `[本机文件] 目录不存在：${abs}`
  try {
    const items = readdirSync(abs, { withFileTypes: true })
    const dirs = items.filter((d) => d.isDirectory()).map((d) => `📁 ${d.name}`)
    const files = items
      .filter((d) => d.isFile())
      .map((d) => {
        try {
          const st = statSync(join(abs, d.name))
          return `📄 ${d.name}（${fmtSize(st.size)}，${st.mtime.toLocaleString('zh-CN', { hour12: false })}）`
        } catch {
          return `📄 ${d.name}`
        }
      })
    const all = [...dirs, ...files]
    return `[本机文件] ${abs}：${dirs.length} 个目录，${files.length} 个文件\n` + all.slice(0, 300).join('\n') + (all.length > 300 ? `\n…（还有 ${all.length - 300} 项）` : '')
  } catch (e: any) {
    return `[本机文件] 读取目录失败：${e?.message ?? e}`
  }
}

function readFile(path: string, offset: number, maxChars: number): string {
  const abs = allowed(path)
  if (!abs) return `[本机文件] 不允许访问 ${path}。允许的根目录：${roots().join('；') || '（无）'}。`
  if (!existsSync(abs)) return `[本机文件] 文件不存在：${abs}`
  try {
    const st = statSync(abs)
    if (st.isDirectory()) return listDir(abs)
    if (st.size > 50 * 1024 * 1024) return `[本机文件] 文件太大（${fmtSize(st.size)}），不读取。`
    const buf = readFileSync(abs)
    // 粗略判断二进制
    const sample = buf.subarray(0, 4000)
    let bad = 0
    for (const b of sample) if (b === 0 || (b < 7 && b !== 0)) bad++
    if (bad > 2) return `[本机文件] ${basename(abs)} 看起来是二进制文件（${fmtSize(st.size)}），不能作为文本读取。`
    const text = buf.toString('utf-8')
    const slice = text.slice(offset, offset + maxChars)
    const rest = text.length - (offset + slice.length)
    return `[本机文件] ${abs}（${fmtSize(st.size)}，共 ${text.length} 字，从第 ${offset} 字起）：\n${slice}` + (rest > 0 ? `\n…（还有 ${rest} 字，next_offset=${offset + slice.length}）` : '')
  } catch (e: any) {
    return `[本机文件] 读取失败：${e?.message ?? e}`
  }
}

function writeFile(path: string, content: string, append: boolean): string {
  const abs = allowed(path)
  if (!abs) return `[本机文件] 不允许写入 ${path}。只能写到设置里允许的目录：${roots().join('；') || '（无）'}。`
  try {
    mkdirSync(join(abs, '..'), { recursive: true })
    if (append && existsSync(abs)) writeFileSync(abs, readFileSync(abs, 'utf-8') + content, 'utf-8')
    else writeFileSync(abs, content, 'utf-8')
    return `[本机文件] 已${append ? '追加' : '写入'} ${abs}（${content.length} 字）。`
  } catch (e: any) {
    return `[本机文件] 写入失败：${e?.message ?? e}`
  }
}

function searchFiles(query: string, path: string, max: number): string {
  const start = path.trim() ? allowed(path) : roots()[0]
  if (!start) return `[本机文件] 不允许访问 ${path}。允许的根目录：${roots().join('；') || '（无）'}。`
  const q = query.toLowerCase()
  const out: string[] = []
  const SKIP = new Set(['node_modules', '.git', '__pycache__', 'Library', 'Temp', 'obj', 'bin', '$RECYCLE.BIN', 'System Volume Information', 'AppData'])
  const deadline = Date.now() + 20_000
  let scanned = 0
  const walk = (dir: string, depth: number): void => {
    if (out.length >= max || Date.now() > deadline || depth > 8) return
    let items
    try {
      items = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of items) {
      if (out.length >= max) return
      scanned++
      if (d.name.toLowerCase().includes(q)) out.push(join(dir, d.name) + (d.isDirectory() ? sep : ''))
      if (d.isDirectory() && !SKIP.has(d.name) && !d.name.startsWith('.')) walk(join(dir, d.name), depth + 1)
    }
  }
  walk(start, 0)
  return `[本机文件] 在 ${start} 下查找「${query}」：扫描 ${scanned} 项，找到 ${out.length} 个${Date.now() > deadline ? '（20 秒超时，结果可能不全）' : ''}\n` + out.join('\n')
}
