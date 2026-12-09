/**
 * CDP 会话工具: browser_attach 与 browser_detach.
 *
 * 为什么把调试器暴露给模型而不是藏起来: 调试器是**全局排他的持有型资源**, 而需要它的能力
 * 会持续增加 (资源读取, console 抓取, 将来的 network). 与其让每个功能自己偷偷 attach 再
 * 偷偷 detach —— 那样两个功能会互相把对方的连接拆掉 —— 不如把"谁持有"明确成模型的一次
 * 显式动作. 之后所有 CDP 类工具都只检查会话在不在, 不自己建立连接.
 *
 * 忘记 detach 的代价由 user 兜底而不是代码兜底: 浏览器顶部的"已开始调试此浏览器"提示条
 * 可以被 user 点掉, 点掉即强制 detach. 所以这里不做空闲超时之类的自动拆除, 那是猜 model
 * 意图; 直接把状态暴露出来, 由 user 说一句"拆掉"更可靠.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { runBrowser } from './shared.js'
import type { ToolDeps } from './shared.js'

/**
 * 构建 CDP 会话工具.
 *
 * @param deps 工具依赖.
 * @returns 两个工具定义.
 */
export function cdpSessionTools(deps: ToolDeps): ToolDefinition[] {
  const attach = defineTool({
    name: 'browser_attach',
    description:
      '在当前绑定的标签页上建立 CDP 会话 (通过 chrome.debugger). '
      + '建立之后才能使用需要调试器的能力: browser_inspect (读服务器原始 HTML, 资源清单, 资源内容) '
      + '与 browser_console (抓 console 输出), 以及将来其它同类的工具. 不需要这些能力时不要 attach, '
      + '普通页面操作 (快照/点击/填入/求值/截图) 都不需要它. '
      + '副作用: 浏览器顶部会出现"已开始调试此浏览器"提示条, 直到调用 browser_detach 或 user 点掉它. '
      + '会话是全局唯一的, 而且同一标签页同一时刻只允许一个调试器: user 开着 DevTools 时 attach 会失败. '
      + '绑定标签页换成别的之后会话会被自动拆除, 需要重新 attach. '
      + '用完必须调 browser_detach, 否则调试器一直被占着 (会挡住 user 开 F12).',
    parameters: {},
    presentCall: () => ({ card: 'generic', title: '建立 CDP 会话' }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tabId: { type: 'integer', required: true, description: '会话所在的标签页 id' },
          text: { type: 'string', required: true, description: '给模型的说明' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    execute: async (_args, exec) => {
      const result = await runBrowser(deps, exec, async (resource) => resource.call('cdp.attach', {}, exec.signal))
      return {
        tabId: result.tabId ?? -1,
        text: `${result.note}\n下一步可以调用 browser_inspect 或 browser_console; 完成后记得 browser_detach.`,
      }
    },
  })

  const detach = defineTool({
    name: 'browser_detach',
    description:
      '拆除当前 CDP 会话, 浏览器顶部的"已开始调试此浏览器"提示条随之消失. '
      + '之后 browser_inspect 与 browser_console 会报"没有 CDP 会话", 需要重新 browser_attach. '
      + '本来就没有会话时不算错误, 会如实说明. 完成需要调试器的任务后应当调用它, '
      + '否则调试器一直被占着, user 无法打开 DevTools. '
      + '不要求有 CDP 会话, 但其他浏览器工具一样需要驱动权.',
    parameters: {},
    presentCall: () => ({ card: 'generic', title: '拆除 CDP 会话' }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true, description: '给模型的说明' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    execute: async (_args, exec) => {
      const result = await runBrowser(deps, exec, async (resource) => resource.call('cdp.detach', {}, exec.signal))
      return { text: result.note }
    },
  })

  return [attach, detach]
}
