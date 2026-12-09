/**
 * CDP 会话.
 *
 * 这一层管的是全局唯一那个 `chrome.debugger` attachment: 谁建立它, 谁拆掉它, 以及 Chrome
 * 单方面断开时怎么上报. 它本身没有 UI, 所以只能靠 chrome 桩驱动, 断言落在"到底调了几次
 * attach/detach"和"状态最后是什么"上 —— 这两点是它存在的全部意义, 漏了任何一个都会让
 * 上层功能 (资源读取, console) 建立在错误的假设上.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

/** 一次 chrome 桩的句柄. */
interface Stub {
  listeners: { detach: Function[] }
  calls: { attach: [number, string][], detach: number[], commands: [number, string][] }
  store: Map<string, unknown>
}

let stub: Stub
/** attach 抛错时模拟"调试器已被占用"之类的情况. */
let attachFailure: Error | undefined
/** sendCommand 抛错时模拟会话已经丢失. */
let sendCommandFailure: Error | undefined

function installChromeStub(): void {
  const listeners = { detach: [] as Function[] }
  const calls = { attach: [] as [number, string][], detach: [] as number[], commands: [] as [number, string][] }
  const store = new Map<string, unknown>()
  ;(globalThis as unknown as Record<string, unknown>)['chrome'] = {
    debugger: {
      attach: async (target: { tabId: number }, version: string) => {
        if (attachFailure !== undefined) throw attachFailure
        calls.attach.push([target.tabId, version])
      },
      detach: async (target: { tabId: number }) => { calls.detach.push(target.tabId) },
      sendCommand: async (target: { tabId: number }, method: string) => {
        if (sendCommandFailure !== undefined) throw sendCommandFailure
        calls.commands.push([target.tabId, method])
        return {}
      },
      onDetach: { addListener: (fn: Function) => { listeners.detach.push(fn) } },
    },
    storage: {
      session: {
        get: async (key: string) => (store.has(key) ? { [key]: store.get(key) } : {}),
        set: async (items: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(items)) store.set(key, value)
        },
        remove: async (key: string) => { store.delete(key) },
      },
    },
  }
  stub = { listeners, calls, store }
}

async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
}

/** 加载全新的 cdp-session 模块实例 (模块级状态归零). */
async function freshModule() {
  vi.resetModules()
  stub.listeners.detach.length = 0
  const module = await import('../extension/src/background/cdp-session.ts')
  module.installSessionListeners()
  await module.restoreSession()
  return module
}

beforeEach(() => {
  attachFailure = undefined
  sendCommandFailure = undefined
  installChromeStub()
})

describe('建立与拆除', () => {
  it('attach 建立会话并记录标签页', async () => {
    const session = await freshModule()
    const { session: state, reused } = await session.attachSession(7)
    expect(state.tabId).toBe(7)
    expect(reused).toBe(false)
    expect(stub.calls.attach).toEqual([[7, '1.3']])
    expect(session.currentSession()?.tabId).toBe(7)
  })

  it('同一标签页重复 attach 直接复用, 不再连一次', async () => {
    const session = await freshModule()
    await session.attachSession(7)
    const second = await session.attachSession(7)
    expect(second.reused).toBe(true)
    expect(stub.calls.attach).toHaveLength(1)
  })

  it('换到别的标签页时先拆旧的再建新的', async () => {
    const session = await freshModule()
    await session.attachSession(7)
    await session.attachSession(9)
    expect(stub.calls.detach).toEqual([7])
    expect(stub.calls.attach).toEqual([[7, '1.3'], [9, '1.3']])
    expect(session.currentSession()?.tabId).toBe(9)
  })

  it('detach 真的分离并清空状态', async () => {
    const session = await freshModule()
    await session.attachSession(7)
    expect(await session.detachSession()).toBe(true)
    expect(stub.calls.detach).toEqual([7])
    expect(session.currentSession()).toBeNull()
  })

  it('本来没有会话时 detach 是无害的空操作', async () => {
    const session = await freshModule()
    expect(await session.detachSession()).toBe(false)
    expect(stub.calls.detach).toEqual([])
  })

  it('主动 detach 触发的 onDetach 不算强制中断', async () => {
    const session = await freshModule()
    const forced: string[] = []
    session.setForcedDetachHandler((reason: string) => { forced.push(reason) })
    await session.attachSession(7)
    await session.detachSession()
    // 浏览器在 detach 之后会派发 onDetach; 这里手动模拟.
    for (const listener of stub.listeners.detach) listener({ tabId: 7 }, 'canceled_by_user')
    await flush()
    expect(forced).toEqual([])
  })
})

describe('前置条件', () => {
  it('没有会话时 requireSession 报错并指向 browser_attach', async () => {
    const session = await freshModule()
    expect(() => session.requireSession()).toThrow(/browser_attach/u)
  })

  it('attach 失败时不留半截状态, 错误说明是调试器被占用', async () => {
    const session = await freshModule()
    attachFailure = new Error('Another debugger is already attached to the tab')
    await expect(session.attachSession(7)).rejects.toThrow(/DevTools/u)
    expect(session.currentSession()).toBeNull()
  })

  it('内部页面 attach 失败的说法不一样', async () => {
    const session = await freshModule()
    attachFailure = new Error('Cannot attach to this target')
    await expect(session.attachSession(7)).rejects.toThrow(/内部页面/u)
  })
})

describe('换绑定标签页', () => {
  it('会话在别的标签页上时拆掉', async () => {
    const session = await freshModule()
    await session.attachSession(7)
    expect(await session.detachIfOtherTab(9)).toBe(true)
    expect(session.currentSession()).toBeNull()
    expect(stub.calls.detach).toEqual([7])
  })

  it('会话就在这个标签页上时保留', async () => {
    const session = await freshModule()
    await session.attachSession(7)
    expect(await session.detachIfOtherTab(7)).toBe(false)
    expect(session.currentSession()?.tabId).toBe(7)
    expect(stub.calls.detach).toEqual([])
  })
})

describe('强制断开', () => {
  it('user 点掉提示条时清空会话并上报原因', async () => {
    const session = await freshModule()
    const forced: string[] = []
    session.setForcedDetachHandler((reason: string) => { forced.push(reason) })
    await session.attachSession(7)
    for (const listener of stub.listeners.detach) listener({ tabId: 7 }, 'canceled_by_user')
    await flush()
    expect(session.currentSession()).toBeNull()
    expect(forced).toHaveLength(1)
    expect(forced[0]).toContain('提示条')
  })
})

describe('SW 重启恢复', () => {
  it('会话仍在时恢复成功', async () => {
    const first = await freshModule()
    await first.attachSession(7)
    const second = await freshModule()
    expect(second.currentSession()?.tabId).toBe(7)
  })

  it('探活失败时丢弃会话, 不谎报还在', async () => {
    const first = await freshModule()
    await first.attachSession(7)
    sendCommandFailure = new Error('Not attached to the target')
    const second = await freshModule()
    expect(second.currentSession()).toBeNull()
  })

  it('没有持久化状态时恢复是空操作', async () => {
    const session = await freshModule()
    expect(session.currentSession()).toBeNull()
    expect(stub.calls.commands).toEqual([])
  })
})
