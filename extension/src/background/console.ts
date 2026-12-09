/**
 * console 抓取: 在已建立的 CDP 会话上开启 `Runtime` domain 收事件.
 *
 * 抓取是**显式开关的**: start 时 `Runtime.enable`, stop 时 `Runtime.disable`. 只开
 * `Runtime` domain 收 `consoleAPICalled` 与 `exceptionThrown`, 绝不碰 `Debugger`
 * domain —— 后者会让页面里的反调试代码 (`debugger;` 语句) 真的暂停执行.
 *
 * 这里不 attach 也不 detach: attachment 由 `browser_attach` / `browser_detach` 显式管理
 * (见 cdp-session.ts), 本模块只要求会话已经存在. 这样 console 与资源读取共享同一个连接,
 * 不存在谁把谁的连接拆掉的问题.
 *
 * 会话被 Chrome 单方面断开时 (user 点掉提示条, 标签页关闭, 浏览器强制分离), cdp-session 会
 * 通过 setForcedDetachHandler 通知到这里, 抓取被标记为中断而不是静默丢数据.
 *
 * 状态持久化在 `chrome.storage.session`: MV3 service worker 可能被随时回收, 重启后从
 * storage 恢复缓冲与抓取状态; 缓冲里的条目不会因为 SW 重启而丢失. 浏览器重启才会真正清空.
 */

import type { ConsoleEntry, ConsoleReadResult } from '../../../shared/methods.js'
import { MAX_CONSOLE_READ_WAIT_MS } from '../../../shared/protocol.js'
import { currentSession, requireSession, setForcedDetachHandler } from './cdp-session.js'
import { PageError } from './errors.js'

/** 环形缓冲上限; 超过就淘汰最旧的条目, 防止高噪声页面撑爆内存与 storage. */
const MAX_ENTRIES = 1000

/** 单条条目的文本上限; 单条超长的输出 (如大对象 dump) 截断而不是撑爆整个缓冲. */
const MAX_ENTRY_CHARS = 2000

/** read 长轮询的检查间隔. */
const READ_POLL_INTERVAL_MS = 200

/** storage.session 里的键名. */
const STORAGE_KEY = 'consoleCapture'

// ---------------------------------------------------------------------------
// CDP 类型: 只声明用到的字段.
// ---------------------------------------------------------------------------

/** CDP `Runtime.RemoteObject` 的子集. */
export interface CdpRemoteObject {
  type: string
  value?: unknown
  description?: string
  unserializableValue?: string
  preview?: {
    type: string
    description?: string
    overflow?: boolean
    properties?: { name: string, type?: string, value?: string, subtype?: string }[]
  }
}

/** CDP 调用栈帧的子集; 0 基行号. */
export interface CdpStackFrame {
  url?: string
  lineNumber?: number
  columnNumber?: number
}

/** CDP `Runtime.consoleAPICalled` 的 params 子集. */
export interface CdpConsoleApiCalled {
  type: string
  args: CdpRemoteObject[]
  stackTrace?: CdpStackFrame[]
  timestamp?: number
}

/** CDP `Runtime.exceptionThrown` 的 params 子集. */
export interface CdpExceptionThrown {
  timestamp?: number
  exceptionDetails?: {
    text?: string
    url?: string
    lineNumber?: number
    columnNumber?: number
    exception?: { description?: string, value?: unknown }
  }
}

// ---------------------------------------------------------------------------
// 纯函数: CDP 事件到条目的映射 (无 chrome 依赖, 可直接测试).
// ---------------------------------------------------------------------------

/**
 * 把一个 RemoteObject 转成可读文本.
 *
 * 优先 `preview` (对象/数组的摘要, DevTools 折叠面板里那份), 其次原始 `value`,
 * 再 `description` (函数/类/复杂对象), 最后 `unserializableValue`. 字符串值带引号,
 * 与浏览器 console 的展示习惯一致.
 *
 * @param obj CDP RemoteObject.
 * @returns 可读文本.
 */
