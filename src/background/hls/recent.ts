/**
 * HLS 处理去重登记表
 *
 * 同一个 m3u8 会被两条链路各触发一次检测：
 *   1. hook 链路：hls.content.ts（MAIN world）→ bridge → handler.ts processHlsPlaylist
 *   2. 嗅探链路：sniffer.ts（webRequest）→ background.ts veloProcessM3u8
 * 两条链路对同一份播放列表产出完全一致的区间与报告，重复执行只会翻倍解析，
 * 并在开启指纹校验时成倍拉取分片首帧。
 *
 * 规则：只登记「成功处理过」的 (tabId, url) 及其来源；另一条链路在时间窗内跳过。
 *   - 只跳过「另一条链路」的登记：若同一链路自己刚处理过，仍需继续处理，
 *     否则两条链路会互相以对方的登记为依据永久跳过，直播区间不再更新。
 *   - 失败路径不登记：任一条链路都能独立兜底，不会互相压制。
 */
export type HlsProcessSource = 'hook' | 'sniffer'

/** 去重时间窗（毫秒）：覆盖直播播放列表的常见轮询间隔 */
const DEDUPE_TTL_MS = 8000

/** 过期项清理阈值：避免长期驻留的 Service Worker 中无限增长 */
const PRUNE_AFTER_MS = DEDUPE_TTL_MS * 4

const processed = new Map<string, { at: number; source: HlsProcessSource }>()

function keyOf(tabId: number, url: string): string {
  return `${tabId}|${url}`
}

/** 登记一次成功处理 */
export function markHlsProcessed(tabId: number, url: string, source: HlsProcessSource): void {
  const now = Date.now()
  processed.set(keyOf(tabId, url), { at: now, source })
  for (const [k, v] of processed) {
    if (now - v.at > PRUNE_AFTER_MS) processed.delete(k)
  }
}

/** 查询该 (tabId, url) 最近一次成功处理的来源（时间窗内有效） */
export function hlsProcessedBy(
  tabId: number,
  url: string,
  withinMs = DEDUPE_TTL_MS,
): HlsProcessSource | undefined {
  const entry = processed.get(keyOf(tabId, url))
  if (!entry) return undefined
  return Date.now() - entry.at <= withinMs ? entry.source : undefined
}