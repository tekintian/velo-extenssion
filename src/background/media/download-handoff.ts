/**
 * 浏览器下载自动接管决策（纯函数，无 chrome 依赖）
 *
 * 背景：浏览器原生下载（用户点击下载链接、右键另存为等）统一在
 * `downloads.onCreated` 阶段裁决是否交给下载客户端，判定顺序必须稳定且可测：
 * 任何一步顺序变化都会导致「用户仅浏览页面就被接管」或「接管后两头落空」。
 *
 * 这里把判定逻辑抽成纯函数，sniffer 只负责 IO（取配置 / 推客户端 / 取消下载），
 * 决策本身由本模块负责并有单元测试覆盖。
 */

/** 同一 URL 的重复下载去重窗口（ms） */
export const HANDOFF_DEDUPE_MS = 15_000

/** 接管裁决结果 */
export type HandoffDecision =
  /** 保留浏览器原生下载（不推送、不取消） */
  | 'keep-browser'
  /** 重复下载：先到的那次已接管，直接取消浏览器条目 */
  | 'cancel-duplicate'
  /** 推送到下载客户端，成功后取消浏览器下载 */
  | 'handoff'

/** 裁决所需上下文 */
export interface HandoffContext {
  /** 下载的最终 URL（finalUrl 优先，回退 url） */
  readonly url: string
  /** 下载的 MIME（onCreated 阶段可能为空字符串） */
  readonly mime: string
  /** 下载是否由扩展自身发起（chrome.downloads.download 会带上） */
  readonly byExtensionId?: string | undefined
  /** 用户是否按住 Delete 键（逃生通道：强制用浏览器原生下载） */
  readonly deleteKeyDown: boolean
  /** velo 桌面端是否已连接 */
  readonly pushConnected: boolean
  /** 当前下载客户端配置 */
  readonly client: 'ndm' | 'aria2' | 'velo' | 'native'
  /** 该 URL 上一次成功接管的时间戳（无则 undefined） */
  readonly lastHandoffAt?: number | undefined
  /** 当前时间戳 */
  readonly now: number
}

/**
 * 裁决浏览器下载是否交给下载客户端
 *
 * 判定顺序（顺序即语义，不可随意调整）：
 *   1. 非 http(s)：blob:/data: 桌面端无法拉取 → 保留浏览器下载
 *   2. 扩展自身发起的下载：面板原生下载 / 回退重下载 → 保留，避免自激循环
 *   3. Delete 键按下：用户明确要浏览器原生下载 → 保留
 *   4. text/html：浏览器「网页另存为」，不是资源下载 → 保留
 *   5. 无可用客户端（配置 native 且 velo 未连接）：推送只会进离线队列或失败，
 *      取消浏览器下载会让用户既拿不到文件也看不到进度 → 保留
 *   6. 窗口内重复 URL：先到的那次已接管 → 取消浏览器条目
 *   7. 其余：接管
 */
export function decideDownloadHandoff(ctx: HandoffContext): HandoffDecision {
  if (!ctx.url || !/^https?:\/\//i.test(ctx.url)) return 'keep-browser'
  if (ctx.byExtensionId) return 'keep-browser'
  if (ctx.deleteKeyDown) return 'keep-browser'
  if (/^text\/html/i.test(ctx.mime)) return 'keep-browser'
  if (!ctx.pushConnected && ctx.client === 'native') return 'keep-browser'
  if (ctx.lastHandoffAt !== undefined && ctx.now - ctx.lastHandoffAt < HANDOFF_DEDUPE_MS) {
    return 'cancel-duplicate'
  }
  return 'handoff'
}

/** 清理过期的去重记录（就地删除，返回被删除的条目数） */
export function pruneHandoffRecords(records: Map<string, number>, now: number): number {
  let removed = 0
  for (const [url, ts] of records) {
    if (now - ts >= HANDOFF_DEDUPE_MS) {
      records.delete(url)
      removed++
    }
  }
  return removed
}