export function formatRemoteObject(obj: CdpRemoteObject): string {
  const preview = obj.preview
  if (preview !== undefined) {
    const items = (preview.properties ?? [])
      .map(property => `${property.name}: ${property.value ?? formatRemoteObjectEmpty(property)}`)
    const body = items.join(', ') + (preview.overflow === true ? ', …' : '')
    const open = preview.type === 'array' ? '[' : '{'
    const close = preview.type === 'array' ? ']' : '}'
    return `${open}${body}${close}`
  }
  if (obj.type === 'string') return JSON.stringify(obj.value)
  if (obj.value !== undefined) return String(obj.value)
  if (obj.unserializableValue !== undefined) return obj.unserializableValue
  if (obj.description !== undefined) return obj.description
  return `[${obj.type}]`
}

/** preview 属性缺 value 字段时的兜底 (嵌套对象被截断时只有 type/subtype). */
function formatRemoteObjectEmpty(property: { type?: string, subtype?: string }): string {
  if (property.subtype !== undefined) return `<${property.subtype}>`
  if (property.type !== undefined) return `<${property.type}>`
  return '<…>'
}

/**
 * 把一次 console API 调用映射成条目.
 *
 * @param seq 会话内序号.
 * @param params CDP params.
 * @returns 条目.
 */
export function mapConsoleApiCalled(seq: number, params: CdpConsoleApiCalled): ConsoleEntry {
  const frame = params.stackTrace?.[0]
  const text = truncateText((params.args ?? []).map(formatRemoteObject).join(' '))
  return {
    seq,
    level: levelOfType(params.type),
    type: params.type,
    text,
    url: frame?.url ? frame.url : null,
    line: typeof frame?.lineNumber === 'number' ? frame.lineNumber + 1 : null,
    timestamp: params.timestamp ?? Date.now(),
  }
}

/**
 * 把一次未捕获异常映射成条目.
 *
 * @param seq 会话内序号.
 * @param params CDP params.
 * @returns 条目.
 */
export function mapExceptionThrown(seq: number, params: CdpExceptionThrown): ConsoleEntry {
  const details = params.exceptionDetails ?? {}
  const text = details.exception?.description
    ?? (details.exception?.value !== undefined ? String(details.exception.value) : (details.text ?? 'Unknown error'))
  return {
    seq,
    level: 'error',
    type: 'exception',
    text: truncateText(text),
    url: details.url ? details.url : null,
    line: typeof details.lineNumber === 'number' ? details.lineNumber + 1 : null,
    timestamp: params.timestamp ?? Date.now(),
  }
}

/** CDP 的 console API type 到归一化级别; assert 失败按错误算, 展示类命令归入 other. */
function levelOfType(type: string): ConsoleEntry['level'] {
  switch (type) {
    case 'log': return 'log'
    case 'info': return 'info'
    case 'warning': return 'warning'
    case 'error':
    case 'assert': return 'error'
    case 'debug': return 'debug'
    default: return 'other'
  }
}

function truncateText(text: string): string {
  return text.length > MAX_ENTRY_CHARS ? `${text.slice(0, MAX_ENTRY_CHARS)}…` : text
}

// ---------------------------------------------------------------------------
// 状态管理: 缓冲, 持久化, SW 重启恢复.
// ---------------------------------------------------------------------------

/** 持久化的抓取状态. */
interface CaptureState {
  /** 正在抓取的标签页; capturing 为 true 时必有值. */
  tabId: number | null
  capturing: boolean
  /** 最近发出的条目序号. */
  seq: number
  entries: ConsoleEntry[]
  interrupted: string | null
}

/** 模块级状态; 首次使用时从 storage.session 恢复. */
let state: CaptureState | null = null
/** ensureLoaded 是否已经执行过 (包括"storage 里什么都没有"的结果). */
let loaded = false
/** 串行化 storage 写入, 避免并发写互相覆盖. */
let persistChain: Promise<void> = Promise.resolve()

/**
 * 从 storage.session 恢复状态 (幂等).
 *
 * SW 重启后缓冲还在, 但会话可能已经没了 (onDetach 在 SW 死亡期间发生过). 这里不再自己探活,
 * 而是问 cdp-session 要当前会话: 会话没了就标记中断, 条目保留 —— 数据不丢, 只是不会再有新的.
 */
