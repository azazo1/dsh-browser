/**
 * 通过 chrome.debugger 读取页面资源 (原始 HTML, 资源清单, 资源内容).
 *
 * 与 console 抓取的分工:
 *
 *   - console 是**事件流**, 必须 start 之后持续挂着收 `Runtime.enable` 推送的事件;
 *   - 这里是**一次问答**, attach 之后发一条命令就拆掉, 不需要任何 domain 的 enable.
 *
 * 所以本模块不维护状态, 也不写 storage: 它借用 console 已经建立好的 attachment (如果目标
 * 正好是同一个标签页), 否则自建一个用完即拆. 这样两个功能可以共存, 不会互相把对方的
 * attachment 抢掉.
 *
 * 三条命令是全部能力来源:
 *
 *   - `Page.getResourceTree`     -> 资源清单 (Document/Script/Stylesheet/Image/...)
 *   - `Page.getResourceContent`  -> 原始内容 (主文档就是服务端发的 HTML, 未执行脚本)
 *
 * `Page.getResourceContent` 读的是浏览器**已经加载过的资源缓存**, 不受同源策略约束, 这是它
 * 相对页面内 `fetch` 的关键差别: 跨域 CDN 上的 js/css 在页面里读不到, 在这里读得到.
 */

import type { ResourceContentResult, ResourceItem, ResourceKind, ResourceListResult } from '../../../shared/methods.js'
import { consoleCaptureStatus } from './console.js'
import { PageError } from './errors.js'
import { getTab } from './tabs.js'

/** 清单里最多回多少条, 防止一个离谱的页面把上下文灌满. */
const MAX_RESOURCES = 200

/** 单次内容返回的默认与上限字符数; 与 evaluate 的 2000 不同, 这里按"读文件"的需求放宽. */
const DEFAULT_CONTENT_LIMIT = 20_000
const MAX_CONTENT_LIMIT = 60_000

// ---------------------------------------------------------------------------
// CDP 类型: 只声明用到的字段.
// ---------------------------------------------------------------------------

/** CDP `Page.ResourceType` 的已知值. */
type CdpResourceType =
  | 'Document' | 'Stylesheet' | 'Image' | 'Media' | 'Font' | 'Script'
  | 'TextTrack' | 'XHR' | 'Fetch' | 'Prefetch' | 'EventSource' | 'WebSocket'
  | 'Manifest' | 'SignedExchange' | 'Ping' | 'CSPViolationReport' | 'Preflight'
  | 'Other'

/** CDP `Page.FrameResource`. */
interface CdpFrameResource {
  url: string
  type: CdpResourceType
  mimeType: string
}

/** CDP `Page.Frame`. */
interface CdpFrame {
  id: string
  url: string
  mimeType?: string
  /** 子框架; 只取一层, 足够覆盖常见的 iframe 场景. */
  childFrames?: { frame: CdpFrame }[]
}

/** CDP `Page.getResourceTree` 的结果. */
interface CdpResourceTree {
  frameTree: {
    frame: CdpFrame
    resources: CdpFrameResource[]
  }
}

/** CDP `Page.getResourceContent` 的结果. */
interface CdpResourceContent {
  content: string
  base64Encoded: boolean
}

// ---------------------------------------------------------------------------
// 纯函数: 类型映射与解码 (无 chrome 依赖, 可直接测试).
// ---------------------------------------------------------------------------

/**
 * 把 CDP 的资源类型映射成语义类别.
 *
 * XHR / Fetch / EventSource 都归入 `xhr`: 对模型来说它们的区别没有意义, 都是"页面发的数据
 * 请求". 未识别的类型一律归 `other`, 不丢条目.
 *
 * @param type CDP 资源类型.
 * @returns 语义类别.
 */
export function toResourceKind(type: string): ResourceKind {
  switch (type) {
    case 'Document': return 'document'
    case 'Script': return 'script'
    case 'Stylesheet': return 'style'
    case 'Image': return 'image'
    case 'Font': return 'font'
    case 'Media': return 'media'
    case 'XHR':
    case 'Fetch':
    case 'EventSource': return 'xhr'
    default: return 'other'
  }
}

/** 所有语义类别; 保证 counts 里每个键都存在, 模型不用处理缺失字段. */
export const RESOURCE_KINDS: readonly ResourceKind[] = [
  'document', 'script', 'style', 'image', 'font', 'xhr', 'media', 'other',
]

/**
 * 把 CDP 的 base64 内容解成文本.
 *
 * 必须经过 `TextDecoder`: 直接 `atob` 得到的是"每个字节当做一个字符"的字符串, 中文与任何
 * 非 ASCII 内容都会变成乱码.
 *
 * @param content base64 文本.
 * @param base64Encoded CDP 标记; 为 false 时 content 本来就是原文.
 * @returns 解码后的文本.
 */
