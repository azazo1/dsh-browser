/**
 * 资源读取的纯函数.
 *
 * cdp.ts 里真正容易出错的是三处与 chrome 无关的逻辑: CDP 类型名到语义类别的映射,
 * base64 内容的 UTF-8 解码, 以及内容分片. 前两个一旦写错不会报错, 只会安静地给出错误结果
 * (清单里少了条目, 中文变乱码), 所以单独测.
 */

import { describe, expect, it } from 'vitest'
import { decodeResourceContent, shapeResourceList, sliceContent, toResourceKind } from '../extension/src/background/cdp.ts'

describe('CDP 资源类型映射', () => {
  it('把已知类型映射成语义类别', () => {
    expect(toResourceKind('Script')).toBe('script')
    expect(toResourceKind('Stylesheet')).toBe('style')
    expect(toResourceKind('Document')).toBe('document')
    expect(toResourceKind('Image')).toBe('image')
    expect(toResourceKind('Font')).toBe('font')
    expect(toResourceKind('Media')).toBe('media')
  })

  it('把三种数据请求都归入 xhr', () => {
    expect(toResourceKind('XHR')).toBe('xhr')
    expect(toResourceKind('Fetch')).toBe('xhr')
    expect(toResourceKind('EventSource')).toBe('xhr')
  })

  it('未知类型归入 other 而不是丢弃', () => {
    expect(toResourceKind('Manifest')).toBe('other')
    expect(toResourceKind('Ping')).toBe('other')
    expect(toResourceKind('某个未来新增的类型')).toBe('other')
  })
})

describe('base64 内容解码', () => {
  it('不经过解码时原样返回', () => {
    expect(decodeResourceContent('直接就是文本', false)).toBe('直接就是文本')
  })

  it('解出 UTF-8 中文而不是按字节当字符', () => {
    // "中文" 的 UTF-8 字节: e4 b8 ad e6 96 87
    const base64 = btoa(String.fromCharCode(0xe4, 0xb8, 0xad, 0xe6, 0x96, 0x87))
    expect(decodeResourceContent(base64, true)).toBe('中文')
  })

  it('解出 emoji 这类四字节字符', () => {
    const base64 = btoa(String.fromCharCode(0xf0, 0x9f, 0x98, 0x80))
    expect(decodeResourceContent(base64, true)).toBe('😀')
  })

  it('内容不是合法 base64 时退回原文而不是抛错', () => {
    expect(decodeResourceContent('!!!not-base64!!!', true)).toBeTruthy()
  })
})

describe('资源清单整形', () => {
  const resources = [
    { url: 'https://a.com/index.html', type: 'Document' as const, mimeType: 'text/html' },
    { url: 'https://a.com/app.js', type: 'Script' as const, mimeType: 'text/javascript' },
    { url: 'https://cdn.com/vendor.js', type: 'Script' as const, mimeType: 'text/javascript' },
    { url: 'https://a.com/main.css', type: 'Stylesheet' as const, mimeType: 'text/css' },
  ]

  it('不过滤时返回全部并统计每类数量', () => {
    const shaped = shapeResourceList(resources)
    expect(shaped.total).toBe(4)
    expect(shaped.items).toHaveLength(4)
    expect(shaped.counts.script).toBe(2)
    expect(shaped.counts.style).toBe(1)
    expect(shaped.counts.document).toBe(1)
    expect(shaped.counts.image).toBe(0)
  })

  it('按类别过滤时只留该类, 但统计仍是全量', () => {
    const shaped = shapeResourceList(resources, 'script')
    expect(shaped.items.map(item => item.url)).toEqual(['https://a.com/app.js', 'https://cdn.com/vendor.js'])
    expect(shaped.total).toBe(2)
    expect(shaped.counts.style).toBe(1)
  })

  it('跨域资源不会被剔除', () => {
    const shaped = shapeResourceList(resources)
    expect(shaped.items.some(item => item.url.startsWith('https://cdn.com'))).toBe(true)
  })

  it('mimeType 缺失时给空串而不是 undefined', () => {
    const shaped = shapeResourceList([{ url: 'https://a.com/x', type: 'Other' as const }])
    expect(shaped.items[0]?.mimeType).toBe('')
  })
})

describe('内容分片', () => {
  const content = 'abcdefghij'

  it('默认从头读, 未读完时标记 truncated', () => {
    const sliced = sliceContent(content, 0, 4)
    expect(sliced.slice).toBe('abcd')
    expect(sliced.truncated).toBe(true)
    expect(sliced.total).toBe(10)
  })

  it('续读时从上一段的末尾接上', () => {
    const sliced = sliceContent(content, 4, 100)
    expect(sliced.slice).toBe('efghij')
    expect(sliced.offset).toBe(4)
    expect(sliced.truncated).toBe(false)
  })

  it('offset 超出总长时返回空串而不是报错', () => {
    const sliced = sliceContent(content, 99, 10)
    expect(sliced.slice).toBe('')
    expect(sliced.offset).toBe(10)
    expect(sliced.truncated).toBe(false)
  })

  it('负数 offset 归零, 零或负 limit 至少返回一个字符', () => {
    expect(sliceContent(content, -5, 3).slice).toBe('abc')
    expect(sliceContent(content, 0, 0).length).toBe(1)
  })
})
