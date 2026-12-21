import { describe, expect, it } from 'vitest'
import {
  HANDOFF_DEDUPE_MS,
  decideDownloadHandoff,
  pruneHandoffRecords,
  type HandoffContext,
} from '@/background/media/download-handoff'

function ctx(overrides: Partial<HandoffContext> = {}): HandoffContext {
  return {
    url: 'https://send.now/ccpi6l1c6zb7',
    mime: '',
    deleteKeyDown: false,
    pushConnected: true,
    client: 'velo',
    now: 1_000_000,
    ...overrides,
  }
}

describe('decideDownloadHandoff', () => {
  it('接管 velo 已连接时的普通下载（无扩展名分享页链接）', () => {
    expect(decideDownloadHandoff(ctx())).toBe('handoff')
  })

  it('blob:/data: 等非 http(s) URL 保留浏览器下载', () => {
    expect(decideDownloadHandoff(ctx({ url: 'blob:https://x.com/abc' }))).toBe('keep-browser')
    expect(decideDownloadHandoff(ctx({ url: 'data:application/octet-stream;base64,AA==' }))).toBe('keep-browser')
    expect(decideDownloadHandoff(ctx({ url: 'ftp://x.com/a.zip' }))).toBe('keep-browser')
    expect(decideDownloadHandoff(ctx({ url: '' }))).toBe('keep-browser')
  })

  it('扩展自身发起的下载保留浏览器下载（避免自激循环）', () => {
    expect(decideDownloadHandoff(ctx({ byExtensionId: 'abc123' }))).toBe('keep-browser')
  })

  it('Delete 键按下时保留浏览器下载（逃生通道）', () => {
    expect(decideDownloadHandoff(ctx({ deleteKeyDown: true }))).toBe('keep-browser')
  })

  it('text/html（网页另存为）保留浏览器下载', () => {
    expect(decideDownloadHandoff(ctx({ mime: 'text/html' }))).toBe('keep-browser')
    expect(decideDownloadHandoff(ctx({ mime: 'text/html; charset=utf-8' }))).toBe('keep-browser')
  })

  it('配置为 native 且 velo 未连接时保留浏览器下载', () => {
    expect(decideDownloadHandoff(ctx({ client: 'native', pushConnected: false }))).toBe('keep-browser')
  })

  it('配置为 native 但 velo 已连接时仍接管（走 PushClient）', () => {
    expect(decideDownloadHandoff(ctx({ client: 'native', pushConnected: true }))).toBe('handoff')
  })

  it('配置为 aria2 / ndm 且 velo 未连接时仍接管（外部客户端可用）', () => {
    expect(decideDownloadHandoff(ctx({ client: 'aria2', pushConnected: false }))).toBe('handoff')
    expect(decideDownloadHandoff(ctx({ client: 'ndm', pushConnected: false }))).toBe('handoff')
  })

  it('去重窗口内的重复 URL 判定为重复，取消浏览器条目', () => {
    expect(decideDownloadHandoff(ctx({ lastHandoffAt: 1_000_000 - 1_000 }))).toBe('cancel-duplicate')
  })

  it('去重窗口边界：恰好到期后允许重新接管', () => {
    expect(decideDownloadHandoff(ctx({ lastHandoffAt: 1_000_000 - HANDOFF_DEDUPE_MS }))).toBe('handoff')
    expect(decideDownloadHandoff(ctx({ lastHandoffAt: 1_000_000 - HANDOFF_DEDUPE_MS + 1 }))).toBe('cancel-duplicate')
  })

  it('放行条件优先于去重：Delete 键按下时即使窗口内重复也保留浏览器下载', () => {
    expect(
      decideDownloadHandoff(ctx({ deleteKeyDown: true, lastHandoffAt: 1_000_000 - 1_000 })),
    ).toBe('keep-browser')
  })
})

describe('pruneHandoffRecords', () => {
  it('清理过期记录并保留窗口内记录', () => {
    const records = new Map<string, number>([
      ['https://a.com/1.zip', 1_000_000 - HANDOFF_DEDUPE_MS],
      ['https://a.com/2.zip', 1_000_000 - HANDOFF_DEDUPE_MS + 1],
      ['https://a.com/3.zip', 1_000_000],
    ])
    expect(pruneHandoffRecords(records, 1_000_000)).toBe(1)
    expect(records.has('https://a.com/1.zip')).toBe(false)
    expect(records.has('https://a.com/2.zip')).toBe(true)
    expect(records.has('https://a.com/3.zip')).toBe(true)
  })

  it('空表返回 0', () => {
    expect(pruneHandoffRecords(new Map(), 1_000_000)).toBe(0)
  })
})