export function decodeResourceContent(content: string, base64Encoded: boolean): string {
  if (!base64Encoded) return content
  try {
    const binary = atob(content)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return new TextDecoder('utf-8').decode(bytes)
  } catch {
    // 解码失败不该让整个调用失败: 退回原始文本, 让模型至少能看到"这里有东西但读不了".
    return content
  }
}

/**
 * 按类别过滤并按上限截断资源清单.
 *
 * @param resources 全部资源.
 * @param kind 只看某一类; 省略表示全部.
 * @returns 条目, 总数, 分类统计, 是否截断.
 */
export function shapeResourceList(resources: readonly CdpFrameResource[], kind?: ResourceKind): {
  items: ResourceItem[]
  total: number
  counts: Record<ResourceKind, number>
  truncated: boolean
} {
  const counts = Object.fromEntries(RESOURCE_KINDS.map(item => [item, 0])) as Record<ResourceKind, number>
  const normalized: ResourceItem[] = []
  for (const resource of resources) {
    const item: ResourceItem = {
      url: resource.url,
      kind: toResourceKind(resource.type),
      type: resource.type,
      mimeType: resource.mimeType ?? '',
    }
    counts[item.kind] += 1
    if (kind === undefined || item.kind === kind) normalized.push(item)
  }
  const items = normalized.slice(0, MAX_RESOURCES)
  return { items, total: normalized.length, counts, truncated: normalized.length > items.length }
}

/**
 * 从整段文本里切出要返回的一段.
 *
 * @param content 全文.
 * @param offset 起点字符下标.
 * @param limit 最多返回多少字符.
 * @returns 切片与长度信息.
 */
export function sliceContent(content: string, offset: number, limit: number): {
  slice: string
  offset: number
  length: number
  total: number
  truncated: boolean
} {
  const total = content.length
  const start = Math.min(Math.max(offset, 0), total)
  const end = Math.min(start + Math.min(Math.max(limit, 1), MAX_CONTENT_LIMIT), total)
  return {
    slice: content.slice(start, end),
    offset: start,
    length: end - start,
    total,
    truncated: end < total,
  }
}

// ---------------------------------------------------------------------------
// attachment 管理.
// ---------------------------------------------------------------------------

/** 把 attach 失败的原因翻成给模型的说明; 每条都带可自我纠正的下一步. */
function describeAttachFailure(tabId: number, error: unknown): PageError {
  const message = error instanceof Error ? error.message : String(error)
  // 用户开着 F12 时是这条: 同一时刻只允许一个调试器.
  if (/already attached/i.test(message)) {
    return new PageError(
      'injection-blocked',
      '无法读取页面资源: 已经有一个调试器连接着这个标签页 (通常是 user 开着 DevTools). '
      + '同一时刻只允许一个调试器, 请让 user 关闭 F12 后重试; '
      + '或者改用 browser_evaluate 里的 performance.getEntriesByType("resource") 拿资源清单 (受同源限制).',
    )
  }
  if (/cannot attach/i.test(message)) {
    return new PageError(
      'injection-blocked',
      `无法对标签页 ${String(tabId)} 使用调试器: Chrome 不允许在这个页面上调试, `
      + '常见于 chrome:// 等内部页面与扩展商店. 请换一个普通网页.',
    )
  }
  return new PageError('internal', `对标签页 ${String(tabId)} 附加调试器失败: ${message}`)
}

/**
 * 在已建立的调试器连接上执行一次问答.
 *
 * 复用的判断依据是 `consoleCaptureStatus()`: 如果 console 正在抓同一个标签页, 那个
 * attachment 已经是共享资源, 拆掉它会静默中断 user 的 console 抓取, 所以这里只借用不释放.
 *
 * @param tabId 目标标签页.
 * @param work 要执行的命令.
 * @returns 命令结果.
 */
async function withDebugger<T>(tabId: number, work: () => Promise<T>): Promise<T> {
  const borrowing = consoleCaptureStatus()?.tabId === tabId
  if (!borrowing) {
    try {
      await chrome.debugger.attach({ tabId }, '1.3')
    } catch (error) {
      throw describeAttachFailure(tabId, error)
    }
  }
  try {
    return await work()
  } finally {
    if (!borrowing) {
      // 已经分离 (user 点掉提示条, 或标签页被关) 不算失败, 与 console 的处理一致.
      await chrome.debugger.detach({ tabId }).catch(() => undefined)
    }
  }
}

