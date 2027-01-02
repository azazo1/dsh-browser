/**
 * 浏览器运行时: 把配置, 安装状态, Chrome 启动, 桥连接串成一个可查询的整体.
 *
 * 会话所有权交给 `SessionResources` (来自 dsh 的实验性 browser-use 运行时包):
 * 它已经处理好了"每个活动会话一份资源, 会话释放时清理, 取消时不误伤别的会话"这些
 * 容易写错的细节.
 *
 * SessionResources 管理每个会话的队列, 独占权由可撤销的授权控制. 同一会话重新获得
 * 驱动权时使用新的取消信号, 旧授权排队中的操作不能借此恢复.
 *
 * 注意 close() **不关掉 Chrome**: 这是一个持久 profile, 用户可能还要继续在里面
 * 浏览. 会话结束只释放对它的驱动权.
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionResources } from '@deepseek-ai/dsh-experimental-browser-use-runtime'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { BridgeCallError, BridgeServer } from './bridge/server.js'
import { writeRendezvous } from './bridge/rendezvous.js'
import { launchChrome } from './chrome/launcher.js'
import { ChromeNotFoundError, locateChrome } from './chrome/locate.js'
import { assertUsableExtraArgs, resolvePaths } from './config.js'
import { browserNextSteps } from './hints.js'
import { evaluateSetup, hostParts } from './setup.js'
import { extensionLinkCounts } from '../shared/status.js'
import type { SetupStatus } from './setup.js'
import type { Config, ResolvedPaths } from './config.js'
import { inspectHost, installHost } from './native-host/install.js'
import type { HostInstallStatus } from './native-host/install.js'
import type { BrowserMethod, MethodArgs, MethodResult } from '../shared/methods.js'

/** 启动 Chrome 之后等待扩展连上桥的上限. */
const CONNECT_WAIT_MS = 12_000;

/**
 * 两次"启动用户日常 Chrome"之间至少隔多久.
 *
 * 启动日常 Chrome 时, 它已经在运行的情况下启动请求会被转交给已有实例, 并在那边新开一个窗口.
 * 扩展没连上时调用方可能反复重试, 那就会变成一串空窗口, 所以同一个失败原因下不重复启动.
 * 独立 profile 不受这条限制: 它的重试只是把请求交给已经开着的那份 profile.
 */
const DEFAULT_LAUNCH_COOLDOWN_MS = 60_000;

/** 刚启动过的浏览器在冷却期内, 最多再给连接重连这么久 (毫秒). */
const RECONNECT_WAIT_MS = 5_000;

/**
 * 启动浏览器之后, 连接要连续存在这么久才算就绪.
 *
 * Chrome 刚启动时扩展的 service worker 可能连上又断 (启动过程中被重启, host 随之退出再
 * 重连). 只等 connected 变 true 就发请求, 正好会撞上断开的那一下, 得到一个"扩展没连着"
 * 的错误, 而一秒后一切又正常. 实测就是这样: open -a 成功, 后续调用也能用, 只有第一次
 * browser_open 失败.
 */
const CONNECT_SETTLE_MS = 1_000;

/**
 * 判断"该用哪个浏览器"之前, 给正在进行的握手留的宽限.
 *
 * 配对校验通过之后才算 connected, 所以 socket 刚连上、hello 还在路上的那一瞬间状态是"未连接".
 * 不等一下就下结论, 会把一次正在成功的连接误判成"扩展没连上"而拒绝.
 */
const HANDSHAKE_GRACE_MS = 1_500;

/** 浏览器资源: 工具通过它驱动扩展. */
export interface BrowserResource {
  /** 调用扩展的一个方法. */
  call<M extends BrowserMethod>(
    method: M,
    args: MethodArgs<M>,
    signal: AbortSignal,
    options?: { timeoutMs?: number },
  ): Promise<MethodResult<M>>
}

/** 面向工具的完整状态快照. */
export interface BrowserStatus {
  /** Chrome 可执行文件路径与来源; 找不到时为 null. */
  chrome: { path: string, source: string } | null
  /** 定位失败原因. */
  chromeError: string | null
  /** 持久 profile 目录. */
  profileDir: string
  /** 数据根目录. */
  dataDir: string
  /** 连接组件的安装状态. */
  host: HostInstallStatus | null
  /** host 安装失败原因. */
  hostError: string | null
  /** 桥是否连上了扩展. */
  bridgeConnected: boolean
  /** 扩展清单版本. */
  extensionVersion: string | null
  /** 浏览器求值所需的开关是否已打开; null 表示扩展没连上, 状态未知. */
  userScriptsAvailable: boolean | null
  /** 是否允许 dsh 启动它自己那份独立 profile 的 Chrome. */
  launchStandaloneChromeProfile: boolean
  /** 扩展没连上时是否按需自动启动浏览器. */
  autoLaunchChrome: boolean
  /** 会话第一次要占用浏览器时是否征求用户同意; 关闭时静默取得. */
  askOnAcquire: boolean
  /** dsh 侧是否已经配置了配对令牌. */
  pairingConfigured: boolean
  /** 握手因配对失败被拒时的原因; null 表示没有发生过. */
  pairingError: string | null
  /** 当前持有浏览器驱动权的会话 id; null 表示没有会话占用. */
  holderId: string | null
  /** 扩展当前绑定的标签页. */
  boundTabId: number | null
  /** 桥层的最近一次异常. */
  bridgeError: string | null
  /** 本次运行实际使用的启动参数. */
  launchArgs: string[] | null
  /** 当前连接所属 Chrome 的 user-data-dir; 探测不到为 null. */
  peerUserDataDir: string | null
  /** 扩展是否正在抓取 console (chrome.debugger); 未在抓取为 null. */
  consoleCapturing: { tabId: number } | null
  /**
   * 此刻真正该做的事.
   *
   * 可能只是"再调用一次工具" (浏览器没启动), 也可能是"请用户去配置". 两种说反了都会让
   * 用户白折腾, 所以它由 src/hints.ts 统一生成, 工具与界面共用.
   */
  nextSteps: string[]
}