export async function restoreConsoleCapture(): Promise<void> {
  if (loaded) return
  loaded = true
  try {
    const stored = await chrome.storage.session.get(STORAGE_KEY)
    const restored = stored[STORAGE_KEY] as CaptureState | undefined
    state = restored ?? null
  } catch {
    state = null
  }
  if (state?.capturing !== true) return
  const session = currentSession()
  if (session === null || session.tabId !== state.tabId) {
    state.capturing = false
    state.interrupted ??= '扩展后台被重启, CDP 会话已丢失'
    void persistState()
  }
}

/** 当前是否在抓取; 供 hello 与状态查询使用 (先 restoreConsoleCapture). */
export function consoleCaptureStatus(): { tabId: number } | null {
  return state?.capturing === true && state.tabId !== null ? { tabId: state.tabId } : null
}

function persistState(): Promise<void> {
  const chain = persistChain.then(async () => {
    if (state === null) await chrome.storage.session.remove(STORAGE_KEY)
    else await chrome.storage.session.set({ [STORAGE_KEY]: state })
  })
  // 写失败不该打断主流程: storage 满了之类的情况下内存里的缓冲仍然可用, 只是 SW 重启后
  // 会丢. 这里吞掉异常并继续串行队列.
  persistChain = chain.catch(() => undefined)
  return chain
}

/** 追加条目并淘汰最旧; seq 由调用方维护在 state 上. */
function appendEntry(entry: ConsoleEntry): void {
  if (state === null) return
  state.seq = Math.max(state.seq, entry.seq)
  state.entries.push(entry)
  if (state.entries.length > MAX_ENTRIES) state.entries.splice(0, state.entries.length - MAX_ENTRIES)
  void persistState()
}

// ---------------------------------------------------------------------------
// chrome.debugger 事件.
// ---------------------------------------------------------------------------

/**
 * 注册 console 的事件监听; 由 index.ts 在 SW 启动时调用.
 *
 * 只监听 `onEvent` 收 console 输出. 会话被 Chrome 单方面断开的情况由 cdp-session 统一处理,
 * 它通过 setForcedDetachHandler 调到这里来标记中断 —— 两处都注册 onDetach 会让同一件事
 * 被解释两次.
 *
 * 单独成函数而不是模块顶层直接注册: 测试环境里 import 本模块时 chrome 还是桩, 顶层注册
 * 要么报错要么把测试桩的监听器路径搞乱; 显式安装让测试也能自由控制时机.
 */
export function installConsoleListeners(): void {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    void handleDebuggerEvent(source as { tabId?: number }, method, params)
  })
  // 会话被断开时把抓取标记为中断: 缓冲里的条目仍然可读, 但不会再有新的.
  setForcedDetachHandler((reason, tabId) => {
    void markInterrupted(reason, tabId)
  })
}

/** 会话断开后的收尾; 由 cdp-session 回调, 也会被 restoreConsoleCapture 走同样的判定. */
async function markInterrupted(reason: string, tabId: number | null): Promise<void> {
  if (!loaded) await restoreConsoleCapture()
  if (state === null || !state.capturing) return
  if (tabId !== null && state.tabId !== tabId) return
  state.capturing = false
  state.interrupted = reason
  void persistState()
}

async function handleDebuggerEvent(source: { tabId?: number }, method: string, params: unknown): Promise<void> {
  if (!loaded) await restoreConsoleCapture()
  if (state === null || !state.capturing || source.tabId !== state.tabId) return
  if (method === 'Runtime.consoleAPICalled') {
    appendEntry(mapConsoleApiCalled(state.seq + 1, params as CdpConsoleApiCalled))
    return
  }
  if (method === 'Runtime.exceptionThrown') {
    appendEntry(mapExceptionThrown(state.seq + 1, params as CdpExceptionThrown))
  }
}

// ---------------------------------------------------------------------------
// 协议方法.
// ---------------------------------------------------------------------------

/**
 * 开始抓取指定标签页的 console.
 *
 * @param tabId 目标标签页.
 * @returns 结果说明.
 * @throws PageError 没有 CDP 会话, 或 Runtime.enable 失败.
 */
