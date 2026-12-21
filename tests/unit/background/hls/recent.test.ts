import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { hlsProcessedBy, markHlsProcessed } from '@/background/hls/recent'

/**
 * 双链路去重登记表
 *
 * 关键语义：只跳过「另一条链路」的登记，同链路自身登记必须继续处理，
 * 否则页面 hook 与嗅探链路会互相以对方的登记为依据永久跳过，直播区间不再更新。
 */
describe('hls recent registry', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns the recorded source for the same tab and url', () => {
    markHlsProcessed(7, 'https://cdn.example/live.m3u8', 'hook')
    expect(hlsProcessedBy(7, 'https://cdn.example/live.m3u8')).toBe('hook')

    markHlsProcessed(7, 'https://cdn.example/live.m3u8', 'sniffer')
    expect(hlsProcessedBy(7, 'https://cdn.example/live.m3u8')).toBe('sniffer')
  })

  it('keeps entries isolated per tab and per url', () => {
    markHlsProcessed(1, 'https://cdn.example/a.m3u8', 'hook')
    expect(hlsProcessedBy(2, 'https://cdn.example/a.m3u8')).toBeUndefined()
    expect(hlsProcessedBy(1, 'https://cdn.example/b.m3u8')).toBeUndefined()
  })

  it('expires after the default dedupe window', () => {
    markHlsProcessed(3, 'https://cdn.example/live.m3u8', 'sniffer')
    vi.advanceTimersByTime(8000)
    expect(hlsProcessedBy(3, 'https://cdn.example/live.m3u8')).toBe('sniffer')

    vi.advanceTimersByTime(1)
    expect(hlsProcessedBy(3, 'https://cdn.example/live.m3u8')).toBeUndefined()
  })

  it('honours a custom window so callers can widen or narrow the guard', () => {
    markHlsProcessed(4, 'https://cdn.example/live.m3u8', 'hook')
    vi.advanceTimersByTime(500)
    expect(hlsProcessedBy(4, 'https://cdn.example/live.m3u8', 400)).toBeUndefined()
    expect(hlsProcessedBy(4, 'https://cdn.example/live.m3u8', 1000)).toBe('hook')
  })

  it('prunes stale entries once a newer mark arrives', () => {
    markHlsProcessed(5, 'https://cdn.example/old.m3u8', 'hook')
    vi.advanceTimersByTime(40000)
    markHlsProcessed(5, 'https://cdn.example/new.m3u8', 'hook')
    expect(hlsProcessedBy(5, 'https://cdn.example/old.m3u8')).toBeUndefined()
    expect(hlsProcessedBy(5, 'https://cdn.example/new.m3u8')).toBe('hook')
  })
})