/**
 * 决定这次要用哪个浏览器.
 *
 * 四种结果而不是"启动/不启动"两态, 因为每种情况都要能说出下一步:
 *
 *   - `launch` + `standalone`: 用户打开了独立 profile 开关. 这是一份与日常 Chrome 隔离的环境,
 *     即使扩展已经在用户自己的浏览器里连着, 也不复用那个窗口 —— 打开这个开关就是选择另一份
 *     profile.
 *   - `reuse`: 没开独立 profile, 且扩展已经连着桥. 这时用的就是用户日常那个 Chrome.
 *   - `launch` + `default`: 没开独立 profile, 扩展没连上, 但允许按需自动启动. 起的是**用户日常
 *     那个 Chrome** (不带 --user-data-dir), 扩展装在那里, 所以它一起来就会自己连上.
 *   - `refuse`: 上面三条都不成立. 这时必须说清"下一步该做什么", 因为用户能做的事情与
 *     "什么都不做等重试"完全不同.
 *
 * @param input 判定输入.
 * @param input.bridgeConnected 扩展是否已连上桥.
 * @param input.launchStandaloneChromeProfile 是否启动 dsh 自带的独立 profile Chrome.
 * @param input.autoLaunchChrome 扩展没连上时是否按需自动启动浏览器.
 * @returns 决策结果.
 */
export function launchDecision(input: {
  bridgeConnected: boolean
  launchStandaloneChromeProfile: boolean
  autoLaunchChrome: boolean
}):
  { kind: 'reuse' } | { kind: 'launch', profile: 'standalone' | 'default' } | { kind: 'refuse', reason: string } {
  // 独立 profile 优先: 这个开关的语义就是"不要用用户日常那个 Chrome".
  if (input.launchStandaloneChromeProfile) return { kind: 'launch', profile: 'standalone' }
  if (input.bridgeConnected) return { kind: 'reuse' }
  if (input.autoLaunchChrome) return { kind: 'launch', profile: 'default' }
  return {
    kind: 'refuse',
    reason: '扩展还没有连上来, 而本插件被配置为不自行启动 Chrome (launchStandaloneChromeProfile 与 autoLaunchChrome 都未打开). '
      + '这通常意味着需要用户打开他自己的那个 Chrome —— 扩展装在哪个 Chrome 里, 就打开哪个, '
      + '并确认它在 chrome://extensions 里是启用状态; 扩展连上来之后重试即可. '
      + '如果本来就打算让 dsh 在用之前自动把浏览器拉起来, 请打开配置里的 autoLaunchChrome; '
      + '如果打算让 dsh 用它自己那份独立 profile 的 Chrome, 请打开 launchStandaloneChromeProfile, '
      + '注意那份 profile 需要用户单独加载一次扩展, 否则同样连不上.',
  }
}

/**
 * 等一小段时间, 取消时提前结束.
 *
 * @param ms 毫秒.
 * @param signal 取消信号.
 * @returns 时间到或取消时 resolve.
 */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

/** 浏览器没有按预期就绪时抛出. */
export class BrowserUnavailableError extends Error {
  /**
   * @param message 面向模型的中文说明, 必须包含可执行的下一步.
   */
  constructor(message: string) {
    super(message)
    this.name = 'BrowserUnavailableError'
  }
}

/**
 * 把桥层的调用错误翻成给模型看的说明.
 *
 * 各分支只补"扩展侧说不出来"的那部分: 扩展知道发生了什么, 但不知道调用方该怎么纠正,
 * 所以这里加的是下一步动作. 扩展侧已经说过的原因不重复 —— 早先 injection-blocked
 * 分支把"内部页面不能操作"说了两遍 (扩展的 blockedReason 里已经讲过), 读起来像两句
 * 同一句话, 也没有多出任何信息.
 */