export async function startCapture(tabId: number): Promise<{ tabId: number, note: string }> {
  await restoreConsoleCapture()
  // 会话必须已经由 browser_attach 建好, 而且必须正好挂在这个标签页上: 否则 Runtime.enable
  // 会把事件收在别的页面上, 而模型以为在观察当前页.
  const session = requireSession()
  if (session.tabId !== tabId) {
    throw new PageError(
      'no-session',
      `CDP 会话挂在标签页 ${String(session.tabId)} 上, 与当前绑定的 ${String(tabId)} 不一致. `
      + '请先 browser_detach 再对当前标签页 browser_attach.',
    )
  }
  // 抓取是全局单例: 换目标时旧的让位 (旧缓冲一并丢弃, 只保证新会话从零开始).
  if (state?.capturing === true && state.tabId !== null && state.tabId !== tabId) {
    state.capturing = false
  }
  if (state?.capturing === true && state.tabId === tabId) {
    state.entries = []
    state.interrupted = null
    // Runtime.enable 幂等, 重复调用无害.
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable')
    void persistState()
    return { tabId, note: '该标签页已经在抓取, 缓冲已清空, 从现在开始重新收集.' }
  }
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new PageError('internal', `开启 Runtime 域失败, 已放弃抓取: ${message}`)
  }
  state = { tabId, capturing: true, seq: 0, entries: [], interrupted: null }
  void persistState()
  return {
    tabId,
    note: '已开始抓取 console (只收集从现在开始的输出, 不含历史). '
      + '完成收集后请用 action:"stop" 结束; CDP 会话本身由 browser_detach 拆除.',
  }
}

/**
 * 读取自上次读取以来的条目 (drain), 可选长轮询等新条目.
 *
 * @param waitMs 缓冲为空时最多再等多久 (毫秒); 0 表示立即返回.
 * @returns 结果.
 * @throws PageError 从未开始过抓取时.
 */
export async function readEntries(waitMs: number): Promise<ConsoleReadResult> {
  await restoreConsoleCapture()
  if (state === null) {
    throw new PageError(
      'internal',
      '当前没有 console 抓取会话. 请先用 action:"start" 开始抓取, 再执行想观察的页面操作.',
    )
  }
  const deadline = Date.now() + waitMs
  while (state.entries.length === 0 && state.capturing && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, READ_POLL_INTERVAL_MS))
  }
  const entries = state.entries
  state.entries = []
  const capturing = state.capturing
  const interrupted = state.interrupted
  void persistState()
  const note = buildReadNote(entries.length, capturing, interrupted, waitMs)
  return { entries, capturing, interrupted, note }
}

function buildReadNote(count: number, capturing: boolean, interrupted: string | null, waitMs: number): string {
  const parts = [`返回 ${String(count)} 条`]
  if (capturing) {
    parts.push('抓取仍在进行')
    if (count === 0 && waitMs > 0) parts.push(`已等待 ${String(waitMs)}ms 仍没有新输出`)
    else if (count === 0) parts.push('期间没有新输出; 可以把操作再执行一遍后带上 wait_ms 重读, 或直接 stop 结束')
  } else if (interrupted !== null) {
    parts.push(`抓取已中断 (${interrupted}); 缓冲里的条目仍可读, 需要继续请重新 action:"start"`)
  } else {
    parts.push('抓取已停止')
  }
  return parts.join('; ')
}

/**
 * 停止抓取并返回最后一批条目.
 *
 * @returns 结果.
 */
export async function stopCapture(): Promise<ConsoleReadResult> {
  await restoreConsoleCapture()
  if (state === null) {
    return { entries: [], capturing: false, interrupted: null, note: '没有正在进行的 console 抓取.' }
  }
  // 只关 Runtime 域, 不拆会话: 那个连接可能还要给资源读取用, 而且由 browser_detach 负责.
  if (state.capturing && state.tabId !== null) {
    try {
      await chrome.debugger.sendCommand({ tabId: state.tabId }, 'Runtime.disable')
    } catch {
      // 会话已经没了属于正常情况, 下面照样把状态收干净.
    }
  }
  state.capturing = false
  state.interrupted = null
  const entries = state.entries
  state.entries = []
  void persistState()
  return { entries, capturing: false, interrupted: null, note: `已停止抓取, 返回最后 ${String(entries.length)} 条.` }
}
