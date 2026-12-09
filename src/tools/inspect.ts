/**
 * browser_inspect: 通过 CDP 从"浏览器本身"读取页面资源.
 *
 * 为什么是一个工具三个 target 而不是三个工具: 这三件事共享完全相同的调用形态 (一次问答),
 * 拆开会有三份一样的样板代码, 而模型每次调用前还要先判断"该用哪个工具". 收成一个入口后,
 * 将来增加能力 (cookie, storage, meta) 只是多一个 enum 值, 工具面不增长.
 *
 * 边界必须写死在描述里: 这里只做**一次问答**. 需要挂着监听器才能收集的东西 (请求头, 状态码
 * 历史, 失败的请求) 永远不放进来 —— 那是事件流模型, 将来若要做应当是独立的 browser_network,
 * 结构对称于 browser_console 的 start/read/stop.
 *
 * 会话本身不在这里建立: 由 browser_attach 显式建立, browser_detach 显式拆除.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ResourceKind } from '../../shared/methods.js'
import { formatResourceContent, formatResourceList } from './format.js'
import { runBrowser } from './shared.js'
import type { ToolDeps } from './shared.js'

/** 各 target 的行为说明, 单独抽出来便于在描述里保持一致. */
const TARGET_DOC = [
  '  - "resources": 列出页面已加载的资源 (js / css / 图片 / 字体 / xhr), 只给地址与类型, 不读内容.',
  '  - "html": 读取主文档的**服务器原始 HTML** (未执行脚本). 与 browser_evaluate 取 outerHTML 不同,',
  '    那个是渲染后的 DOM; 这里是服务端真正发来的那份, SPA 页面通常很短, 但能看到 __NEXT_DATA__',
  '    这类内嵌初始化数据.',
  '  - "content": 读取某一份资源的完整内容, 需要配合 url 使用. 读的是浏览器资源缓存, 不受同源',
  '    策略约束, 所以跨域 CDN 上的 js / css 也能读.',
].join('\n')

/**
 * 构建 inspect 工具.
 *
 * @param deps 工具依赖.
 * @returns 工具定义.
 */
export function inspectTool(deps: ToolDeps): ToolDefinition {
  return defineTool({
    name: 'browser_inspect',
    description:
      '从浏览器层面查看页面资源: 技术栈是什么, 加载了哪些文件, 源码写了什么. '
      + '这个工具走 CDP, 能读到页面 JS 本身读不到的东西.\n'
      + '前置条件: 必须先 browser_attach 建立 CDP 会话, 否则会报"没有 CDP 会话". '
      + '任务是读页面内容而不是读资源时不要 attach.\n'
      + 'target 决定看什么:\n'
      + `${TARGET_DOC}\n`
      + '什么时候别用它: 想知道页面当前显示什么内容用 browser_text; 想操作页面用 browser_snapshot; '
      + '想读渲染后的 DOM 或页面 JS 变量用 browser_evaluate; 想查某元素属性用 browser_query. '
      + '本工具只回答"这页面从哪来, 带了什么文件, 那些文件写了什么", '
      + '它拿不到请求头 / 响应头 / 状态码 / 失败请求 (这些需要事件流, 当前不支持).',
    parameters: {
      target: {
        type: 'string',
        required: true,
        enum: ['resources', 'html', 'content'],
        description: '"resources" 列资源清单 | "html" 读服务器原始 HTML | "content" 读某份资源内容',
      },
      url: {
        type: 'string',
        description: '仅 target:"content" 需要: 要读取的资源地址, 从 target:"resources" 的结果里挑',
      },
      filter: {
        type: 'string',
        enum: ['document', 'script', 'style', 'image', 'font', 'xhr', 'media', 'other'],
        description: '仅 target:"resources" 可用: 只列某一类资源; 省略则列全部',
      },
      offset: {
        type: 'integer',
        description: '仅 target:"html" / "content": 从第几个字符开始读, 默认 0; 用于续读长内容',
      },
      limit: {
        type: 'integer',
        description: '仅 target:"html" / "content": 本次最多返回多少字符, 默认 20000, 上限 60000',
      },
    },
    presentCall: (args) => ({ card: 'generic', title: `查看页面资源 (${args.target})` }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true, description: '页面或资源的地址' },
          total: { type: 'integer', required: true, description: '资源条数或内容字符总数' },
          truncated: { type: 'boolean', required: true, description: '是否还有未返回的内容' },
          text: { type: 'string', required: true, description: '给模型的完整文本' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    execute: async (args, exec) => runBrowser(deps, exec, async (resource) => {
      const target = args.target
      // 参数组合校验: 单一入口的收益是工具面不膨胀, 代价是组合会变多, 所以这里把明显用错的
      // 组合直接顶回去, 并说清正确用法, 免得模型以为"参数填了却没生效".
      if (target === 'content' && (args.url === undefined || args.url.trim() === '')) {
        throw new Error(
          'target:"content" 需要 url 参数. 先调用 browser_inspect target:"resources" 拿清单, '
          + '再把其中一个 url 填进来; 想看主文档的原始 HTML 请用 target:"html".',
        )
      }
      if (target !== 'content' && args.url !== undefined && args.url.trim() !== '') {
        throw new Error(
          `target:"${target}" 不使用 url 参数. 要看某个资源文件的内容请改用 target:"content".`,
        )
      }
      if (target === 'resources') {
        const filter = normalizeFilter(args.filter)
        const result = await resource.call(
          'page.resourceList',
          filter === undefined ? {} : { kind: filter },
          exec.signal,
        )
        return {
          url: result.url,
          total: result.total,
          truncated: result.truncated,
          text: formatResourceList(result),
        }
      }
      const offset = Math.max(args.offset ?? 0, 0)
      const limit = Math.min(Math.max(args.limit ?? 20_000, 1), 60_000)
      const result = await resource.call(
        'page.resourceContent',
        {
          ...(target === 'content' ? { url: args.url ?? '' } : {}),
          offset,
          limit,
        },
        exec.signal,
        // 一次问答里可能要遍历子框架再拉内容, 比默认上限宽松些.
        { timeoutMs: 30_000 },
      )
      return {
        url: result.url,
        total: result.total,
        truncated: result.truncated,
        text: formatResourceContent(result, target === 'html'),
      }
    }),
  })
}

/** 把 filter 收敛成已知类别; 非法值时当作"不过滤". */
function normalizeFilter(value: string | undefined): ResourceKind | undefined {
  const kinds: readonly string[] = ['document', 'script', 'style', 'image', 'font', 'xhr', 'media', 'other']
  return value !== undefined && kinds.includes(value) ? value as ResourceKind : undefined
}