export function describeBridgeError(error: unknown): string {
  const bridgeError = error as Partial<BridgeCallError>
  const detail = bridgeError.message ?? ''
  if (typeof bridgeError.code === 'string') {
    switch (bridgeError.code) {
      case 'no-binding':
        return '扩展没有连着 dsh. 请确认扩展已安装并在 chrome://extensions 中是启用状态, 然后点它的图标查看连接状态; 若显示未连接, 请到本插件的配置页点「安装连接组件」.'
      case 'stale-target':
        return `${detail} 请重新调用 browser_snapshot 获取最新结构后再操作.`
      case 'unknown-element':
        return `${detail} 编号来自最近一次 browser_snapshot, 请重新取快照确认编号.`
      case 'injection-blocked':
        // 扩展已经说明了是哪种页面以及为什么, 这里不再复述原因.
        return detail
      case 'pairing-rejected':
        // 原因 (为什么被拒, 该怎么改) 全在 detail 里, 原样透出即可.
        return detail === '' ? String(error) : detail
      case 'timeout':
        return `${detail} 页面可能还在加载; 稍后重试或先用 browser_wait 等待特定文本.`
      default:
        return detail === '' ? String(error) : detail
    }
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * 造一份浏览器资源.
 *
 * 资源是"能驱动浏览器"的凭据, 所以它的每一次调用都要重新确认持有者仍然被授予 —— 授权可能
 * 在资源还活着的时候被转给别的会话, 那时旧资源必须立刻失效, 而不是继续替旧会话操作页面.
 *
 * 单独抽成函数是为了让这条守卫可以被直接测试: 否则它只存在于 `openResource` 内部, 而要让
 * `openResource` 跑通就得准备好真的 native messaging 清单, 测试会很脆.
 *
 * @param input 构造输入.
 * @param input.bridge 桥.
 * @param input.assertGranted 确认持有者仍被授予; 不满足时抛错.
 * @param input.recover 连接在"判定可用"之后、真正发送之前断掉时的恢复入口; 省略则不重试.
 * @param input.onClose 资源被释放时的回调.
 * @returns 资源与其释放入口.
 */
export function makeResource(input: {
  bridge: BridgeServer
  assertGranted: () => void
  recover?: () => Promise<void>
  onClose: () => void
}): { value: BrowserResource, close: () => Promise<void> } {
  /**
   * 发一帧给扩展.
   *
   * 单独抽出来, 是为了让"首次发送"与"恢复之后的发送"用完全相同的参数 —— 重试不能悄悄
   * 丢掉超时设置.
   */
  const send = async <M extends BrowserMethod>(
    method: M,
    args: MethodArgs<M>,
    callSignal: AbortSignal,
    options: { timeoutMs?: number } | undefined,
  ): Promise<MethodResult<M>> => input.bridge.call(method, args, {
    signal: callSignal,
    ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })

  return {
    value: {
      // 标成 async 是有意的: 这样"未授予"会变成 rejected promise, 而不是同步抛出. 声明上
      // 返回的就是 Promise, 调用方 (通常写 `await resource.call(...)`) 两边都能接住, 但
      // 让失败走 promise 通道更符合这个签名, 也不会在 `expect(...)` 一类只接 promise 的
      // 写法里变成意外抛错.
      call: async (method, args, callSignal, options) => {
        input.assertGranted()
        try {
          return await send(method, args, callSignal, options)
        } catch (error) {
          // no-binding 的含义是"这一帧根本没发出去", 所以重试不会造成重复操作. 它也正是
          // "决定复用现有连接"与"真正发送"之间连接断掉时的表现 —— 这时重新走一遍选浏览器/
          // 启动/等待, 再把请求原样发一次, 而不是把一句"扩展没连着 dsh"丢给调用方.
          if (input.recover === undefined || (error as Partial<BridgeCallError>).code !== 'no-binding') throw error
          await input.recover()
          input.assertGranted()
          return await send(method, args, callSignal, options)
        }
      },
    },
    close: async () => { input.onClose() },
  }
}

/**
 * 浏览器运行时.
 */
export class BrowserRuntime {
  private readonly resources: SessionResources<BrowserResource>
  /**
   * 当前被授予浏览器驱动权的会话.
   *
   * 只有一个会话能持有它, 这是硬约束: 分发给扩展的 profile 只有一个, 扩展内部也只维持
   * 一个"当前绑定标签页", 两个会话同时驱动会互相踩.
   *
   * 授予的转移**必须经过用户审批** (见 src/index.ts 里的 tools/pre-execute 钩子), 所以
   * 这里只负责记住状态, 不自己做仲裁.
   */
  private granted: Agent | null = null
  /** 最近获用户同意的会话. 主动释放保留授权, 换手或会话结束时清除. */
  private approved: Agent | null = null

  private lease = new AbortController()
  private unwatch: (() => Promise<void>) | undefined
  private disposed = false
  private launchArgs: string[] | null = null
  private lastLaunchError: string | null = null
  private opening: Promise<void> | null = null
  private installing: Promise<HostInstallStatus> | undefined
  /** 上一次启动用户日常 Chrome 的时间; 用于避免同一失败原因下反复开窗口. */
  private lastDefaultLaunchAt: number | null = null

  /**
   * @param ctx 插件上下文.
   * @param config 插件配置.
   * @param bridge 桥服务.
   * @param storedPairingToken 已配对令牌的读取口; 生产路径由 apply 传入令牌文件的缓存.
   *   缺省读配置字段, 仅供测试兜底 —— 生产里那个字段保存后总是空串.
   */
  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
    private readonly bridge: BridgeServer,
    private readonly storedPairingToken: () => string = () => this.config.pairingToken.get(),
  ) {
    this.resources = new SessionResources<BrowserResource>(ctx, {
      label: 'dsh-browser',
      // 刻意关掉库自带的独占: 它只认"先到先得", 一旦某个会话取得就不再让出, 也就没法
      // 把浏览器交给另一个会话. 换手由下面这层"授予"来仲裁 —— 授予的转移必须经过用户
      // 审批, 而不是库里的先到先得.
      exclusive: false,
      open: async (agent, signal) => this.openResource(agent, signal),
    })
    ctx.effect(() => async () => {
      this.disposed = true
      this.revoke()
      await this.resources.dispose()
    }, 'dsh-browser: session resources')
  }

  /** 当前解析出的路径. */
  get paths(): ResolvedPaths {
    return resolvePaths(this.config)
  }

  /** 扩展当前绑定的标签页 id; 未绑定时为 null. */
  get boundTabId(): number | null {
    return this.bridge.connectionState.boundTabId
  }

  /**
   * 在一个会话上串行执行一次浏览器操作.
   *
   * @param agent 发起调用的会话.
   * @param signal 取消信号.
   * @param operation 操作体.
   * @returns 操作结果.
   */
  async run<R>(
    agent: Agent,
    signal: AbortSignal,
    operation: (resource: BrowserResource) => Promise<R>,
    options: { requireOpen?: boolean } = {},
  ): Promise<R> {
    // 只有被授予的会话能驱动浏览器. 授予不会在这里自动发生 —— 它必须由审批钩子完成,
    // 否则就成了"静默取得", 而用户要的恰恰是"每次换手都让用户决定".
    if (this.granted !== agent) throw this.notGrantedError()
    // 只有 browser_open 允许"把浏览器打开". 其它工具断连时只报错, 不碰窗口 —— 否则任何一次
    // 读标签页都可能把 Chrome 拉到前台, 打断用户正在做的事.
    if (options.requireOpen !== true && !this.connected()) {
      throw new BrowserUnavailableError(
        '浏览器还没有连上 (可能没启动, 或窗口都关掉了). 调用 browser_open 或 browser_acquire 会打开它; '
        + '只有这两个工具会打开或前置浏览器窗口, 其它工具都不会.',
      )
    }
    const lease = this.lease.signal
    return this.resources.run(agent, AbortSignal.any([lease, signal]), async (resource, active) => {
      // 每次显式获取都要重新确认连接. 资源队列可能比连接活得更久.
      if (options.requireOpen === true) {
        await this.assertHostReady()
        active.throwIfAborted()
        await this.ensureBrowser(active)
      }
      active.throwIfAborted()
      return operation({
        call: async (method, args, callSignal, opts) => {
          active.throwIfAborted()
          return resource.call(method, args, AbortSignal.any([active, callSignal]), opts)
        },
      })
    })
  }

  /**
   * 只读操作: 不需要驱动权, 直接经由桥读取浏览器状态.
   *
   * 只读工具 (`browser_tabs`) 不改变浏览器状态, 也不占用驱动权, 所以既不该弹审批, 也不该
   * 被"别的会话正持有"挡住. 但连接是硬前提: 没连上时直接报错, 不在这里启动浏览器.
   *
   * @param signal 取消信号.
   * @param operation 操作体.
   * @returns 操作结果.
   */
  async runReadOnly<R>(signal: AbortSignal, operation: (resource: BrowserResource) => Promise<R>): Promise<R> {
    if (!this.connected()) {
      throw new BrowserUnavailableError(
        '浏览器还没有连上 (可能没启动, 或窗口都关掉了). 调用 browser_open 或 browser_acquire 会把它启动起来; '
        + '只读工具自身不会打开或前置浏览器窗口.',
      )
    }
    const resource: BrowserResource = {
      call: async (method, args, callSignal, options) => this.bridge.call(method, args, {
        signal: callSignal,
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      }),
    }
    return operation(resource)
  }

  /**
   * 生成"这个会话还没有驱动权"的错误.
   *
   * 提示显式取权的入口, 不假定取回时一定需要审批.
   *
   * @returns 错误实例.
   */
  private notGrantedError(): Error {
    const state = this.granted === null ? '本会话还没有取得浏览器' : `浏览器现在归会话 ${this.granted.id} 使用`
    return new BrowserUnavailableError(`${state}. 请调用 browser_acquire 或 browser_open 申请驱动权.`)
  }

  /** 当前被授予驱动权的会话 id; null 表示没有会话持有. */
  get grantedId(): string | null {
    return this.granted?.id ?? null
  }

  /**
   * 判断一个会话此刻是否持有驱动权.
   *
   * @param agent 会话.
   * @returns 持有为 true.
   */
  holdsBrowser(agent: Agent): boolean {
    return this.granted === agent
  }

  /** 只认同一个活着的会话对象, 不按可复用的会话 id 恢复. */
  canResume(agent: Agent): boolean {
    return this.granted === null && this.approved === agent
  }

  /**
   * 把驱动权授予一个会话; 若原本属于别人, 则从对方手上收回.
   *
   * @param agent 要授予的会话.
   * @param source 已获同意 (含会话页点击和恢复), 或关闭审批后的自动授予.
   */
  grant(agent: Agent, source: 'approved' | 'automatic' = 'approved'): void {
    if (this.disposed) throw this.notGrantedError()
    if (this.granted === agent) return
    const previous = this.granted
    const lease = new AbortController()
    const unwatch = agent.ctx.effect(() => () => {
      if (this.lease === lease) this.revoke()
    }, 'dsh-browser: browser grant')
    this.revoke()
    this.lease = lease
    this.unwatch = unwatch
    this.granted = agent
    this.approved = source === 'approved' ? agent : null
    if (previous !== null) {
      this.ctx.logger.info(`dsh-browser: 浏览器驱动权由会话 ${previous.id} 交给会话 ${agent.id}`)
    }
  }

  /** 中止本次授权下的操作. 取回时 grant 会创建新的取消信号. */
  private endLease(): void {
    this.granted = null
    this.lease.abort(this.notGrantedError())
  }

  private revoke(): void {
    this.approved = null
    const stop = this.unwatch
    this.unwatch = undefined
    this.endLease()
    void stop?.()
  }

  /**
   * 主动放弃驱动权.
   *
   * @param agent 要放弃的会话.
   * @returns 这次调用是否真的放掉了 (不是持有者就没什么可放的).
   */
  release(agent: Agent): boolean {
    if (this.granted !== agent) return false
    // 保留已获同意的会话及其清理钩子, 不保留实际驱动权.
    if (this.approved === agent) this.endLease()
    else this.revoke()
    this.ctx.logger.info(`dsh-browser: 会话 ${agent.id} 主动释放浏览器驱动权`)
    return true
  }

  /**
   * 判断现在是否"配好且够得着".
   *
   * 这是**该不该征求授权**的前置条件: 没有一条能真正用上的路时, 问用户毫无意义 —— 他同意
   * 之后也一样用不了, 而那个弹窗本身就是一次打扰.
   *
   * @returns 就绪状态与(不就绪时的)配置说明.
   */
  async setup(): Promise<SetupStatus> {
    const status = await this.status()
    return evaluateSetup({
      ...hostParts(status.host, this.paths),
      pairingConfigured: status.pairingConfigured,
      pairingError: status.pairingError,
      bridgeConnected: status.bridgeConnected,
      launchStandaloneChromeProfile: this.config.launchStandaloneChromeProfile.get(),
      autoLaunchChrome: this.config.autoLaunchChrome.get(),
    })
  }

  /** 采集完整状态; 不启动浏览器, 只做只读探测. */
  async status(): Promise<BrowserStatus> {
    // 配置页的"刷新状态"走这里. 配对可能在握手之后被改掉, 不先复查的话界面仍显示已连接.
    this.bridge.syncPairing()
    const paths = this.paths
    let chrome: BrowserStatus['chrome'] = null
    let chromeError: string | null = null
    try {
      const located = await locateChrome(this.config.chromePath.get())
      chrome = { path: located.path, source: located.source }
    } catch (error) {
      chromeError = error instanceof ChromeNotFoundError
        ? error.message
        : `探测 Chrome 失败: ${String(error)}`
    }

    let host: HostInstallStatus | null = null
    let hostError: string | null = null
    try {
      host = await inspectHost(paths)
    } catch (error) {
      hostError = error instanceof Error ? error.message : String(error)
    }

    const bridgeState = this.bridge.connectionState
    const standalone = this.config.launchStandaloneChromeProfile.get()
    const autoLaunch = this.config.autoLaunchChrome.get()
    const linked = extensionLinkCounts({
      launchStandaloneChromeProfile: standalone,
      bridgeConnected: bridgeState.connected,
      launchArgs: this.launchArgs,
      profileDir: paths.profileDir,
      peerUserDataDir: bridgeState.peerUserDataDir,
    })
    // 待办交给独立模块: 它决定模型下一步是"再调用一次工具"还是"请用户去配置", 这两者
    // 弄反的代价是让用户白折腾一遍. 判定本身可测, 见 src/hints.ts.
    const nextSteps = browserNextSteps({
      chromeFound: chrome !== null,
      hostError,
      host: host === null
        ? null
        : {
            manifestReady: host.manifestReady,
            extensionReady: host.extensionReady,
            manualSteps: host.manualSteps,
          },
      linked,
      launchStandaloneChromeProfile: standalone,
      autoLaunchChrome: autoLaunch,
      launched: this.launchArgs !== null,
      lastLaunchError: this.lastLaunchError,
      pairingError: bridgeState.pairingError,
    })

    return {
      chrome,
      chromeError,
      profileDir: paths.profileDir,
      dataDir: paths.dataDir,
      host,
      hostError,
      bridgeConnected: bridgeState.connected,
      extensionVersion: bridgeState.extensionVersion,
      userScriptsAvailable: bridgeState.userScriptsAvailable,
      launchStandaloneChromeProfile: this.config.launchStandaloneChromeProfile.get(),
      autoLaunchChrome: this.config.autoLaunchChrome.get(),
      askOnAcquire: this.config.askOnAcquire.get(),
      pairingConfigured: this.storedPairingToken() !== '',
      pairingError: bridgeState.pairingError,
      boundTabId: bridgeState.boundTabId,
      bridgeError: bridgeState.lastError,
      launchArgs: this.launchArgs,
      peerUserDataDir: bridgeState.peerUserDataDir,
      consoleCapturing: bridgeState.consoleCapturing,
      holderId: this.grantedId,
      nextSteps,
    }
  }

  /** 服务注入和端口绑定有先后差异, 在插件作用域内等到地址可发布. */
  async start(signal: AbortSignal): Promise<void> {
    while (this.ctx.webServer.port === undefined) {
      signal.throwIfAborted()
      await delay(250, signal)
    }
    signal.throwIfAborted()
    if (this.config.installHostAutomatically.get()) await this.install()
    else await this.publishRendezvous()
  }

  /**
   * 安装连接组件.
   * @returns 安装后的状态.
   */
  async install(): Promise<HostInstallStatus> {
    // 装完顺手把会合文件也刷新一次: 用户点这个按钮的意图就是"让扩展能连上",
    // 而扩展能不能连上取决于会合文件在不在, 不只是组件在不在.
    this.installing ??= this.publishRendezvous().then(() => installHost(this.paths)).finally(() => {
      this.installing = undefined
    })
    return this.installing
  }

  /**
   * 写会合文件, 告诉 native host 该连哪个端口.
   *
   * 这件事**必须在插件加载时就做**, 不能等到第一次 browser_open:
   *
   *   - 扩展被用户装好之后会立刻 `connectNative`, Chrome 随即把 host 进程拉起来;
   *   - host 一起床就要读会合文件拿地址, 读不到就退避重试;
   *   - 如果会合文件要等到某次 browser_open 才出现, 那么"用户装好扩展但还没开始用"
   *     的这段时间里, host 一直空转, 扩展侧只看到"连着但没反应".
   *
   * 之前正是这个时序问题: 用户点了"安装连接组件", 装好了扩展, host 也在跑, 但会合
   * 文件不存在, 于是链路整段不通, 而界面上看不出原因.
   *
   * @returns 写入完成时 resolve; 失败只记日志, 不阻塞插件加载.
   */
  async publishRendezvous(): Promise<void> {
    const paths = this.paths
    try {
      const written = await writeRendezvous(paths.rendezvousFile, this.ctx.webServer.port, this.bridge.token)
      this.ctx.logger.info(`dsh-browser: 已发布桥地址 ${written.wsUrl}`)
    } catch (error) {
      this.ctx.logger.warn(
        `dsh-browser: 写会合文件失败 (${paths.rendezvousFile}): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /**
   * 为一个会话创建访问桥的资源. 具体的启动和重连由显式获取操作负责.
   *
   * @param agent 发起调用的会话.
   * @param signal 取消信号.
   * @returns 资源与其释放入口.
   * @throws BrowserUnavailableError 该会话尚未被授予驱动权时抛出.
   */
  private async openResource(agent: Agent, signal: AbortSignal): Promise<{ value: BrowserResource, close: () => Promise<void> }> {
    if (this.granted !== agent) throw this.notGrantedError()
    if (this.config.installHostAutomatically.get()) {
      // 幂等, 重复执行只是覆盖同一批文件.
      await this.install()
    }
    signal.throwIfAborted()
    const bridge = this.bridge
    const agentLabel = agent.id
    this.ctx.logger.info(`dsh-browser: 会话 ${agentLabel} 完成浏览器资源准备`)
    return makeResource({
      bridge,
      // 每次调用都重新问一次"现在是否仍被授予", 而不是在构造时定下来: 资源可能在授权被
      // 转走之后还活着, 那时它必须立刻失效, 而不是继续替旧会话驱动浏览器.
      assertGranted: () => { if (this.granted !== agent) throw this.notGrantedError() },
      // 连接在资源就绪之后断掉时, 重新确认一次: 需要启动浏览器就启动, 需要等重连就等.
      // 连接在发送前断掉: 只等它自己回来, 刻意不调用 ensureBrowser —— 否则任何工具都可能
      // 顺手打开或前置浏览器窗口. 需要打开浏览器时, 调用方应当去调 browser_open.
      recover: async () => {
        if (!await this.waitForBridge(signal, RECONNECT_WAIT_MS)) {
          throw new BrowserUnavailableError(
            '扩展连接断开了, 而且没有在几秒内重连. 若浏览器已经关闭, 请调用 browser_open 或 browser_acquire 重新打开.',
          )
        }
      },
      onClose: () => {
        this.ctx.logger.info(`dsh-browser: 会话 ${agentLabel} 释放浏览器驱动权 (Chrome 保持运行)`)
      },
    })
  }

  /**
   * 确认连接组件已就位, 否则抛出带下一步操作的错误.
   *
   * @throws BrowserUnavailableError 组件未安装或扩展产物缺失时抛出.
   */
  private async assertHostReady(): Promise<void> {
    let status: HostInstallStatus
    try {
      status = await inspectHost(this.paths)
    } catch (error) {
      throw new BrowserUnavailableError(
        `连接组件的状态无法读取: ${error instanceof Error ? error.message : String(error)}. `
        + '请在 dsh 的插件配置页打开本插件, 点「安装连接组件」.',
      )
    }
    if (!status.manifestReady) {
      throw new BrowserUnavailableError(
        '连接组件还没有安装 (native messaging 清单缺失). '
        + '请在 dsh 的「设置 -> 插件」里打开 dsh-browser 的配置页, 点「安装连接组件」, '
        + '然后按页面上的提示在 chrome://extensions 里加载一次扩展.',
      )
    }
    if (!status.extensionReady) {
      throw new BrowserUnavailableError(
        `扩展产物不在 ${status.extensionDir}. 请在插件配置页点「安装连接组件」重新落地产物.`,
      )
    }
  }

  private connected(): boolean {
    const state = this.bridge.connectionState
    return extensionLinkCounts({
      launchStandaloneChromeProfile: this.config.launchStandaloneChromeProfile.get(),
      bridgeConnected: state.connected,
      profileDir: this.paths.profileDir,
      peerUserDataDir: state.peerUserDataDir,
      launchArgs: this.launchArgs,
    })
  }

  /** 写会合文件并启动 Chrome, 然后等扩展连上桥. */
  private async ensureBrowser(signal: AbortSignal): Promise<void> {
    // 换手时等上一次启动退出, 不能继承旧会话的取消结果.
    if (this.opening !== null) await this.opening.catch(() => {})
    signal.throwIfAborted()
    if (this.connected()) return
    this.opening ??= this.launchOnce(signal).finally(() => { this.opening = null })
    return this.opening
  }

  private async launchOnce(signal: AbortSignal): Promise<void> {
    const paths = this.paths

    const standalone = this.config.launchStandaloneChromeProfile.get()
    const autoLaunch = this.config.autoLaunchChrome.get()
    // 复用路径才需要握手宽限: 独立 profile 不看现有连接, 等它只是把日常 Chrome 的 hello
    // 当成"已经连上".
    const bridgeConnected = standalone
      ? this.bridge.connectionState.connected
      : await this.waitForBridge(signal, HANDSHAKE_GRACE_MS)
    signal.throwIfAborted()
    const decision = launchDecision({
      bridgeConnected,
      launchStandaloneChromeProfile: standalone,
      autoLaunchChrome: autoLaunch,
    })
    if (decision.kind === 'reuse') {
      this.ctx.logger.info('dsh-browser: 扩展已连接, 复用用户现有的浏览器, 不启动独立 profile')
      return
    }
    if (decision.kind === 'refuse') throw new BrowserUnavailableError(decision.reason)

    // 同一个"扩展连不上"的失败里不重复启动日常 Chrome: 它已经在运行时, 启动请求会被转交给
    // 已有实例并在那边新开一个窗口, 反复重试就成了一串空窗口. 独立 profile 没有这个问题 ——
    // 重试只是把请求交给已经开着的那份 profile.
    if (decision.profile === 'default' && this.lastDefaultLaunchAt !== null
      && Date.now() - this.lastDefaultLaunchAt < DEFAULT_LAUNCH_COOLDOWN_MS) {
      // 先等连接回来: 浏览器可能已经起来了, 只是扩展的 service worker 在重连. 这也是
      // no-binding 恢复路径要走的那一步 —— 不等待就直接报错, 等于没恢复.
      if (await this.waitForBridge(signal, RECONNECT_WAIT_MS)) return
      throw new BrowserUnavailableError(
        '刚刚已经尝试启动过 Chrome, 但扩展还没连上来, 所以不会立刻再启动一次 (那只会多开一个空窗口). '
        + '请确认扩展在 chrome://extensions 里是启用状态, 必要时点一下它的刷新按钮; '
        + '手动把浏览器打开也可以, 扩展会自动连接.',
      )
    }

    const extraArgs = this.config.extraArgs.get()
    assertUsableExtraArgs(extraArgs)

    // 会合文件必须在 Chrome 起来之前写好: Chrome 一加载扩展, 扩展就会去连 native
    // host, 而 host 一起来就要读这个文件. 晚写会白白浪费一次重连退避.
    await writeRendezvous(paths.rendezvousFile, this.ctx.webServer.port, this.bridge.token)

    const located = await locateChrome(this.config.chromePath.get())
    signal.throwIfAborted()
    // 独立 profile 起 dsh 自己那份; 否则起用户日常那个 (不带 --user-data-dir), 扩展已经装在
    // 那里, 所以它一启动就会连上来 —— 这就是"自动启动浏览器"能省掉用户手动开窗口的原因.
    const profileDir = decision.profile === 'standalone' ? paths.profileDir : null
    const target = decision.profile === 'standalone' ? '独立 profile 的 Chrome' : 'Chrome'
    if (decision.profile === 'default') this.lastDefaultLaunchAt = Date.now()
    let result
    try {
      result = await launchChrome({ executable: located.path, profileDir, extraArgs })
    } catch (error) {
      this.lastLaunchError = error instanceof Error ? error.message : String(error)
      throw new BrowserUnavailableError(`自动启动 ${target} 失败: ${this.lastLaunchError}`)
    }
    this.lastLaunchError = null
    this.launchArgs = result.args
    this.ctx.logger.info(
      result.handedOff
        ? (decision.profile === 'standalone'
            ? 'dsh-browser: 已有 Chrome 实例在运行, 启动请求已转交给它 (独立 profile)'
            : 'dsh-browser: 启动请求已交给系统, Chrome 正在启动或已在运行 (日常 profile)')
        : `dsh-browser: 已启动 ${target} (pid ${String(result.pid)})`,
    )

    // 启动前日常 Chrome 可能已经连着. 那条连接必须让位, 否则下面会立刻当成"已经连上"
    // 而开始操作用户自己的窗口. 只有独立 profile 有这个问题: 启动日常 Chrome 的前提本来
    // 就是"它还没连上".
    if (decision.profile === 'standalone' && bridgeConnected) {
      this.bridge.dropLive('独立 profile 不复用已有连接')
    }

    // 扩展尚未加载时这里必然等不到; 等不到不抛错, 让调用方拿到可执行的提示而不是
    // 一个超时异常 —— 首次安装的用户正好卡在这一步.
    const connected = await this.waitForStableBridge(signal, CONNECT_WAIT_MS)
    if (!connected) {
      const status = await this.status()
      const hostReady = status.host?.extensionReady === true
      const hint = decision.profile === 'standalone'
        ? (hostReady
            ? `请在独立 profile 那个窗口打开 chrome://extensions, 点"加载已解压的扩展程序", 选中 ${paths.extensionDir}. 日常 Chrome 里已经装过的不算. `
            : '连接组件似乎还没装好, 请到本插件的配置页点「安装连接组件」. ')
        : (hostReady
            ? 'Chrome 已经开着, 说明装着本扩展的那个浏览器没有连过来: 请在 chrome://extensions 里确认 dsh Browser 处于启用状态, 必要时点一下它的刷新按钮. '
            : '连接组件似乎还没装好, 请到本插件的配置页点「安装连接组件」. ')
      throw new BrowserUnavailableError(
        `${target} 已经启动, 但扩展没有在 ${String(CONNECT_WAIT_MS / 1_000)} 秒内连上来. `
        + hint
        + '装好后扩展会自动连接, 无需重启 dsh.',
      )
    }
  }

  /**
   * 等桥连上, 并确认它已经稳定.
   *
   * 与 waitForBridge 的分工: 后者回答"现在连没连上" (复用现有连接时足够), 这个还要求连接
   * 连续存在 CONNECT_SETTLE_MS, 用于刚启动完浏览器、扩展可能还在重连的时候.
   */
  private async waitForStableBridge(signal: AbortSignal, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(timeoutMs, CONNECT_SETTLE_MS)
    let connectedSince: number | null = null
    while (Date.now() < deadline) {
      if (signal.aborted) return false
      if (this.connected()) {
        connectedSince ??= Date.now()
        if (Date.now() - connectedSince >= CONNECT_SETTLE_MS) return true
      } else {
        connectedSince = null
      }
      await delay(Math.min(100, Math.max(1, deadline - Date.now())), signal)
    }
    return false
  }

  /** 等桥报告已连接. */
  private async waitForBridge(signal: AbortSignal, timeoutMs: number): Promise<boolean> {
    if (this.bridge.connectionState.connected) return true
    return new Promise<boolean>((resolve) => {
      const finish = (value: boolean): void => {
        clearTimeout(timer)
        unsubscribe()
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const timer = setTimeout(() => { finish(false) }, timeoutMs)
      const unsubscribe = this.bridge.subscribe((state) => {
        if (state.connected) finish(true)
      })
      const onAbort = (): void => { finish(false) }
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}