/** 发一条 CDP 命令并把失败翻成可读错误. */
async function send<T>(tabId: number, method: string, params?: Record<string, unknown>): Promise<T> {
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params) as T
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/not attached|detached/i.test(message)) {
      throw new PageError(
        'injection-blocked',
        `调试器连接在命令执行前断开了 (${message}). user 可能点掉了"已开始调试此浏览器"提示条, `
        + '或页面刚刚导航. 请重新调用一次.',
      )
    }
    throw new PageError('internal', `CDP 命令 ${method} 失败: ${message}`)
  }
}

/**
 * 读取主框架与一层子框架的全部资源.
 *
 * 只取一层子框架是有意的: 深层嵌套的 iframe 极少是分析目标, 而递归会把清单撑大.
 *
 * @param tabId 目标标签页.
 * @returns 主框架与资源清单.
 */
async function readResourceTree(tabId: number): Promise<{ frame: CdpFrame, resources: CdpFrameResource[] }> {
  const tree = await send<CdpResourceTree>(tabId, 'Page.getResourceTree')
  const root = tree.frameTree
  const resources = [...(root.resources ?? [])]
  for (const child of root.frame.childFrames ?? []) {
    const childId = child.frame.id
    try {
      // 子框架的资源要单独查: getResourceTree 只返回主框架那一份.
      const childTree = await send<CdpResourceTree>(tabId, 'Page.getResourceTree', { frameId: childId })
      resources.push(...(childTree.frameTree.resources ?? []))
    } catch {
      // 子框架可能刚好被销毁; 少一份资源不该让整个查询失败.
    }
  }
  return { frame: root.frame, resources }
}

// ---------------------------------------------------------------------------
// 协议方法.
// ---------------------------------------------------------------------------

/**
 * 列出页面已加载的资源.
 *
 * @param tabId 目标标签页.
 * @param kind 只看某一类; 省略表示全部.
 * @returns 清单结果.
 */
export async function listResources(tabId: number, kind?: ResourceKind): Promise<ResourceListResult> {
  const tab = await getTab(tabId)
  const { frame, resources } = await withDebugger(tabId, () => readResourceTree(tabId))
  const shaped = shapeResourceList(resources, kind)
  const parts = [`共 ${String(shaped.total)} 个资源`]
  if (kind !== undefined) parts.push(`(只列 ${kind})`)
  if (shaped.truncated) parts.push(`, 超过 ${String(MAX_RESOURCES)} 条上限, 只返回前 ${String(shaped.items.length)} 个`)
  parts.push('. 用 browser_inspect target:"content" 加 url 读取某个文件的内容.')
  return {
    url: tab.url,
    title: tab.title,
    documentUrl: frame.url,
    items: shaped.items,
    total: shaped.total,
    counts: shaped.counts,
    truncated: shaped.truncated,
    note: parts.join(''),
  }
}

/**
 * 读取一份资源的内容, 或主文档的原始 HTML.
 *
 * @param tabId 目标标签页.
 * @param url 资源地址; 省略表示主文档.
 * @param offset 起点字符下标.
 * @param limit 最多返回多少字符.
 * @returns 内容结果.
 */
export async function readResourceContent(
  tabId: number,
  url: string | undefined,
  offset: number,
  limit: number,
): Promise<ResourceContentResult> {
  const result = await withDebugger(tabId, async () => {
    const { frame, resources } = await readResourceTree(tabId)
    const target = url === undefined || url === '' ? frame.url : url
    if (target === '') {
      throw new PageError('internal', '主框架没有可用的地址, 无法读取原始 HTML. 这个标签页可能还没加载出文档.')
    }
    const known = resources.find(item => item.url === target)
    if (url !== undefined && url !== '' && known === undefined) {
      // 只在用户显式指定 url 时严格校验: 主文档的 url 可能因为服务端重定向而不在清单里.
      throw new PageError(
        'bad-argument',
        `资源清单里没有 ${target}. 请先用 browser_inspect target:"resources" 看有哪些地址, `
        + '再用返回的 url 逐个读取.',
      )
    }
    const raw = await send<CdpResourceContent>(tabId, 'Page.getResourceContent', { frameId: frame.id, url: target })
    return { target, mimeType: known?.mimeType ?? '', content: decodeResourceContent(raw.content, raw.base64Encoded) }
  })
  const sliced = sliceContent(result.content, offset, limit)
  const note = sliced.truncated
    ? `还有 ${String(sliced.total - sliced.offset - sliced.length)} 字符未返回; 用 offset: ${String(sliced.offset + sliced.length)} 继续读.`
    : '已返回全部内容.'
  return {
    url: result.target,
    mimeType: result.mimeType,
    content: sliced.slice,
    total: sliced.total,
    offset: sliced.offset,
    length: sliced.length,
    truncated: sliced.truncated,
    note,
  }
}
