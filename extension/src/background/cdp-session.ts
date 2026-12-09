/**
 * CDP 会话: 全局唯一的 `chrome.debugger` attachment.
 *
 * 会话由模型显式建立与拆除 (`browser_attach` / `browser_detach`), 这是本插件里唯一一种
 * "持有型"资源: 它不自己开, 也不自己关. 这样做的理由是整个 CDP 能力 (资源读取, console
 * 抓取, 以及将来的 network) 共享同一个 attachment, 谁在什么时候持有它必须有一个明确的
 * 负责人, 否则会出现两个功能互相把对方的连接拆掉的情况.
 *
 * 副作用由 user 兜底而不是代码兜底: attach 之后浏览器顶部有"已开始调试此浏览器"提示条,
 * user 点掉它就会强制 detach (`canceled_by_user`), 所以忘记 detach 不会永久占住调试器.
 * 这里只做一件事 —— 把强制 detach 如实报告给上层, 不静默吞掉.
 *
 * 状态持久化在 `chrome.storage.session`: MV3 service worker 可能被随时回收, 重启后从
 * storage 读回会话并用一条最便宜的命令探活, 探活失败就当会话已消失.
 */

import { PageError } from './errors.js'

/** storage.session 里的键名. */
const STORAGE_KEY = 'cdpSession'

/** 强制 detach 的回调: 参数是原因与当时的标签页 (可能已经关掉). */
type ForcedDetachHandler = (reason: string, tabId: number | null) => void

/** 持久化的会话状态. */
interface SessionState {
  /** attachment 挂在哪个标签页上. */
  tabId: number
  /** 建立时间 (epoch 毫秒), 仅用于展示. */
  attachedAt: number
}

/** 模块级会话; null 表示当前没有会话. */
let session: SessionState | null = null
/** 是否已经从 storage 读过一次 (包括"什么都没有"的结果). */
let loaded = false
/** 我们主动 detach 时置位, 防止 onDetach 把主动拆除误报成强制中断. */
let intentionalDetach = false
/** 串行化 storage 写入, 避免并发写互相覆盖. */
let persistChain: Promise<void> = Promise.resolve()
/** 强制 detach 的上报入口; 由 console 在启动时注册. */
let forcedDetachHandler: ForcedDetachHandler | null = null

/**
 * 注册强制 detach 的回调.
 *
 * @param handler 回调; 收到 Chrome 单方面断开时调用.
 */
export function setForcedDetachHandler(handler: ForcedDetachHandler): void {
  forcedDetachHandler = handler
}

function persist(): Promise<void> {
  const chain = persistChain.then(async () => {
    if (session === null) await chrome.storage.session.remove(STORAGE_KEY)
    else await chrome.storage.session.set({ [STORAGE_KEY]: session })
  })
  // 写失败不该打断主流程: 内存里的状态仍然可用, 只是 SW 重启后认不出来.
  persistChain = chain.catch(() => undefined)
  return chain
}

/**
 * 把 Chrome 给的 detach 原因翻成给模型看的话.
 *
 * @param reason CDP 的 detached 原因字符串.
 * @returns 可读说明.
 */
export function describeDetachReason(reason: string): string {
  switch (reason) {
    case 'canceled_by_user': return 'user 点掉了"已开始调试此浏览器"提示条'
    case 'target_closed': return '目标标签页已关闭'
    case 'browser_forced': return '浏览器强制分离了调试器'
    case 'injection_failed': return '调试器注入失败'
    case 'permission_denied': return '调试权限被拒绝'
    default: return `浏览器分离了调试器 (${reason})`
  }
}

/**
 * 当前会话.
 *
 * @returns 会话; 没有时为 null. 调用前应先 restoreSession.
 */
export function currentSession(): SessionState | null {
  return session
}

/**
 * 取当前会话, 没有就抛出可自我纠正的错误.
 *
 * 所有需要 CDP 的方法都从这里进入: 它们不自己 attach, 只检查会话是否已经存在. 这样一来
 * "谁持有调试器"永远只有一个答案, 不会出现隐式建立的连接.
 *
 * @returns 会话.
 * @throws PageError 没有会话时.
 */
export function requireSession(): SessionState {
  if (session === null) {
    throw new PageError(
      'no-session',
      '当前没有 CDP 会话. 这个能力需要调试器连接, 请先调用 browser_attach 建立会话, '
      + '用完再调用 browser_detach 拆除. 浏览器顶部会因此出现"已开始调试此浏览器"提示条.',
    )
  }
  return session
}

/**
 * 从 storage.session 恢复会话 (幂等).
 *
 * SW 重启后状态还在, 但 attachment 可能已经丢了 (onDetach 在 SW 死亡期间发生过), 所以用
 * 一条最便宜的命令探活. 探活失败就丢弃会话, 不谎报"还在".
 */
export async function restoreSession(): Promise<void> {
  if (loaded) return
  loaded = true
  try {
    const stored = await chrome.storage.session.get(STORAGE_KEY)
    session = (stored[STORAGE_KEY] as SessionState | undefined) ?? null
  } catch {
    session = null
  }
  if (session === null) return
  try {
    await chrome.debugger.sendCommand({ tabId: session.tabId }, 'Runtime.evaluate', { expression: '1' })
  } catch {
    session = null
    void persist()
  }
}

/** 把 attach 失败的原因翻成给模型的说明; 每条都带可自我纠正的下一步. */
function describeAttachFailure(tabId: number, error: unknown): PageError {
  const message = error instanceof Error ? error.message : String(error)
  // user 开着 F12 时是这条: 同一时刻只允许一个调试器.
  if (/already attached/i.test(message)) {
    return new PageError(
      'injection-blocked',
      `无法对标签页 ${String(tabId)} 建立 CDP 会话: 已经有调试器连着它 (通常是 user 开着 DevTools). `
      + '同一时刻只允许一个调试器, 请让 user 关闭 F12 后重试.',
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
 * 在指定标签页上建立会话.
 *
 * 已经是同一个标签页时直接复用, 不重复 attach; 在别的标签页上时先拆旧的再建新的.
 *
 * @param tabId 目标标签页.
 * @returns 会话与说明.
 */
export async function attachSession(tabId: number): Promise<{ session: SessionState, reused: boolean }> {
  await restoreSession()
  if (session !== null && session.tabId === tabId) {
    return { session, reused: true }
  }
  if (session !== null) await detachSession()
  try {
    await chrome.debugger.attach({ tabId }, '1.3')
  } catch (error) {
    throw describeAttachFailure(tabId, error)
  }
  session = { tabId, attachedAt: Date.now() }
  void persist()
  return { session, reused: false }
}

/**
 * 拆掉当前会话.
 *
 * @returns 之前是否有会话.
 */
export async function detachSession(): Promise<boolean> {
  await restoreSession()
  if (session === null) return false
  const tabId = session.tabId
  session = null
  void persist()
  intentionalDetach = true
  try {
    await chrome.debugger.detach({ tabId })
  } catch {
    // 已经分离 (user 先点掉了提示条, 或标签页早被关掉) 不算失败.
    intentionalDetach = false
  }
  return true
}

/**
 * 绑定目标换成别的标签页时同步会话.
 *
 * 会话指向旧标签页会带来一个很难自查的错误: 模型以为读的是当前页面, 实际读的是另一个.
 * 所以换绑定就拆会话, 让"要看新页面的资源"变成一次显式的重新 attach.
 *
 * @param tabId 新的绑定标签页.
 * @returns 是否因此拆掉了一个指向别处的会话.
 */
export async function detachIfOtherTab(tabId: number): Promise<boolean> {
  await restoreSession()
  if (session === null || session.tabId === tabId) return false
  await detachSession()
  return true
}

/**
 * 注册 debugger 的 onDetach 监听.
 *
 * 只处理 Chrome 单方面的断开: 目标关闭, user 点掉提示条, 浏览器强制分离. 我们自己调
 * `chrome.debugger.detach` 时也会触发这个事件, 那时用 intentionalDetach 标记跳过.
 */
export function installSessionListeners(): void {
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (intentionalDetach) {
      intentionalDetach = false
      return
    }
    const tabId = typeof source.tabId === 'number' ? source.tabId : null
    if (session !== null && tabId !== null && session.tabId !== tabId) return
    session = null
    void persist()
    forcedDetachHandler?.(describeDetachReason(String(reason)), tabId)
  })
}
