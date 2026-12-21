/**
 * 媒体嗅探 — webRequest 拦截层
 *
 * 照搬 NDM bg.js 策略：嗅探所有可能的音视频资源，不预过滤
 * NDM 原版能嗅探任何 .mp4/.mkv/.mp3/.m3u8/.ts 等，用户手动选择下载
 *
 * 判定：满足任一条件即嗅探
 *   - 扩展名在 NDM 的 B 正则（媒体扩展名，含 TS）
 *   - Content-Disposition: attachment
 *   - Content-Type 是 video/audio/强制下载
 *   - m3u8 播放列表（视频流入口）
 *
 * 跳过：HTML/CSS/JS/图片/字体/JSON/manifest/favicon 等页面资源
 */

import { logger } from '@/lib/logger'
import { resolvePlainDownloadFileName } from '@/lib/naming'
import type { MediaItem, DashPair, DashRole } from './types'
import { persistentStorage } from '@/lib/storage'
import { settingsStore } from '@/lib/storage'
import { DEFAULT_SETTINGS } from '@/types'
import type { Settings } from '@/types'
import { addLearnedSite, extractDomain, isHlsSite, isInList } from '@/engine/hls/hls-sites'
import {
  isYouTubePlayerApiPost,
  isVimeoPlayerJsonUrl,
  isPeriscopeAccessUrl,
  isGoogleVideoPlaybackUrl,
  sniffYouTubeWatchPage,
  sniffVimeoProgressiveJson,
  sniffPeriscopeJson,
  sniffGoogleVideoDash,
} from './site-sniffers'
import { extFromContentType, mimeFromExt } from './mime-table'
import { isNonMediaDownloadExt } from './download-whitelist'
import { parseRequestBody } from './post-body-parser'
import { getDeleteKeyDown } from './delete-key-state'
import { getCachedDownloadConfig, getPushClient, sendToDownloadClient } from './download-client'
import { decideDownloadHandoff, pruneHandoffRecords } from './download-handoff'

/** NDM 的 B 正则：媒体扩展名（嗅探所有音视频，但 .ts 分片除外 — 太多无意义） */
const MEDIA_EXT_RE = /^(?:FLV|SWF|MP3|MP4|M4V|F4F|F4V|M4A|M4S|MPG|MPEG|MPEG4|MPE|AVI|WMV|WMA|WAV|WAVE|ASF|RM|RAM|OGG|OGV|OGM|OGA|MOV|MID|MIDI|3GP|3GPP|QT|WEBM|TS|MKV|AAC|MP2T|MPEGTS|RMVB|VTT|SRT|M3U8|M3U)$/i

/** 非下载的页面资源扩展名 */
const NON_DOWNLOAD_EXT_RE = /^(?:HTM|HTML|MHT|MHTML|SHTML|SHTM|XHT|XHTM|XHTML|XML|TXT|CSS|JS|JSON|GIF|ICO|JPEG|JPG|PNG|WEBP|BMP|SVG|TIF|TIFF|PDF|PHP|ASP|ASPX|EOT|TTF|WOF|WOFF|WOFF2|MSG|PEM|BR|OTF|ACZ|AZC|CGI|TPL|OSD|DO|DICT)$/i

/**
 * NDM 的 da 正则：强制走 HLS 解析路径的扩展名
 *
 * NDM bg.js: `da=/^(?:F4F|MPEGTS|TS|MP2T)$/i`
 *
 * 这些扩展名虽然单独看是分片（.ts），但 NDM 视为 HLS 流的标志：
 *   - F4F: Adobe Flash HTTP Dynamic Streaming 分片
 *   - MPEGTS / TS: MPEG-2 Transport Stream，HLS 标准分片格式
 *   - MP2T: video/mp2t MIME 对应扩展名
 *
 * NDM 在 onHeadersReceived 用 `da.test(b.i)` 判断是否为 HLS 流。
 * velo-extension 旧实现只判断 'ts' 单一字符串，遗漏 F4F/MPEGTS/MP2T。
 */
const HLS_STREAMING_EXT_RE = /^(?:F4F|MPEGTS|TS|MP2T)$/i

/**
 * NDM 的 ba 数组：HTTP 重定向状态码（移植自 NDM bg.js `ba=[301,302,303,307,308]`）
 *
 * 这些状态码表示资源已重定向，应跳过嗅探（让浏览器跟随重定向到最终 URL 再嗅探）。
 * 避免对中间重定向响应重复触发 addMediaItem 导致重复嗅探。
 */
const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

/**
 * webRequest URL 过滤器（移植自 NDM bg.js）
 *
 * NDM bg.js:
 *   - onBeforeRequest: ['http', 'https', 'ftp'] all sub-paths
 *   - onHeadersReceived: all_urls（但我们用显式列表，便于审阅）
 *
 * velo-extension 增加 file scheme 以嗅探本地文件（NDM 未做但 task 要求）。
 */
const URL_FILTERS = [
  'http://*/*',
  'https://*/*',
  'ftp://*/*',
  'file:///*',
] as const

/** 强制下载的 Content-Type（不通过扩展名也能识别为下载） */
const FORCE_DOWNLOAD_CT_RE = /^(?:application\/x-apple-diskimage|application\/download|application\/force-download|application\/x-mveloload|binary\/octet-stream)$/i

/**
 * 页面类 Content-Type — 表示服务端返回的是 HTML/文本页面，不是真实文件下载
 *
 * 当 CT 命中此正则且无 Content-Disposition: attachment 时，即使 URL 扩展名在
 * 白名单中（如 .rar/.zip），也应跳过嗅探——这是"伪下载 URL"场景：
 * URL 路径带文件扩展名但实际返回 HTML 引导页（如 megaup.net、mediafire 等），
 * 真实下载链接嵌在页面内需用户点击。
 *
 * 不含 application/octet-stream：该 CT 虽然通用但确实表示二进制下载，
 * 且很多 CDN/对象存储对真实文件返回 octet-stream。
 */
const PAGE_CONTENT_TYPE_RE = /^(?:text\/html|text\/x-html|application\/xhtml\+xml|text\/xml|application\/xml|text\/plain(?:;\s*charset=utf-8)?)$/i

/** per-tab 媒体列表 */
const tabMediaMap = new Map<number, MediaItem[]>()

/** 最大保留数 */
const MAX_PER_TAB = 100

/** per-tab 页面代际计数器：SPA 路由变化时递增，在途请求携带旧代际号会被丢弃 */
const tabGenerationMap = new Map<number, number>()

interface PendingRequest {
  readonly url: string
  readonly method: string
  readonly resourceType: string
  readonly tabId: number
  readonly frameId: number
  /** 请求发起时的页面代际号 */
  readonly generation: number
  /** Delete 键是否按下（onBeforeSendHeaders 阶段快照，移植自 NDM bg.js `b.isKeyDown = B`） */
  readonly isKeyDown: boolean
  /** 协议（http/https/ftp），用于 FTP 单独路径（NDM bg.js W.N） */
  readonly protocol: string
  /**
   * Chrome 原始 requestBody 对象（onBeforeRequest 阶段保存，onBeforeSendHeaders 阶段重解析）
   *
   * 因为 onBeforeSendHeaders 没有 requestBody 字段，但 formData 模式需要 Content-Type
   * 才能正确解析（boundary / urlencoded 编码），所以保留原始对象供 onBeforeSendHeaders
   * 在拿到 Content-Type 后重新调用 parseRequestBody。
   */
  readonly rawRequestBody?: { readonly error?: string; readonly formData?: { readonly [key: string]: readonly (string | ArrayBuffer)[] }; readonly raw?: readonly { readonly bytes?: ArrayBuffer }[] } | undefined
  /** 请求体（完整解析 multipart/urlencoded，移植自 NDM bg.js `ia()` 函数） */
  readonly requestBody?: string | undefined
  /** 请求体 MIME 类型（POST 时为 Content-Type，用于 multipart boundary 恢复） */
  readonly requestBodyContentType?: string | undefined
  /** 请求头（含 User-Agent / x-* / authorization / accept / accept-language） */
  readonly requestHeaders?: Record<string, string> | undefined
}

const pendingRequests = new Map<string, PendingRequest>()

type M3u8ProcessHandler = (
  m3u8Url: string,
  tabId: number,
  sniffedHeaders?: Record<string, string>,
) => Promise<void>

let _m3u8ProcessHandler: M3u8ProcessHandler | null = null

export function setM3u8ProcessHandler(handler: M3u8ProcessHandler | null): void {
  _m3u8ProcessHandler = handler
}

let initialized = false
let onBeforeRequestListener: ((details: chrome.webRequest.OnBeforeRequestDetails) => chrome.webRequest.BlockingResponse | undefined) | null = null
let onBeforeSendHeadersListener: ((details: chrome.webRequest.OnBeforeSendHeadersDetails) => undefined) | null = null
let onHeadersReceivedListener: ((details: chrome.webRequest.OnHeadersReceivedDetails) => undefined) | null = null
let onDownloadCreatedListener: ((item: chrome.downloads.DownloadItem) => void) | null = null

/**
 * 自动接管去重表：下载 URL → 最近一次成功接管的时间戳
 *
 * 用户在短时间内重复点击同一个下载链接时，浏览器会重复创建下载条目；
 * 窗口内命中的条目直接取消，避免 velo 侧重复建任务、也避免浏览器重复落盘。
 */
const handoffDedupeMap = new Map<string, number>()

/**
 * 近期请求头快照（URL → 认证头集合）
 *
 * 下载接管发生在 downloads.onCreated 阶段，此时该下载请求的 onBeforeSendHeaders
 * 已经执行完（浏览器要先拿到响应头才会判定为下载），因此可以从这里取到浏览器
 * 真实发出的 User-Agent / Accept / Accept-Language / x-* / Authorization，
 * 避免推送内容只带 Origin/Referer 而导致需要自定义头的站点下载失败。
 */
const recentHeadersMap = new Map<string, { headers: Record<string, string>; at: number }>()
/** 快照有效期：下载点击到 onCreated 通常 <1s，60s 足以覆盖慢站点 */
const RECENT_HEADERS_TTL_MS = 60_000
/** 快照上限：超出后按插入顺序淘汰最旧条目，避免长会话内存膨胀 */
const RECENT_HEADERS_MAX = 300

function rememberRequestHeaders(url: string, headers: Record<string, string>): void {
  // 重新插入保证 Map 插入顺序即「最近使用顺序」（超限时淘汰最旧条目）
  recentHeadersMap.delete(url)
  recentHeadersMap.set(url, { headers, at: Date.now() })
  // 只在超限时淘汰，避免每个请求都全表扫描（重页面每秒可达数百请求）
  while (recentHeadersMap.size > RECENT_HEADERS_MAX) {
    const oldest = recentHeadersMap.keys().next().value
    if (oldest === undefined) break
    recentHeadersMap.delete(oldest)
  }
}

function takeRecentRequestHeaders(url: string): Record<string, string> | undefined {
  const entry = recentHeadersMap.get(url)
  if (!entry) return undefined
  if (Date.now() - entry.at > RECENT_HEADERS_TTL_MS) {
    recentHeadersMap.delete(url)
    return undefined
  }
  return entry.headers
}

/**
 * 浏览器身份头兜底（UA / Accept-Language）
 *
 * 没有捕获到请求头快照时（例如 SW 刚重启、下载来自未经过 webRequest 的通道），
 * 至少要把浏览器 UA 与语言带给下载客户端，否则大量站点会直接拒绝请求或返回 HTML。
 */
function buildBrowserIdentityHeaders(): Record<string, string> {
  const headers: Record<string, string> = {}
  if (typeof navigator === 'undefined') return headers
  if (navigator.userAgent) headers['User-Agent'] = navigator.userAgent
  const langs = navigator.languages?.length
    ? navigator.languages
    : navigator.language
      ? [navigator.language]
      : []
  if (langs.length > 0) {
    headers['Accept-Language'] = langs
      .map((lang, i) => (i === 0 ? lang : `${lang};q=${Math.max(0.1, 1 - i * 0.1).toFixed(1)}`))
      .join(',')
  }
  return headers
}

/**
 * 汇总下载所需的 Cookie
 *
 * 顺序：下载地址域 → 页面域。同名 Cookie 以「下载地址域」为准（跨域同名时
 * 目标服务器只认自己的那份），页面域的其它 Cookie 补齐——很多站点的下载接口
 * 依赖页面会话 Cookie（如 send.now 的分享会话），只查下载域名会全部丢失。
 */
async function collectRequestCookies(url: string, pageUrl?: string): Promise<string | undefined> {
  const pairs: string[] = []
  const seenNames = new Set<string>()
  for (const target of [url, pageUrl]) {
    if (!target || !/^https?:\/\//i.test(target)) continue
    try {
      const list = await chrome.cookies.getAll({ url: target })
      for (const cookie of list) {
        if (seenNames.has(cookie.name)) continue
        seenNames.add(cookie.name)
        pairs.push(`${cookie.name}=${cookie.value}`)
      }
    } catch {
      // 无 cookies 权限或 URL 非法
    }
  }
  return pairs.length > 0 ? pairs.join('; ') : undefined
}

/** 下载接管状态（background → content script 的 downloadPushed 消息载荷） */
interface DownloadPushPayload {
  readonly status: 'success' | 'queued' | 'pending_confirm' | 'unconfirmed' | 'failed'
  readonly fileName: string
  readonly client: string
  readonly message?: string | undefined
}

/**
 * 把接管状态回传给发起下载的页面显示 toast
 *
 * 下载可能由任意标签页发起（downloads.onCreated 只给 referrer，没有 tabId），
 * 优先定位 referrer 对应的标签页，定位不到时退回当前活跃标签页。
 */
async function sendDownloadPushedMessage(tabId: number, payload: DownloadPushPayload): Promise<void> {
  const message = { type: 'downloadPushed', payload }
  if (tabId >= 0) {
    try {
      await chrome.tabs.get(tabId)
      await chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => undefined)
      return
    } catch {
      // 标签页已关闭，退回活跃标签页
    }
  }
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    if (activeTab?.id != null) {
      await chrome.tabs.sendMessage(activeTab.id, message, { frameId: 0 }).catch(() => undefined)
    }
  } catch {
    // 无可回传的标签页
  }
}

function notifyDownloadPushed(tabId: number, payload: DownloadPushPayload): void {
  void sendDownloadPushedMessage(tabId, payload).catch(() => undefined)
}

/**
 * 通过 referrer 定位发起下载的标签页（找不到返回 -1）
 *
 * 不能用 `chrome.tabs.query({ url: referrer })`：该参数按 match pattern 解析，
 * 带 query string 的 URL（`?a=1&b=2`）不是合法 pattern 会抛错。这里改为
 * 遍历标签页做「完全相等 → 同源」两级匹配。
 */
async function resolveSourceTabId(referrer: string | undefined): Promise<number> {
  if (!referrer || !/^https?:\/\//i.test(referrer)) return -1
  let refOrigin: string
  try {
    refOrigin = new URL(referrer).origin
  } catch {
    return -1
  }
  try {
    const tabs = await chrome.tabs.query({})
    const exact = tabs.find((tab) => tab.id != null && tab.url === referrer)
    if (exact?.id != null) return exact.id
    const sameOrigin = tabs.find((tab) => {
      if (tab.id == null || !tab.url) return false
      try {
        return new URL(tab.url).origin === refOrigin
      } catch {
        return false
      }
    })
    if (sameOrigin?.id != null) return sameOrigin.id
  } catch {
    // tabs 查询失败
  }
  return -1
}

/** 取消浏览器原生下载条目（扩展已接管），并清理下载列表中的残留 */
function cancelBrowserDownload(downloadId: number): Promise<void> {
  return new Promise((resolve) => {
    chrome.downloads.cancel(downloadId, () => {
      const cancelError = chrome.runtime.lastError
      if (cancelError) {
        // 下载可能已经完成（小文件秒落盘），此时取消无效但仍需清理列表
        logger.warn('[sniffer] cancel browser download failed, id:', downloadId, cancelError.message)
      } else {
        logger.info('[sniffer] browser download canceled (handed off to download client), id:', downloadId)
      }
      chrome.downloads.erase({ id: downloadId }, () => {
        void chrome.runtime.lastError
        resolve()
      })
    })
  })
}

function pruneHandoffDedupe(now: number): void {
  pruneHandoffRecords(handoffDedupeMap, now)
}

/**
 * 浏览器下载自动接管（downloads.onCreated）
 *
 * 为什么以 downloads.onCreated 作为触发点：
 *   - 只有浏览器真正开始下载时才会触发；页面被动加载的子资源（图片/JS/接口轮询）
 *     永远不会命中，从根上避免「用户仅浏览页面就被下载客户端接管」
 *   - onHeadersReceived 阶段的嗅探只负责「是否进入媒体面板」，不负责推送
 *   - 覆盖范围完整：普通文件、媒体文件、URL 无扩展名的分享页下载链接（如 send.now）
 *     都统一走这里，不再依赖扩展名白名单猜意图
 *
 * 裁决规则见 `decideDownloadHandoff`（纯函数，有单元测试覆盖）；
 * 本函数只负责 IO：取配置 / 定位来源标签页 / 推送 / 取消浏览器下载 / 回传状态。
 */
async function autoHandoffDownload(item: chrome.downloads.DownloadItem): Promise<void> {
  const url = item.finalUrl || item.url
  const now = Date.now()
  pruneHandoffDedupe(now)

  const pushConnected = !!getPushClient()?.isConnected()
  // 同步缓存：`initCachedDownloadConfig()` 在 startSniffer 之前已 await 完成，
  // 之后由 storage.onChanged 实时同步，因此这里读到的配置与 storage 一致；
  // 用同步读还能保证「裁决 + 占位」在任何 await 之前完成，消除并发事件竞态
  const cfg = getCachedDownloadConfig()
  const decision = decideDownloadHandoff({
    url,
    mime: item.mime || '',
    byExtensionId: item.byExtensionId,
    deleteKeyDown: getDeleteKeyDown(),
    pushConnected,
    client: cfg.client,
    lastHandoffAt: handoffDedupeMap.get(url),
    now,
  })
  const clientLabel = pushConnected ? 'velo' : cfg.client
  const rawName = item.filename ? item.filename.split(/[\\/]/).pop() ?? '' : ''

  if (decision === 'keep-browser') {
    logger.debug('[sniffer] keep browser download:', url.slice(0, 80), 'mime:', item.mime || '-', 'client:', cfg.client)
    return
  }

  if (decision === 'cancel-duplicate') {
    // 同一 URL 的重复下载（连点、站点一次触发多个下载）：先到的那次已负责推送，
    // 这里直接取消浏览器条目，避免 velo 侧重复建任务、浏览器重复落盘
    logger.info('[sniffer] download already handed off recently, cancel duplicate browser download:', url.slice(0, 80))
    await cancelBrowserDownload(item.id)
    notifyDownloadPushed(-1, { status: 'success', fileName: rawName, client: clientLabel })
    return
  }

  // 先占位再推送：并发的同 URL 下载在推送返回前就能被识别为重复，避免竞态导致多次推送
  handoffDedupeMap.set(url, now)
  logger.info('[sniffer] auto handoff download:', 'url:', url.slice(0, 100), 'client:', clientLabel, 'mime:', item.mime || '-')

  const tabId = await resolveSourceTabId(item.referrer)
  let pageUrl: string | undefined = item.referrer || undefined
  let title: string | undefined
  if (tabId >= 0) {
    try {
      const tab = await chrome.tabs.get(tabId)
      title = tab.title || undefined
      pageUrl = tab.url || pageUrl
    } catch {
      // 标签页已关闭
    }
  }

  const cookies = await collectRequestCookies(url, pageUrl)
  // 认证头：优先用浏览器真实发出的请求头快照（重定向时最终 URL 可能没有快照，
  // 再退回原始 URL 的快照），缺失项用浏览器身份头兜底。
  // Accept 缺省补 `*/*`（与 aria2/curl 默认一致），避免服务器按内容协商返回 HTML。
  const captured = takeRecentRequestHeaders(url) ?? takeRecentRequestHeaders(item.url)
  const requestHeaders: Record<string, string> = {
    ...buildBrowserIdentityHeaders(),
    ...captured,
  }
  if (!requestHeaders['Accept']) requestHeaders['Accept'] = '*/*'

  // 普通下载的文件名以下载地址末段为第一优先级（见 resolvePlainDownloadFileName），
  // 页面标题/分享短码只作为兜底；全部无信息量时返回 undefined，交给桌面端按
  // Content-Disposition / 自身规则命名，避免把分享短码写进文件名
  const fileName = resolvePlainDownloadFileName({ url, suggestedName: rawName, pageTitle: title })
  // toast 展示用：解析失败时退回浏览器建议名，至少让用户看到自己点的那个条目
  const displayName = fileName ?? rawName

  try {
    const result = await sendToDownloadClient(url, fileName, {
      contentType: item.mime || undefined,
      pageUrl,
      cookies,
      title,
      requestHeaders,
      contentLength: item.totalBytes > 0 ? String(item.totalBytes) : undefined,
      fileNameIsFinal: true,
    })
    // 「未确认」同样不能放回浏览器：桌面端可能已建任务，浏览器再落盘就是重复下载
    if (!result.success && !result.unconfirmed) {
      // 推送明确失败 → 撤销占位，浏览器下载继续，后续再点同一链接可以重新接管
      handoffDedupeMap.delete(url)
      logger.warn('[sniffer] auto handoff failed, keep browser download:', result.message, url.slice(0, 80))
      notifyDownloadPushed(tabId, { status: 'failed', fileName: displayName, client: clientLabel, message: result.message })
      return
    }
    handoffDedupeMap.set(url, Date.now())
    await cancelBrowserDownload(item.id)
    if (result.unconfirmed) {
      notifyDownloadPushed(tabId, { status: 'unconfirmed', fileName: displayName, client: clientLabel, message: result.message })
    } else if (result.queued) {
      notifyDownloadPushed(tabId, { status: 'queued', fileName: displayName, client: clientLabel, message: result.message })
    } else if (result.pending) {
      notifyDownloadPushed(tabId, { status: 'pending_confirm', fileName: displayName, client: clientLabel, message: result.message })
    } else {
      notifyDownloadPushed(tabId, { status: 'success', fileName: displayName, client: clientLabel })
    }
  } catch (e) {
    handoffDedupeMap.delete(url)
    logger.warn('[sniffer] auto handoff error, keep browser download:', (e as Error).message, url.slice(0, 80))
    notifyDownloadPushed(tabId, { status: 'failed', fileName: displayName, client: clientLabel, message: (e as Error).message })
  }
}

export function startSniffer(): void {
  if (initialized) return
  initialized = true

  onBeforeRequestListener = (details: chrome.webRequest.OnBeforeRequestDetails): chrome.webRequest.BlockingResponse | undefined => {
    // 只按 tabId 过滤，不要求 frameId >= 0：
    //   - 页面主文档 / iframe 发起的请求：tabId >= 0，frameId >= 0
    //   - 专用 Web Worker 发起的请求（央视 live.worker.js 等）：tabId 归属所在标签页，
    //     但 frameId 可能是 -1（请求不直接属于某个 frame）。旧实现把这类请求整体丢弃，
    //     导致 Worker 内拉取的 m3u8 完全嗅探不到，HLS 广告检测链路彻底断开。
    //   - 扩展自身 / Service Worker 请求：tabId 恒为 -1，仍然被排除
    if (details.tabId < 0) return undefined
    if (!details.url) return undefined

    const protocol = getProtocol(details.url)

    // === FTP 协议嗅探（NDM bg.js W.N 行 266-271 100% 移植） ===
    // NDM: if ("ftp" == R(a.url)) { if (K(a.url) && !B) { ...this.I(b); return {redirectUrl:"javascript:"} } }
    //
    // Chrome 已弃用原生 FTP，但扩展仍能拦截 ftp:// URL。我们把 FTP URL 当作
    // 普通下载项推送到 tabMediaMap（task 要求：将 FTP URL 当作普通下载项推送）。
    //   - 解析 URL 末段为 fileName（NDM K 函数：aa 正则提取 path 末段）
    //   - 取扩展名匹配 NDM H 正则 或 非媒体下载白名单
    //   - 命中即 addMediaItemExternal
    //   - Delete 键按下：不推送（让浏览器尝试打开 FTP 目录）
    //   - 不返回 redirectUrl（Chrome 不主动下载 FTP，无需取消）
    if (protocol === 'ftp') {
      if (getDeleteKeyDown()) return undefined
      handleFtpOrFileRequest(details, 'ftp')
      return undefined
    }

    // === file:// 本地文件嗅探（task 要求） ===
    // 与 FTP 同理：从 URL 解析 fileName + ext，推送到 tabMediaMap。
    // 不返回 redirectUrl（file:// 浏览器不会主动下载，只是页面加载）。
    if (protocol === 'file') {
      if (getDeleteKeyDown()) return undefined
      handleFtpOrFileRequest(details, 'file')
      return undefined
    }

    // === http/https 协议：记录 pending request ===
    // NDM bg.js W.N else 分支：b=a.requestId; c=this.j[b]||{...}; "POST"==method && (c.ea=requestBody); c.isKeyDown=B
    //
    // 这里我们保存原始 requestBody 对象供 onBeforeSendHeaders 阶段重解析
    // （formData 模式需要 Content-Type 才能正确解析 boundary / urlencoded 编码）
    if (protocol !== 'http' && protocol !== 'https') return undefined

    let requestBody: string | undefined
    const rawRequestBody = details.requestBody
    if (details.method === 'POST' && rawRequestBody) {
      // 先尝试用 undefined CT 解析（仅 raw 模式有效；formData 模式需 onBeforeSendHeaders 拿到 CT 后再解析）
      try {
        const parsed = parseRequestBody(rawRequestBody, undefined)
        if (parsed) requestBody = parsed
      } catch {
        // ignore parse error
      }
    }

    pendingRequests.set(details.requestId, {
      url: details.url,
      method: details.method,
      resourceType: details.type,
      tabId: details.tabId,
      frameId: details.frameId,
      generation: tabGenerationMap.get(details.tabId) ?? 0,
      isKeyDown: getDeleteKeyDown(),
      protocol,
      rawRequestBody,
      requestBody,
    })
    return undefined
  }
  chrome.webRequest.onBeforeRequest.addListener(
    onBeforeRequestListener as (details: chrome.webRequest.OnBeforeRequestDetails) => chrome.webRequest.BlockingResponse | undefined,
    { urls: [...URL_FILTERS] },
    ['requestBody'],
  )

  // 记录请求头 — 收集 User-Agent + x-* 自定义头 + 关键认证头供下载客户端使用
  // 确保推送下载时携带完整页面认证信息，使"看见即可下载"
  //
  // NDM bg.js W.O（行 264）：同时把全局 Delete 键状态 B 快照到 per-request 的 isKeyDown 字段
  // 这样请求中途 Delete 键状态变化不会影响该请求的拦截决策
  // （在 onHeadersReceived 阶段读取 pending.isKeyDown 决定是否跳过）
  onBeforeSendHeadersListener = (details: chrome.webRequest.OnBeforeSendHeadersDetails): undefined => {
    const authHeaders: Record<string, string> = {}
    if (details.requestHeaders) {
      for (const h of details.requestHeaders) {
        const lower = h.name.toLowerCase()
        // 记录浏览器真实发出的认证头，供普通下载接管时原样透传：
        // UA/Accept/Accept-Language 决定服务器返回内容，x-*/Authorization 常见于
        // 防盗链与私有下载接口（如 x-requested-with、x-csrf-token、Bearer 令牌）
        if (
          lower === 'user-agent'
          || lower.startsWith('x-')
          || lower === 'authorization'
          || lower === 'accept'
          || lower === 'accept-language'
          || lower === 'referer'
          || lower === 'origin'
        ) {
          authHeaders[h.name] = h.value ?? ''
        }
      }
    }
    if (/^https?:/i.test(details.url) && Object.keys(authHeaders).length > 0) {
      rememberRequestHeaders(details.url, authHeaders)
    }

    const pending = pendingRequests.get(details.requestId)
    if (!pending) return undefined
    let requestContentType: string | undefined
    if (details.requestHeaders) {
      for (const h of details.requestHeaders) {
        // 提取 POST body 的 Content-Type（NDM bg.js T() 函数从请求头取 Content-Type）
        // 用于 multipart boundary 恢复
        if (h.name.toLowerCase() === 'content-type') {
          requestContentType = h.value ?? undefined
        }
      }
    }
    const finalRequestBodyContentType = requestContentType ?? pending.requestBodyContentType
    let finalRequestBody = pending.requestBody
    // 如果 POST body 之前没解析成功（contentType 缺失），现在有 ContentType 时重新解析
    // （多见于 formData 模式，需要 ContentType 提取 boundary）
    if (details.method === 'POST' && !finalRequestBody && pending.rawRequestBody) {
      try {
        const reparsed = parseRequestBody(pending.rawRequestBody, finalRequestBodyContentType)
        if (reparsed) finalRequestBody = reparsed
      } catch {
        // ignore
      }
    }
    pendingRequests.set(details.requestId, {
      ...pending,
      isKeyDown: getDeleteKeyDown(),
      requestHeaders: Object.keys(authHeaders).length > 0 ? authHeaders : pending.requestHeaders,
      requestBodyContentType: finalRequestBodyContentType,
      requestBody: finalRequestBody ?? pending.requestBody,
    })
    return undefined
  }
  chrome.webRequest.onBeforeSendHeaders.addListener(
    onBeforeSendHeadersListener as (details: chrome.webRequest.OnBeforeSendHeadersDetails) => undefined,
    { urls: [...URL_FILTERS] },
    ['requestHeaders'],
  )

  onHeadersReceivedListener = (details: chrome.webRequest.OnHeadersReceivedDetails): undefined => {
      const pending = pendingRequests.get(details.requestId)
      if (!pending) return undefined

      const currentGen = tabGenerationMap.get(pending.tabId) ?? 0
      if (pending.generation < currentGen) {
        pendingRequests.delete(details.requestId)
        return undefined
      }

      try {
        const status = parseInt(details.statusLine?.split(' ')[1] ?? '0', 10) || 0

        // === NDM ba 重定向状态码跳过（301-308） ===
        // NDM bg.js: `ba=[301,302,303,307,308]`，行 194: `b.ca = 0 <= ba.indexOf(a)`
        // 命中重定向状态码时跳过唤探，避免对中间重定向响应重复触发 addMediaItem。
        // 旧实现对 3xx 也会触发 addMediaItem，可能重复唤探同一资源（301 → 200 两次唤探）。
        if (REDIRECT_STATUS_CODES.has(status)) {
          pendingRequests.delete(details.requestId)
          return undefined
        }

        if (status !== 200 && status !== 206) {
          pendingRequests.delete(details.requestId)
          return undefined
        }

        const headers = details.responseHeaders ?? []
        const contentType = getHeader(headers, 'Content-Type') ?? ''
        const contentDisposition = getHeader(headers, 'Content-Disposition') ?? ''
        const contentLength = getHeader(headers, 'Content-Length')
        const contentRange = getHeader(headers, 'Content-Range')

        let size = 0
        if (contentLength) size = parseInt(contentLength, 10) || 0
        if (contentRange) {
          const m = contentRange.match(/\/(\d+)$/)
          if (m) size = parseInt(m[1]!, 10) || size
        }

        const fileNameFromCD = extractFilenameFromCD(contentDisposition)
        const urlPath = getUrlPath(details.url)
        const urlFileName = extractFileNameFromPath(urlPath)

        // === NDM bg.js b.L = I[u] 取 MIME 表首个扩展名 ===
        // 从 Content-Type 反查扩展名（补足 URL/CD 无扩展名场景）
        // 例：URL 无后缀但 CT=application/pdf → ext=pdf
        const extFromCT = extFromContentType(contentType)

        // === 扩展名优先级：对齐 adclear_v6 (CD > URL)，MIME 仅作补充 ===
        // NDM 原版: b.g = b.O || b.P || b.s (MIME > CD > URL)
        // 但 MIME 优先对 m3u8 有致命问题：video/mp2t 映射到 TS|M3U8，
        // extFromContentType 返回 'ts'，导致 .m3u8 URL 被当作 TS 分片跳过。
        // adclear_v6 实际使用 CD > URL 优先级（不含 MIME），m3u8 始终正确识别。
        // 修复：URL 扩展名为 m3u8/m3u 时强制优先（这是 m3u8 检测最可靠的信号），
        // URL 扩展名为 m4s 时也强制优先（m4s 是 DASH CMAF 标志性扩展名，
        // CT 返回 video/mp4 会丢失 DASH 协议特征，导致 DASH 配对判定失败），
        // 其他情况仍用 MIME > CD > URL 优先级（对齐 NDM 原版）。
        const extFromCD = fileNameFromCD ? getExt(fileNameFromCD) : ''
        const extFromUrl = getExt(urlFileName)
        const isPlaylistUrlExt = /^(?:m3u8|m3u)$/i.test(extFromUrl)
        const isDashUrlExt = /^m4s$/i.test(extFromUrl)
        const ext = (isPlaylistUrlExt || isDashUrlExt) ? extFromUrl : (extFromCT || extFromCD || extFromUrl)

        // NDM shouldSkip 检查文件名末段 (req.l)，不是整个 pathname
        // 例：/json-assets/video.mp4 → urlFileName="video.mp4" → 不包含 ".json" → 跳过条件不命中
        // 例：/data.json → urlFileName="data.json" → 包含 ".json" → 命中跳过条件
        const lowerFileName = urlFileName.toLowerCase()
        if (
          lowerFileName.includes('manif') ||
          lowerFileName.includes('favicon.ico') ||
          lowerFileName.includes('pem.msg') ||
          lowerFileName.endsWith('.wasm') ||
          lowerFileName.includes('.json') ||
          lowerFileName.endsWith('.dict')
        ) {
          pendingRequests.delete(details.requestId)
          return undefined
        }
        if (pending.resourceType === 'image' && /^image\//i.test(contentType)) {
          pendingRequests.delete(details.requestId)
          return undefined
        }
        if (ext && !MEDIA_EXT_RE.test(ext) && NON_DOWNLOAD_EXT_RE.test(ext) && !isNonMediaDownloadExt(ext)) {
          pendingRequests.delete(details.requestId)
          return undefined
        }
        // === NDM bg.js: json 排除（扩展名 + MIME 反查 + CD 扩展名） ===
        // NDM: P(b.O.toLowerCase(), "json") || P(b.P.toLowerCase(), "json")
        // 即从 Content-Type 反查的扩展名或 Content-Disposition 中的扩展名是 json 也排除
        if ((ext && ext.toLowerCase() === 'json') || (extFromCT && extFromCT.toLowerCase() === 'json') || (extFromCD && extFromCD.toLowerCase() === 'json')) {
          pendingRequests.delete(details.requestId)
          return undefined
        }
        // === NDM bg.js: DCLK-AdSvr 排除（DoubleClick 广告服务器） ===
        // NDM: "DCLK-AdSvr" != L(b.B, "Server")
        const serverHeader = getHeader(headers, 'Server') ?? ''
        if (serverHeader === 'DCLK-AdSvr') {
          pendingRequests.delete(details.requestId)
          return undefined
        }

        const isAttachment = /attachment/i.test(contentDisposition)
        const isVideoAudioCT = /^(?:video|audio)\//i.test(contentType) || /mpegurl/i.test(contentType) || /m3u8/i.test(contentType)
        const isForceDownloadCT = FORCE_DOWNLOAD_CT_RE.test(contentType)
        const isMediaExt = ext && MEDIA_EXT_RE.test(ext)
        // === NDM da 正则：F4F/MPEGTS/TS/MP2T 视为 HLS 分片 ===
        // 旧实现只判断 'ts' 单一字符串，遗漏 F4F/MPEGTS/MP2T。
        const isHlsSegment = ext && HLS_STREAMING_EXT_RE.test(ext)
        const isWhitelistExt = ext && isNonMediaDownloadExt(ext)

        // === CT 矛盾过滤：伪下载 URL 防御 ===
        // URL 路径带文件扩展名（如 .rar/.zip）但服务端返回 text/html 等页面类型，
        // 且无 Content-Disposition: attachment → 这是 HTML 引导页，不是真实文件下载。
        // 典型场景：megaup.net/mediafire 等网盘的引导页 URL 带目标文件扩展名，
        // 但实际返回 HTML 页面，真实下载链接嵌在页面内需用户点击。
        // 不过滤 isAttachment=true 的情况：CD:attachment 是服务端明确表示"这是下载"的信号，
        // 即使 CT 是 text/html 也可能是动态生成的下载页（如 PHP 输出文件流但 CT 写错）。
        const isPageContentType = PAGE_CONTENT_TYPE_RE.test(contentType)
        if (isPageContentType && !isAttachment && isWhitelistExt) {
          logger.info('[sniffer] CT contradiction: URL ext=', ext, 'but CT=', contentType.split(';')[0], '— skipping (HTML landing page, not real download):', pending.url.slice(0, 80))
          pendingRequests.delete(details.requestId)
          return undefined
        }

        // === NDM da 正则：强制走 HLS 解析路径的扩展名（非分片） ===
        // NDM bg.js: `da=/^(?:FLV|AVI|MPG|MPE|WMV|QT|MOV|RM|RAM|WMA|MID|MIDI|AAC|MKV|RMVB)$/i`
        // 当 resourceType 是 _frame 或不在 z=["object","xmlhttprequest","media","other"] 中时，
        // da.test(ext) 命中也嗅探（如 iframe 中加载的 .flv/.avi 等）
        const DA_EXT_RE = /^(?:FLV|AVI|MPG|MPE|WMV|QT|MOV|RM|RAM|WMA|MID|MIDI|AAC|MKV|RMVB)$/i
        const isDaExt = ext && DA_EXT_RE.test(ext)

        // === NDM 嗅探条件链（完整移植自 bg.js V.V 行 775-776） ===
        // NDM: n || "other"==b.type && B.test(b.g) || (b.R||!g) && da.test(b.g) || (b.R||"other"==b.type) && (k&&!r || ba.test(p) || b.g&&!B.test(b.g)&&!ca.test(b.g))
        // 其中：
        //   n = main_frame && B.test(ext) && !C.test(ext) — 主帧加载的媒体
        //   b.R = O(f, "_frame") — resourceType 含 _frame
        //   g = 0 <= z.indexOf(f) — resourceType 在标准嗅探类型中
        //   k = VTT/SRT 字幕
        //   r = js/txt/dict 排除
        //   ba = 强制下载 CT
        //   ca = 非下载扩展名
        const isMainFrame = pending.resourceType === 'main_frame'
        const isSubFrame = pending.resourceType === 'sub_frame'
        // NDM req.R = O(f, "_frame") — resourceType 以 _frame 结尾，仅 sub_frame，不含 main_frame
        const isFrameOnly = isSubFrame
        const isStandardSniffType = ['object', 'xmlhttprequest', 'media', 'other'].includes(pending.resourceType)
        const isSubtitle = ext && /^(?:vtt|srt)$/i.test(ext)
        const isJsTxtDict = ext && /^(?:js|txt|dict)$/i.test(ext)
        const isUnknownExt = ext && !MEDIA_EXT_RE.test(ext) && !NON_DOWNLOAD_EXT_RE.test(ext) && !isNonMediaDownloadExt(ext)

        // NDM 条件 1: main_frame 媒体（直接打开 .mp4 URL 等）
        const condMainFrameMedia = isMainFrame && isMediaExt && !isHlsSegment
        // NDM 条件 2: other 类型 + 媒体扩展名
        const condOtherMedia = pending.resourceType === 'other' && isMediaExt
        // NDM 条件 3: (仅 sub_frame 或 非标准类型) + da 扩展名 — NDM req.R 仅含 sub_frame
        const condFrameDa = (isFrameOnly || !isStandardSniffType) && isDaExt
        // NDM 条件 4: (仅 sub_frame 或 other) + (字幕非js/txt/dict 或 强制下载CT 或 未知扩展名) — NDM req.R 仅含 sub_frame
        const condFrameMisc = (isFrameOnly || pending.resourceType === 'other') && (
          (isSubtitle && !isJsTxtDict) || isForceDownloadCT || isUnknownExt
        )

        const sniffable =
          !isHlsSegment &&
          (isMediaExt ||
            isAttachment ||
            isForceDownloadCT ||
            isVideoAudioCT ||
            isWhitelistExt ||
            condMainFrameMedia ||
            condOtherMedia ||
            condFrameDa ||
            condFrameMisc)

        if (!sniffable) {
          pendingRequests.delete(details.requestId)
          return undefined
        }

        // === NDM bg.js b.isKeyDown 检查（行 219） ===
        // Delete 键按下时跳过拦截，让浏览器原生下载（一次性绕过扩展）
        // NDM: `if(b.isKeyDown){delete this.j[c]; return}`
        if (pending.isKeyDown) {
          logger.info('[sniffer] Delete key pressed, skip interception:', pending.url.slice(0, 80))
          pendingRequests.delete(details.requestId)
          return undefined
        }

        // === 站点特殊嗅探器（NDM bg.js 100% 移植） ===
        // 这些 URL 模式由专门的嗅探器处理，不走常规媒体添加路径：
        //   - GoogleVideo /videoplayback：去除 range 参数后作为 DASH 流配对
        //   - YouTube player API POST：fetch watch 页提取 formats
        //   - Vimeo player JSON：fetch JSON 提取 progressive URL
        //   - Periscope JSON：fetch JSON 提取 hls_url
        // 命中后立即返回，避免重复添加为常规媒体项
        if (isGoogleVideoPlaybackUrl(pending.url, contentType)) {
          // NDM bg.js W.P：重建无 range 参数的 URL，按 ei 配对视/音频
          sniffGoogleVideoDash(pending.tabId, pending.url, contentType)
          logger.info('[sniffer] GoogleVideo DASH dispatched:', pending.url.slice(0, 80))
          pendingRequests.delete(details.requestId)
          return undefined
        }

        if (isYouTubePlayerApiPost(pending.url, pending.method, pending.frameId) && pending.requestBody) {
          // NDM bg.js：fetch watch 页提取 formats + adaptiveFormats
          void sniffYouTubeWatchPage(pending.tabId, pending.requestBody).catch((e) => {
            logger.warn('[sniffer] YouTube watch sniff failed:', (e as Error).message)
          })
          logger.info('[sniffer] YouTube watch page sniff dispatched:', pending.url.slice(0, 80))
          pendingRequests.delete(details.requestId)
          return undefined
        }

        if (isVimeoPlayerJsonUrl(pending.url, contentType)) {
          // NDM bg.js：fetch player.vimeo.com JSON 提取 progressive URL
          void sniffVimeoProgressiveJson(pending.tabId, pending.url).catch((e) => {
            logger.warn('[sniffer] Vimeo sniff failed:', (e as Error).message)
          })
          logger.info('[sniffer] Vimeo progressive JSON sniff dispatched:', pending.url.slice(0, 80))
          pendingRequests.delete(details.requestId)
          return undefined
        }

        if (isPeriscopeAccessUrl(pending.url)) {
          // NDM bg.js X json 模式：fetch JSON 提取 hls_url / https_hls_url
          void sniffPeriscopeJson(pending.tabId, pending.url).catch((e) => {
            logger.warn('[sniffer] Periscope sniff failed:', (e as Error).message)
          })
          logger.info('[sniffer] Periscope JSON sniff dispatched:', pending.url.slice(0, 80))
          pendingRequests.delete(details.requestId)
          return undefined
        }

        // === 非媒体下载：不进入媒体面板 ===
        // 白名单 ext / attachment / force-download CT 属于「下载资源」，不该出现在媒体面板里。
        // 是否被下载客户端接管不在这里决定：接管统一由 downloads.onCreated 裁决
        // （只有浏览器真正开始下载时才触发），嗅探阶段绝不主动推送，
        // 否则用户仅浏览页面就会被下载客户端接管。
        const isNonMediaDownload =
          (isWhitelistExt || isAttachment || isForceDownloadCT) &&
          !isMediaExt &&
          !isVideoAudioCT
        if (isNonMediaDownload) {
          logger.debug('[sniffer] non-media download, not added to media panel:', ext, pending.url.slice(0, 80))
          pendingRequests.delete(details.requestId)
          return undefined
        }

        // === NDM bg.js: 媒体大小阈值 — 小文件不嗅探 ===
        // NDM: `(!b["7"] || 512E3 < b["7"] || k)` — 媒体 < 512KB 不嗅探（字幕 k 除外）
        // 避免嗅探页面内嵌的短音频（如 UI 音效、提示音）等无意义的小媒体
        // NDM: `!("ASF" == b.g && 256E4 >= b["7"])` — ASF 且 < 2.5MB 也不嗅探
        // **关键豁免**: m3u8/m3u 播放列表通常只有几KB，必须始终嗅探，否则 HLS 广告过滤完全失效
        // **关键豁免**: m4s 是 DASH CMAF 标志性扩展名，B站等 audio m4s 可小至 100KB+，
        //   跳过会导致 DASH 音视频配对缺少 audio 轨，AV 合并下载项消失
        const isSubtitleExt = ext && /^(?:vtt|srt)$/i.test(ext)
        const isPlaylistExt = ext && /^(?:m3u8|m3u)$/i.test(ext)
        const isDashSegExt = ext && /^m4s$/i.test(ext)
        if (isMediaExt && !isSubtitleExt && !isPlaylistExt && !isDashSegExt && size > 0 && size < 512 * 1024) {
          logger.debug('[sniffer] media too small, skipping:', ext, size, 'bytes, url:', pending.url.slice(0, 80))
          pendingRequests.delete(details.requestId)
          return undefined
        }
        if (ext && ext.toUpperCase() === 'ASF' && size > 0 && size <= 2560000) {
          logger.debug('[sniffer] ASF too small, skipping:', size, 'bytes, url:', pending.url.slice(0, 80))
          pendingRequests.delete(details.requestId)
          return undefined
        }

        // === NDM bg.js: 非 m3u8 大文本 XHR 嗅探 ===
        // NDM: 非 m3u8/字幕/POST/vimeo/youtube/google，且是 txt/js XHR > 300KB 时也嗅探
        // 典型场景：某些网站通过 XHR 返回大段 JS/JSON 数据，实际是视频配置或播放列表
        const isTxtJsXhr = (ext && /^(?:txt|js)$/i.test(ext)) && pending.resourceType === 'xmlhttprequest'
        if (isTxtJsXhr && size > 0 && size <= 307200) {
          logger.debug('[sniffer] txt/js XHR too small, skipping:', ext, size, 'bytes, url:', pending.url.slice(0, 80))
          pendingRequests.delete(details.requestId)
          return undefined
        }

        // === 媒体下载：显示角标/面板，用户手动选择下载 ===
        const item: MediaItem = {
          id: details.requestId,
          url: pending.url,
          method: pending.method,
          resourceType: pending.resourceType,
          contentType: contentType.split(';')[0]!.trim(),
          contentDisposition: contentDisposition,
          size,
          fileName: fileNameFromCD || urlFileName,
          ext: ext.toLowerCase(),
          tabId: pending.tabId,
          detectedAt: Date.now(),
          requestBody: pending.requestBody,
          requestHeaders: pending.requestHeaders,
          generation: pending.generation,
        }

        addMediaItem(pending.tabId, item)
        logger.info('[sniffer] media detected:', item.ext, item.fileName, 'ct:', item.contentType, 'size:', item.size, 'tabId:', item.tabId, item.url.slice(0, 100))

        if ((ext.toLowerCase() === 'm3u8' || ext.toLowerCase() === 'm3u') && pending.tabId >= 0) {
          void (async () => {
            try {
              const tab = await chrome.tabs.get(pending.tabId).catch(() => null)
              const pageHost = tab ? extractDomain(tab.url ?? '') : ''
              if (!pageHost) return

              const delegation = await resolveHlsDelegation(tab?.url ?? '')
              const autoLearn = delegation.runMode === 'smart'
                && delegation.extensionEnabled
                && delegation.filterEnabled
                && !delegation.siteBlocked
              if (!autoLearn) return

              const learnedSites = (await settingsStore.get<Partial<Settings>>())?.hlsLearnedSites ?? []
              if (!isInList(learnedSites, pageHost)) {
                const learned = await addLearnedSite(pageHost)
                if (learned) logger.info('[hls-sites] auto-learned site:', pageHost)
              }
            } catch (e) {
              logger.warn('[hls-sites] auto-learn failed:', (e as Error).message)
            }
          })()

          if (_m3u8ProcessHandler) {
            logger.info('[sniffer][DIAG-0] dispatching m3u8 to processor, tabId:', pending.tabId, 'url:', pending.url.slice(0, 100))
            void _m3u8ProcessHandler(pending.url, pending.tabId, pending.requestHeaders)
          } else {
            // 处理器由 background.ts 在 startSniffer 之前注入，此处正常不可达。
            // 不做本地兜底处理：嗅探链路与页面 hook 链路必须共用同一处理入口，
            // 否则会出现两套各自缺少去重/超时预算的实现相互漂移。
            logger.warn('[sniffer] m3u8 processor not injected, drop m3u8:', pending.url.slice(0, 100))
          }
        }
      } catch (e) {
        logger.warn('[sniffer] onHeadersReceived failed:', (e as Error).message)
      } finally {
        pendingRequests.delete(details.requestId)
      }
      return undefined
    }
  chrome.webRequest.onHeadersReceived.addListener(
    onHeadersReceivedListener as (details: chrome.webRequest.OnHeadersReceivedDetails) => undefined,
    { urls: [...URL_FILTERS] },
    ['responseHeaders'],
  )

  chrome.webRequest.onCompleted.addListener(
    ((details: chrome.webRequest.OnCompletedDetails): undefined => {
      pendingRequests.delete(details.requestId)
      return undefined
    }) as (details: chrome.webRequest.OnCompletedDetails) => undefined,
    { urls: [...URL_FILTERS] },
  )
  chrome.webRequest.onErrorOccurred.addListener(
    ((details: chrome.webRequest.OnErrorOccurredDetails): undefined => {
      pendingRequests.delete(details.requestId)
      return undefined
    }) as (details: chrome.webRequest.OnErrorOccurredDetails) => undefined,
    { urls: [...URL_FILTERS] },
  )

  chrome.tabs.onRemoved.addListener(async (tabId) => {
    tabMediaMap.delete(tabId)
    tabGenerationMap.delete(tabId)
    // P1-6: 同步清理 hlsLastCleaned 中该 tab 的缓存，避免长期累积膨胀
    try {
      const CLEANED_KEY = 'hlsLastCleaned'
      const all = (await persistentStorage.get<Record<string, unknown>>(CLEANED_KEY)) ?? {}
      if (String(tabId) in all) {
        delete all[String(tabId)]
        await persistentStorage.set(CLEANED_KEY, all)
      }
    } catch { /* ignore */ }
  })

  // webNavigation.onCommitted — 全页面导航时清理该 tab 的 HLS cleaned context + 媒体列表
  // 覆盖：地址栏输入、链接点击、前进后退、JS location 赋值等所有导航类型
  // SPA pushState/replaceState 不触发 onCommitted，由下面的 onHistoryStateUpdated 处理
  chrome.webNavigation.onCommitted.addListener((details) => {
    if (details.tabId >= 0 && details.frameId === 0) {
      const tabId = details.tabId
      const prevGen = tabGenerationMap.get(tabId) ?? 0
      tabGenerationMap.set(tabId, prevGen + 1)
      tabMediaMap.delete(tabId)
      void (async () => {
        try {
          const CLEANED_KEY = 'hlsLastCleaned'
          const all = (await persistentStorage.get<Record<string, unknown>>(CLEANED_KEY)) ?? {}
          if (String(tabId) in all) {
            delete all[String(tabId)]
            await persistentStorage.set(CLEANED_KEY, all)
          }
        } catch { /* ignore */ }
      })()
      logger.info('[sniffer] page navigation committed: tabId:', tabId, 'url:', details.url.slice(0, 80), 'generation:', prevGen, '→', prevGen + 1)
    }
  })

  // webNavigation.onHistoryStateUpdated — SPA 路由变化时递增代际号并通知 player-panel 刷新
  // **不再清空 tabMediaMap**：旧项保留在 map 中但标记为旧代际，pairDashItems/getMediaItems
  //   通过 generation 过滤只返回当前代际的项。这避免了 SPA 导航后浏览器不重新请求
  //   已缓存的 video m4s 导致只剩 1 个 audio 候选项无法配对的问题。
  //   旧代际项在 getMediaItems 返回时被过滤掉，对用户不可见。
  chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
    if (details.tabId >= 0) {
      const tabId = details.tabId
      const prevGen = tabGenerationMap.get(tabId) ?? 0
      tabGenerationMap.set(tabId, prevGen + 1)
      // SPA 路由变化 → 清理该 tab 的 HLS cleaned context（旧页面的 m3u8 不再有效）
      void (async () => {
        try {
          const CLEANED_KEY = 'hlsLastCleaned'
          const all = (await persistentStorage.get<Record<string, unknown>>(CLEANED_KEY)) ?? {}
          if (String(tabId) in all) {
            delete all[String(tabId)]
            await persistentStorage.set(CLEANED_KEY, all)
          }
        } catch { /* ignore */ }
      })()
      logger.info('[sniffer] SPA navigation: tabId:', tabId, 'generation:', prevGen, '→', prevGen + 1)
      void chrome.tabs.sendMessage(tabId, { type: 'pageUrlChanged', url: details.url }).catch(() => {})
    }
  })

  // downloads.onCreated — 浏览器下载自动接管
  // 只有「浏览器真正开始下载」才会触发，页面被动加载的子资源不会命中，
  // 因此这里可以放心接管：用户主动点击下载链接 → 推送下载客户端 → 取消浏览器下载。
  // 判定细节见 autoHandoffDownload 的裁决顺序注释。
  onDownloadCreatedListener = (item) => {
    void autoHandoffDownload(item).catch((e) => {
      logger.warn('[sniffer] autoHandoffDownload failed:', (e as Error).message)
    })
  }
  chrome.downloads.onCreated.addListener(onDownloadCreatedListener)

  // action.onClicked — 工具栏开关嗅探 (移植自 NDM bg.js V.M + task #8)
  // NDM 行为：点击图标 → 切换 badge 显隐 → 广播给当前 tab 所有 content script
  // velo-extension 有 popup 时此 listener 不触发；移除 popup 后才生效
  // 为兼容两种情况，同时提供：
  //   1. 此 listener（用户未配置 popup 时生效）
  //   2. popup 中 "切换显隐" 按钮通过 velo-toggle-visibility handler 调用相同逻辑
  chrome.action.onClicked.addListener(async (tab) => {
    if (!tab.id || tab.id < 0) return
    // 读取当前显隐状态（从 storage.local 读 ShowMediaPanel，与 NDM 一致）
    const stored = await chrome.storage.local.get(['ShowMediaPanel'])
    const currentVisible = stored.ShowMediaPanel !== -1
    const newVisible = !currentVisible
    await chrome.storage.local.set({ ShowMediaPanel: newVisible ? 1 : -1 })
    // 广播给当前 tab 所有 frames（task #8: 折叠/展开所有 badge）
    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: 'veloVisibilityChanged',
        payload: { visible: newVisible },
      })
    } catch {
      // content script 未注入 — 忽略
    }
    logger.info('[sniffer] toolbar icon clicked, visibility toggled to:', newVisible, 'tabId:', tab.id)
  })

  // storage.onChanged — 配置变化实时响应 (移植自 NDM bg.js)
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.hlsFilterConfig) {
      logger.info('[sniffer] hlsFilterConfig changed, will use new config on next m3u8')
    }
  })

  logger.info('[sniffer] webRequest + webNavigation + downloads listeners started')
}

export function stopSniffer(): void {
  if (!initialized) return
  initialized = false

  if (onBeforeRequestListener) {
    chrome.webRequest.onBeforeRequest.removeListener(
      onBeforeRequestListener as (details: chrome.webRequest.OnBeforeRequestDetails) => chrome.webRequest.BlockingResponse | undefined,
    )
    onBeforeRequestListener = null
  }
  if (onBeforeSendHeadersListener) {
    chrome.webRequest.onBeforeSendHeaders.removeListener(
      onBeforeSendHeadersListener as (details: chrome.webRequest.OnBeforeSendHeadersDetails) => undefined,
    )
    onBeforeSendHeadersListener = null
  }
  if (onHeadersReceivedListener) {
    chrome.webRequest.onHeadersReceived.removeListener(
      onHeadersReceivedListener as (details: chrome.webRequest.OnHeadersReceivedDetails) => undefined,
    )
    onHeadersReceivedListener = null
  }
  if (onDownloadCreatedListener) {
    chrome.downloads.onCreated.removeListener(onDownloadCreatedListener)
    onDownloadCreatedListener = null
  }

  pendingRequests.clear()
  handoffDedupeMap.clear()
  logger.info('[sniffer] webRequest listeners removed, sniffer stopped')
}

export function isSnifferRunning(): boolean {
  return initialized
}

export function getMediaItems(tabId: number): MediaItem[] {
  const items = tabMediaMap.get(tabId)
  if (!items) return []
  const currentGen = tabGenerationMap.get(tabId) ?? 0
  // 过滤旧代际项：SPA 导航后旧代际项对用户不可见
  // 延迟清理：仅当当前代际有新项时才清理旧项，避免 SPA 导航后新请求未到达时面板闪空
  const currentGenItems = items.filter((item) => item.generation === undefined || item.generation >= currentGen)
  if (currentGen > 0 && currentGenItems.length > 0) {
    // 当前代际已有新项，可以安全清理旧代际项
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!
      if (item.generation !== undefined && item.generation < currentGen) {
        items.splice(i, 1)
      }
    }
  }
  return currentGenItems
}

export function clearMediaItems(tabId: number): void {
  tabMediaMap.delete(tabId)
}

/**
 * 外部添加媒体项的可选元数据
 *
 * 用于站点特殊嗅探器（YouTube DASH / GoogleVideo DASH）标记音视频角色，
 * 使 player-panel 能正确显示"合并下载 (V+A)"按钮。
 */
export interface AddMediaItemOptions {
  /** DASH 音视频角色（video/audio），设置后会被 player-panel 当作 DASH 配对项 */
  readonly dashRole?: DashRole | undefined
  /** DASH 配对组 ID，同一视频的视/音频共享同一 groupId */
  readonly dashGroupId?: string | undefined
  /** Content-Type（可选，用于下载客户端的认证头构建） */
  readonly contentType?: string | undefined
  /** 文件大小（可选） */
  readonly size?: number | undefined
}

/**
 * 外部添加媒体项（站点特殊抓取 content script 调用）
 *
 * 用于 NDM bg.js + ct.js 移植的站点嗅探器（YouTube / Vimeo / Facebook / Periscope /
 * GoogleVideo DASH）将解析出的媒体项推送到 tab 媒体列表。
 *
 * 与 webRequest 路径的 `addMediaItem` 区别：
 *   - 无 Content-Disposition / Content-Length 等响应头信息
 *   - 可携带 dashRole + dashGroupId 标记 DASH 配对关系（YouTube / GoogleVideo DASH）
 *
 * 去重策略：精确 URL 匹配（与 addMediaItem 一致），同一 URL 不重复添加。
 */
export function addMediaItemExternal(
  tabId: number,
  url: string,
  label: string,
  ext: string,
  options?: AddMediaItemOptions,
): void {
  const item: MediaItem = {
    id: `external-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    url,
    method: 'GET',
    resourceType: 'external',
    contentType: options?.contentType ?? '',
    contentDisposition: '',
    size: options?.size ?? 0,
    fileName: label,
    ext: ext.toLowerCase(),
    tabId,
    detectedAt: Date.now(),
    dashRole: options?.dashRole,
    dashGroupId: options?.dashGroupId,
    generation: tabGenerationMap.get(tabId) ?? 0,
  }
  let list = tabMediaMap.get(tabId)
  if (!list) {
    list = []
    tabMediaMap.set(tabId, list)
  }
  if (list.some((m) => m.url === url)) return
  list.push(item)
  if (list.length > MAX_PER_TAB) {
    list.splice(0, list.length - MAX_PER_TAB)
  }
}

function addMediaItem(tabId: number, item: MediaItem): void {
  let list = tabMediaMap.get(tabId)
  if (!list) {
    list = []
    tabMediaMap.set(tabId, list)
  }
  // 精确 URL 去重
  if (list.some((m) => m.url === item.url)) {
    logger.info('[sniffer] dedup: exact URL match, skipped:', item.url.slice(0, 80))
    return
  }
  // URL 路径去重（忽略 query 参数差异，避免同一资源因 CDN 参数不同被重复嗅探）
  try {
    const itemPath = new URL(item.url).pathname
    if (list.some((m) => {
      try { return new URL(m.url).pathname === itemPath } catch { return false }
    })) {
      logger.info('[sniffer] dedup: URL pathname match, skipped:', itemPath)
      return
    }
  } catch {
    // URL 解析失败，保留精确去重结果
  }
  // DASH 文件名去重：同一非通用文件名的 m4s 视为同一资源的不同 CDN 副本
  // 通用文件名（如 index.m4s）不去重，因为 video/audio 轨可能共享相同通用名
  if (item.ext === 'm4s' && item.fileName && !/^(?:index|video|audio|media)\.m4s$/i.test(item.fileName)) {
    if (list.some((m) => m.ext === 'm4s' && m.fileName === item.fileName)) {
      logger.info('[sniffer] dedup: m4s fileName match, skipped:', item.fileName)
      return
    }
  }
  list.push(item)
  if (list.length > MAX_PER_TAB) {
    list.splice(0, list.length - MAX_PER_TAB)
  }
}

function getHeader(headers: chrome.webRequest.HttpHeader[], name: string): string | undefined {
  const lower = name.toLowerCase()
  for (const h of headers) {
    if (h.name.toLowerCase() === lower) return h.value
  }
  return undefined
}

/**
 * 提取 URL 协议（小写，无 `:`）
 *
 * 移植自 NDM bg.js `R(a)` 函数：
 * ```js
 * function R(a) {
 *   return Q(a, "://") ? a.split("://", 1).shift().toLowerCase() || "" : "http"
 * }
 * ```
 *
 * NDM 行 22: 默认返回 "http"（兼容无协议前缀的相对 URL）
 * 我们用 URL 构造器解析，失败时回退到字符串 split（兼容 NDM 的 split("://") 行为）
 *
 * @param url 完整 URL
 * @returns 协议名（小写，如 'http'/'https'/'ftp'/'file'），失败返回 'http'
 */
function getProtocol(url: string): string {
  if (!url) return 'http'
  // 优先用 URL 解析（更严格，处理标准 URL）
  try {
    return new URL(url).protocol.replace(':', '').toLowerCase() || 'http'
  } catch {
    // 回退到 NDM 的 split("://") 方式（兼容非标准 URL）
    const idx = url.indexOf('://')
    if (idx > 0) {
      const proto = url.substring(0, idx).toLowerCase()
      return proto || 'http'
    }
    return 'http'
  }
}

/**
 * 处理 FTP / file:// 请求（在 onBeforeRequest 阶段登记媒体项，不走 onHeadersReceived）
 *
 * NDM bg.js W.N（行 266-271）FTP 分支：
 *   - 从 URL 提取 fileName（K 函数 = aa 正则提取 path 末段）
 *   - 创建下载描述符 + 推送到 NDM
 *   - 返回 {redirectUrl:"javascript:"} 取消浏览器请求
 *
 * velo-extension 实现（task 要求"将 FTP URL 当作普通下载项登记"）：
 *   - 提取 fileName + ext
 *   - 媒体扩展名 → addMediaItemExternal 登记到 tabMediaMap，等用户点击后下载
 *   - 非媒体下载白名单 → 直接跳过（不自动推送，交由浏览器处理）
 *   - 不返回 redirectUrl（Chrome 不会原生下载 FTP/file://，无需取消）
 *
 * @param details onBeforeRequest 事件详情
 * @param protocol 协议名（'ftp' 或 'file'）
 */
function handleFtpOrFileRequest(
  details: chrome.webRequest.OnBeforeRequestDetails,
  protocol: 'ftp' | 'file',
): void {
  try {
    const urlPath = getUrlPath(details.url)
    const fileName = extractFileNameFromPath(urlPath)
    const ext = getExt(fileName)

    if (!ext) {
      logger.debug('[sniffer]', protocol, 'URL has no ext, skip:', details.url.slice(0, 100))
      return
    }

    if (!MEDIA_EXT_RE.test(ext) && !isNonMediaDownloadExt(ext)) {
      logger.debug('[sniffer]', protocol, 'URL ext not in whitelist, skip:', ext)
      return
    }

    const contentType = mimeFromExt(ext)
    const tabId = details.tabId

    // 非媒体下载一律跳过：既不推送下载客户端，也不进入媒体面板
    if (isNonMediaDownloadExt(ext)) {
      logger.debug('[sniffer]', protocol, 'non-media download, skip:', ext, details.url.slice(0, 80))
      return
    }

    addMediaItemExternal(tabId, details.url, fileName, ext.toLowerCase(), {
      contentType: contentType || undefined,
    })

    logger.info(
      '[sniffer]', protocol, 'URL added as media item:',
      'ext:', ext,
      'fileName:', fileName,
      'tabId:', tabId,
      'url:', details.url.slice(0, 100),
    )
  } catch (e) {
    logger.warn('[sniffer] handleFtpOrFileRequest failed:', (e as Error).message)
  }
}

function extractFilenameFromCD(cd: string): string {
  const m = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i)
  return m ? m[1]! : ''
}

function getUrlPath(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return ''
  }
}

function extractFileNameFromPath(path: string): string {
  const lastSlash = path.lastIndexOf('/')
  if (lastSlash < 0) return path
  const name = path.slice(lastSlash + 1)
  try {
    return decodeURIComponent(name.split('?')[0] ?? '')
  } catch {
    return name.split('?')[0] ?? ''
  }
}

function getExt(fileName: string): string {
  if (!fileName) return ''
  const dot = fileName.lastIndexOf('.')
  if (dot < 0) return ''
  return fileName.slice(dot + 1)
}

// ============================================================================
// DASH 音视频配对
// ============================================================================

/** DASH 配对时间窗口（ms）：同一视频的音视频在 30 秒内嗅探到（B站等可能间隔较长） */
const DASH_PAIR_WINDOW_MS = 30000

/** URL 路径前缀相似度：取到倒数第 N 段作为前缀 */
const DASH_PREFIX_SEGMENTS = 3

/**
 * 提取 DASH 文件名前缀用于配对
 *
 * B站 DASH 文件名格式: {cid}-{quality}-{size}.m4s
 *   例: 42133030094-1-100026.m4s (audio) + 42133030094-1-30232.m4s (video)
 *   前缀: 42133030094-1 (cid + quality 相同 → 同一视频的音视频对)
 *
 * 通用格式: 取文件名中最后一个 `-` 之前的部分作为前缀
 *   例: xxx-yyy-zzz.m4s → xxx-yyy
 */
function getDashFileNamePrefix(fileName: string): string {
  const name = fileName.replace(/\.[^.]+$/, '')
  const lastDash = name.lastIndexOf('-')
  if (lastDash > 0) {
    return name.substring(0, lastDash)
  }
  return name
}

/**
 * 获取 URL 的路径前缀（去掉最后 N 段，用于配对相似度匹配）
 *
 * B站 DASH URL 示例:
 *   video: https://xy111xxyxplayvideo.bilivideo.com/xxx/xxx/xxx/index.m4s?...
 *   audio: https://xy111xxyxplayaudio.bilivideo.com/xxx/xxx/xxx/index.m4s?...
 * 共享前缀: /xxx/xxx/xxx (去掉域名差异和最后一段文件名)
 */
function getUrlPathPrefix(url: string, segments: number): string {
  try {
    const pathname = new URL(url).pathname
    const parts = pathname.split('/').filter(Boolean)
    const prefixParts = parts.slice(0, Math.max(0, parts.length - segments))
    return '/' + prefixParts.join('/')
  } catch {
    return ''
  }
}

/**
 * 判断 Content-Type 是否为 DASH 视频轨
 *
 * 匹配规则（按优先级）:
 *   1. 标准 video/* Content-Type (video/mp4, video/webm 等)
 *   2. 扩展名 m4s 且 URL 含 video 路径/域名关键字（排除 bilivideo.com 等误匹配）
 */
/**
 * 判断是否为 DASH 候选项（可能是 video 或 audio 轨）
 *
 * 严格判定：只有真正具备 DASH 协议特征的媒体才进入配对池。
 * 普通音视频文件（.mp4/.m4a/.mp3）和 HLS 分片（.ts/.m3u8）不参与配对。
 *
 * DASH 协议特征：
 *   1. 扩展名为 m4s — DASH CMAF (Common Media Application Format) 分片的标志性扩展名
 *   2. URL 明确含 DASH 特征（如 YouTube /videoplayback?itag=XXX）
 */
function isDashCandidate(item: MediaItem): boolean {
  const ct = item.contentType
  if (isDashVideoCT(ct, item.ext, item.url) || isDashAudioCT(ct, item.ext, item.url)) return true
  if (/^m4s$/i.test(item.ext)) return true
  if (item.url && /videoplayback/i.test(item.url) && /itag=\d+/i.test(item.url)) return true
  return false
}

/**
 * 判断 DASH 候选项的角色是否为 video 轨
 *
 * 仅在 isDashCandidate 为 true 的前提下调用。
 * 通过 CT + URL quality ID 区分音视频角色。
 * 注意：独立 .mp4 文件不经过此函数（isDashCandidate 已排除）。
 *
 * B站 DASH quality ID 规则：
 *   - 视频：100xxx（AV1）、200xxx（HEVC）、300xxx（AVC）
 *   - 音频：30xxx（AAC/FLAC/杜比全景声）
 *   URL 格式：.../{cid}-{qualityID}.m4s?...
 */
function isDashVideoCT(ct: string, ext?: string, url?: string): boolean {
  if (/^video\/(mp4|mp2t|webm|iso\.mp4)/i.test(ct)) {
    // B站 m4s 全部返回 video/mp4，需进一步检查 URL 中的 quality ID
    // 若 URL 含音频 quality ID (30xxx)，则 CT 的 video/mp4 是误判，应返回 false
    if (ext && url && /^m4s$/i.test(ext) && isBilibiliAudioQualityId(url)) {
      return false
    }
    return true
  }
  // m4s + URL 含 video 路径关键字
  if (ext && url && /^m4s$/i.test(ext) && /(?:playvideo|video\/)/i.test(url)) return true
  // m4s + URL 含 B站 视频 quality ID (100xxx/200xxx/300xxx)
  if (ext && url && /^m4s$/i.test(ext) && isBilibiliVideoQualityId(url)) return true
  return false
}

/**
 * 判断 DASH 候选项的角色是否为 audio 轨
 *
 * 仅在 isDashCandidate 为 true 的前提下调用。
 * 通过 CT + URL quality ID 区分音视频角色。独立 .m4a/.mp3 不经过此函数。
 *
 * B站 DASH quality ID 规则：
 *   - 音频：30280(HQ AAC)、30232(FLAC)、30216(杜比全景声) 等 30xxx
 *   URL 格式：.../{cid}-{qualityID}.m4s?...
 */
function isDashAudioCT(ct: string, ext?: string, url?: string): boolean {
  if (/^audio\/(mp4|mp2t|webm|aac|opus|iso\.mp4)/i.test(ct)) return true
  // m4s + URL 含 audio 路径关键字
  if (ext && url && /^m4s$/i.test(ext) && /(?:playaudio|audio\/)/i.test(url)) return true
  // m4s + URL 含 B站 音频 quality ID (30xxx)
  if (ext && url && /^m4s$/i.test(ext) && isBilibiliAudioQualityId(url)) return true
  return false
}

/**
 * 检测 URL 中是否含 B站 视频 quality ID
 *
 * B站 DASH 视频 quality ID 范围：
 *   - 100xxx: AV1 编码（如 100023=480P AV1, 100024=720P AV1, 100025=1080P AV1）
 *   - 200xxx: HEVC 编码（如 200023=480P HEVC, 200024=720P HEVC）
 *   - 300xxx: AVC 编码（如 300023=480P AVC, 300024=720P AVC）
 *
 * URL 格式示例：/upgcxcode/32/79/42651487932/42651487932-1-100023.m4s
 */
function isBilibiliVideoQualityId(url: string): boolean {
  // 匹配 URL 路径中的 {cid}-{part}-{qualityID}.m4s 模式
  const m = /(\d{3,})\.m4s/i.exec(url)
  if (!m) return false
  const qid = parseInt(m[1]!, 10)
  return (qid >= 100000 && qid < 400000)
}

/**
 * 检测 URL 中是否含 B站 音频 quality ID
 *
 * B站 DASH 音频 quality ID 范围：
 *   - 30xxx: 所有音频 quality（30280=HQ AAC, 30232=FLAC, 30216=杜比全景声, 30250=Hi-Res）
 *
 * URL 格式示例：/upgcxcode/32/79/42651487932/42651487932-1-30280.m4s
 */
function isBilibiliAudioQualityId(url: string): boolean {
  const m = /(\d{3,})\.m4s/i.exec(url)
  if (!m) return false
  const qid = parseInt(m[1]!, 10)
  return (qid >= 30000 && qid < 40000)
}

/**
 * 对指定 tab 的媒体列表执行 DASH 音视频配对
 *
 * DASH 流（B 站/YouTube 等）将音视频分轨传输：一个视频文件 + 一个音频文件，
 * 下载后需 FFmpeg 合并。本函数从同 tab 嗅探到的媒体项中找出配对的 video+audio。
 *
 * ┌─ 三级回退配对策略（按可靠性递降） ────────────────────────────────────────┐
 * │                                                                          │
 * │ ① 1v1 直配（行 786-802）                                                │
 * │    同 tab 只有 1 个 video + 1 个 audio → 直接配对                       │
 * │    最快路径，覆盖简单场景                                                │
 * │                                                                          │
 * │ ② 文件名前缀配对（行 804-847，策略 1）                                   │
 * │    B 站 DASH 文件名格式：{cid}-{quality}-{size}.m4s                     │
 * │    取最后一个 `-` 之前的部分作前缀，前缀相同 → 同一视频的音视频          │
 * │    最可靠，覆盖 B 站等大站                                              │
 * │                                                                          │
 * │ ③ URL 路径前缀相似度 + 时间窗口（行 849-896，策略 2）                    │
 * │    取 URL path 前 N 段（DASH_PREFIX_SEGMENTS=3），逐段比较相似度        │
 * │    相似度阈值：候选 ≤4 时 0.1（宽松），>4 时 0.3（严格，避免误并轨）     │
 * │    时间窗口 DASH_PAIR_WINDOW_MS=30s 内才配对                             │
 * │    覆盖 YouTube 等无文件名规律但 URL 路径相似的站点                      │
 * │                                                                          │
 * │ ④ 时间窗口最近邻兜底（行 898-929）                                       │
 * │    前三种都失败时，在 30s 窗口内找时间最近的 video+audio 配对            │
 * │    最后防线，可能误配但优于完全不配对                                    │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * 配对后会在 MediaItem 上标记 dashRole + dashGroupId，player-panel 据此显示
 * "合并下载 (V+A)" 按钮。
 *
 * 候选项分类规则（行 739-773）：
 *   - isDashCandidate：CT 为 video/audio/* 或扩展名 m4s
 *   - isDashVideoCT / isDashAudioCT：按 CT + URL 关键字（playvideo/playaudio）区分角色
 *   - 无法区分时按大小启发式：最大文件 → video，其余 → audio
 *
 * @returns 配对组列表（每组含一个 video MediaItem + 一个 audio MediaItem）
 */
export function pairDashItems(tabId: number): DashPair[] {
  const items = tabMediaMap.get(tabId)
  if (!items || items.length === 0) return []

  // ── 阶段 1：筛选 DASH 候选项（已配对的跳过，旧代际的跳过） ──────────────
  const currentGen = tabGenerationMap.get(tabId) ?? 0
  const candidates = items.filter((item) => {
    if (item.dashGroupId) return false
    if (item.generation !== undefined && item.generation < currentGen) return false
    return isDashCandidate(item)
  })

  if (candidates.length === 0) {
    logger.info('[sniffer] DASH pair: no candidates, tabId:', tabId)
    return []
  }

  logger.info('[sniffer] DASH pair: candidates:', candidates.length, 'tabId:', tabId,
    candidates.map((c) => ({ ext: c.ext, ct: c.contentType, size: c.size, url: c.url.slice(0, 60) })))

  // ── 阶段 2：按 CT/URL 关键字分类 video/audio，未分类项按大小启发式归类 ──
  let videoItemsBase = candidates.filter((item) => isDashVideoCT(item.contentType, item.ext, item.url))
  let audioItemsBase = candidates.filter((item) => isDashAudioCT(item.contentType, item.ext, item.url))

  // 对无法通过 CT/URL 区分角色的候选项，按大小启发式分类
  let unclassified = candidates.filter(
    (item) => !videoItemsBase.includes(item) && !audioItemsBase.includes(item),
  )

  // 同角色回退：当 CT 把所有候选项分为同一角色且无 unclassified 时
  // （如 B站 m4s 全部 CT=video/mp4），视为 CT 无法区分角色，
  // 全部降级为 unclassified 由 size 启发式重新分类
  if (unclassified.length === 0 && videoItemsBase.length > 1 && audioItemsBase.length === 0) {
    logger.info('[sniffer] DASH pair: all candidates classified as video by CT, falling back to size heuristic')
    unclassified = [...videoItemsBase]
    videoItemsBase = []
    audioItemsBase = []
  }
  if (unclassified.length === 0 && audioItemsBase.length > 1 && videoItemsBase.length === 0) {
    logger.info('[sniffer] DASH pair: all candidates classified as audio by CT, falling back to size heuristic')
    unclassified = [...audioItemsBase]
    videoItemsBase = []
    audioItemsBase = []
  }
  const videoItems = [...videoItemsBase]
  const audioItems = [...audioItemsBase]
  if (unclassified.length > 0) {
    logger.info('[sniffer] DASH pair: unclassified items:', unclassified.length,
      unclassified.map((u) => ({ size: u.size, url: u.url.slice(0, 60) })))
    // 按大小降序排列，最大的视为 video，其余视为 audio
    // 额外安全检查：若候选项 URL 含视频 quality ID，不应被分类为 audio
    const sorted = [...unclassified].sort((a, b) => b.size - a.size)
    for (let i = 0; i < sorted.length; i++) {
      if (i === 0 && sorted.length > 1) {
        videoItems.push(sorted[i]!)
      } else {
        // 安全检查：URL 含视频 quality ID 的候选项不应被当作 audio
        if (sorted[i]!.url && isBilibiliVideoQualityId(sorted[i]!.url)) {
          logger.warn('[sniffer] DASH pair: size heuristic classified item as audio, but URL contains video quality ID — skipping as audio candidate:', sorted[i]!.url.slice(0, 80))
          videoItems.push(sorted[i]!)
        } else {
          audioItems.push(sorted[i]!)
        }
      }
    }
  }

  logger.info('[sniffer] DASH pair: classified video:', videoItems.length, 'audio:', audioItems.length,
    'unclassified:', unclassified.length)

  if (videoItems.length === 0 || audioItems.length === 0) {
    logger.info('[sniffer] DASH pair: no video/audio pair possible, video:', videoItems.length, 'audio:', audioItems.length)
    return []
  }

  const pairs: DashPair[] = []
  const matchedVideoIds = new Set<string>()
  const matchedAudioIds = new Set<string>()
  let pairCounter = 0

  // ── 策略 ①：1v1 直配（同 tab 只有 1 个 video + 1 个 audio） ─────────
  if (videoItems.length === 1 && audioItems.length === 1) {
    const video = videoItems[0]!
    const audio = audioItems[0]!
    pairCounter++
    const groupId = `dash-${tabId}-${pairCounter}`
    const videoIdx = items.indexOf(video)
    const audioIdx = items.indexOf(audio)
    if (videoIdx >= 0) {
      items[videoIdx] = { ...video, dashRole: 'video' as DashRole, dashGroupId: groupId }
    }
    if (audioIdx >= 0) {
      items[audioIdx] = { ...audio, dashRole: 'audio' as DashRole, dashGroupId: groupId }
    }
    pairs.push({ groupId, video: items[videoIdx]!, audio: items[audioIdx]! })
    logger.info('[sniffer] DASH pair: simple 1v1 match, tabId:', tabId)
    return pairs
  }

  // ── 策略 ②：文件名前缀配对（B 站 {cid}-{quality}- 格式） ───────────
  //   取文件名最后一个 `-` 之前的部分作前缀，前缀相同视为同一视频的音视频
  const videoByPrefix = new Map<string, MediaItem[]>()
  const audioByPrefix = new Map<string, MediaItem[]>()
  for (const v of videoItems) {
    const prefix = getDashFileNamePrefix(v.fileName)
    let arr = videoByPrefix.get(prefix)
    if (!arr) { arr = []; videoByPrefix.set(prefix, arr) }
    arr.push(v)
  }
  for (const a of audioItems) {
    const prefix = getDashFileNamePrefix(a.fileName)
    let arr = audioByPrefix.get(prefix)
    if (!arr) { arr = []; audioByPrefix.set(prefix, arr) }
    arr.push(a)
  }

  for (const [prefix, vList] of videoByPrefix) {
    const aList = audioByPrefix.get(prefix)
    if (!aList || aList.length === 0) continue
    for (const video of vList) {
      if (matchedVideoIds.has(video.id)) continue
      for (const audio of aList) {
        if (matchedAudioIds.has(audio.id)) continue
        pairCounter++
        const groupId = `dash-${tabId}-${pairCounter}`
        const videoIdx = items.indexOf(video)
        const audioIdx = items.indexOf(audio)
        if (videoIdx >= 0) {
          items[videoIdx] = { ...video, dashRole: 'video' as DashRole, dashGroupId: groupId }
        }
        if (audioIdx >= 0) {
          items[audioIdx] = { ...audio, dashRole: 'audio' as DashRole, dashGroupId: groupId }
        }
        matchedVideoIds.add(video.id)
        matchedAudioIds.add(audio.id)
        pairs.push({ groupId, video: items[videoIdx]!, audio: items[audioIdx]! })
        break
      }
    }
  }

  if (pairs.length > 0) {
    logger.info('[sniffer] DASH pair: filename-prefix matched:', pairs.length, 'tabId:', tabId)
  }

  // ── 策略 ③：URL 路径前缀相似度 + 时间窗口配对（对未配对的候选项） ───
  //   取 URL path 前 N-3 段作前缀，逐段比较相似度
  //   阈值：候选 ≤4 时 0.1（宽松），>4 时 0.3（严格，避免误并轨）
  for (const video of videoItems) {
    if (matchedVideoIds.has(video.id)) continue

    const videoPrefix = getUrlPathPrefix(video.url, DASH_PREFIX_SEGMENTS)

    let bestAudio: MediaItem | null = null
    let bestScore = -1

    for (const audio of audioItems) {
      if (matchedAudioIds.has(audio.id)) continue

      const timeDiff = Math.abs(video.detectedAt - audio.detectedAt)
      if (timeDiff > DASH_PAIR_WINDOW_MS) continue

      const audioPrefix = getUrlPathPrefix(audio.url, DASH_PREFIX_SEGMENTS)
      const score = computePrefixSimilarity(videoPrefix, audioPrefix)
      if (score > bestScore) {
        bestScore = score
        bestAudio = audio
      }
    }

    const threshold = (videoItems.length + audioItems.length) <= 4 ? 0.1 : 0.3

    if (bestAudio && bestScore > threshold) {
      pairCounter++
      const groupId = `dash-${tabId}-${pairCounter}`

      const videoIdx = items.indexOf(video)
      if (videoIdx >= 0) {
        items[videoIdx] = { ...video, dashRole: 'video' as DashRole, dashGroupId: groupId }
      }
      const audioIdx = items.indexOf(bestAudio)
      if (audioIdx >= 0) {
        items[audioIdx] = { ...bestAudio, dashRole: 'audio' as DashRole, dashGroupId: groupId }
      }

      matchedVideoIds.add(video.id)
      matchedAudioIds.add(bestAudio.id)

      pairs.push({
        groupId,
        video: items[videoIdx]!,
        audio: items[audioIdx]!,
      })
    }
  }

  // ── 策略 ④：时间窗口最近邻兜底（前三种都失败时） ─────────────────
  //   在 30s 窗口内找时间最近的 video+audio 配对，可能误配但优于完全不配对
  if (pairs.length === 0 && videoItems.length > 0 && audioItems.length > 0) {
    logger.info('[sniffer] DASH pair: URL prefix matching failed, trying time-based fallback')
    for (const video of videoItems) {
      if (matchedVideoIds.has(video.id)) continue
      let bestAudio: MediaItem | null = null
      let minTimeDiff = Infinity
      for (const audio of audioItems) {
        if (matchedAudioIds.has(audio.id)) continue
        const timeDiff = Math.abs(video.detectedAt - audio.detectedAt)
        if (timeDiff < minTimeDiff && timeDiff <= DASH_PAIR_WINDOW_MS) {
          minTimeDiff = timeDiff
          bestAudio = audio
        }
      }
      if (bestAudio) {
        pairCounter++
        const groupId = `dash-${tabId}-${pairCounter}`
        const videoIdx = items.indexOf(video)
        const audioIdx = items.indexOf(bestAudio)
        if (videoIdx >= 0) {
          items[videoIdx] = { ...video, dashRole: 'video' as DashRole, dashGroupId: groupId }
        }
        if (audioIdx >= 0) {
          items[audioIdx] = { ...bestAudio, dashRole: 'audio' as DashRole, dashGroupId: groupId }
        }
        matchedVideoIds.add(video.id)
        matchedAudioIds.add(bestAudio.id)
        pairs.push({ groupId, video: items[videoIdx]!, audio: items[audioIdx]! })
      }
    }
  }

  if (pairs.length > 0) {
    logger.info('[sniffer] DASH pairs found:', pairs.length, 'tabId:', tabId)
  } else {
    logger.info('[sniffer] DASH pair: no pairs formed, video:', videoItems.length, 'audio:', audioItems.length, 'tabId:', tabId)
  }

  return pairs
}

export interface HlsDelegation {
  readonly active: boolean
  readonly extensionEnabled: boolean
  readonly filterEnabled: boolean
  readonly siteEnabled: boolean
  readonly siteBlocked: boolean
  readonly runMode: 'smart' | 'manual'
  readonly domain: string
  readonly reason: 'extension-disabled' | 'hls-filter-disabled' | 'site-not-allowed' | undefined
}

export async function resolveHlsDelegation(pageUrl: string): Promise<HlsDelegation> {
  const stored = await settingsStore.get<Partial<Settings>>()
  const settings: Settings = { ...DEFAULT_SETTINGS, ...stored }
  const domain = extractDomain(pageUrl)
  const siteBlocked = isInList(settings.hlsDisabledSites, domain)
  const siteEnabled = isHlsSite(domain, settings)

  const globalCfg = await persistentStorage.get<{ enabled?: boolean }>('extensionGlobalConfig')
  const extensionEnabled = globalCfg?.enabled ?? true
  const filterEnabled = settings.enableHlsAdFilter

  let reason: HlsDelegation['reason']
  let active = true
  if (!extensionEnabled) {
    active = false
    reason = 'extension-disabled'
  } else if (!filterEnabled) {
    active = false
    reason = 'hls-filter-disabled'
  } else if (domain && !siteEnabled) {
    active = false
    reason = 'site-not-allowed'
  }

  return {
    active,
    extensionEnabled,
    filterEnabled,
    siteEnabled,
    siteBlocked,
    runMode: settings.hlsRunMode,
    domain,
    reason,
  }
}

/**
 * 计算两个路径前缀的相似度 (0~1)
 *
 * 逐段比较，相同段越多分数越高
 */
function computePrefixSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  const segA = a.split('/').filter(Boolean)
  const segB = b.split('/').filter(Boolean)
  const minLen = Math.min(segA.length, segB.length)
  if (minLen === 0) return 0
  let match = 0
  for (let i = 0; i < minLen; i++) {
    if (segA[i] === segB[i]) {
      match++
    } else {
      const lenA = segA[i]!.length
      const lenB = segB[i]!.length
      const commonLen = longestCommonPrefix(segA[i]!, segB[i]!)
      if (commonLen > Math.max(lenA, lenB) * 0.5) {
        match += 0.5
      }
    }
  }
  return match / Math.max(segA.length, segB.length)
}

function longestCommonPrefix(a: string, b: string): number {
  const min = Math.min(a.length, b.length)
  let i = 0
  while (i < min && a[i] === b[i]) i++
  return i
}

/**
 * 获取指定 tab 的 DASH 配对组
 */
export function getDashPairs(tabId: number): DashPair[] {
  const items = tabMediaMap.get(tabId)
  if (!items || items.length === 0) return []

  const groupMap = new Map<string, { video?: MediaItem; audio?: MediaItem }>()
  for (const item of items) {
    if (!item.dashGroupId) continue
    let group = groupMap.get(item.dashGroupId)
    if (!group) {
      group = {}
      groupMap.set(item.dashGroupId, group)
    }
    if (item.dashRole === 'video') group.video = item
    else if (item.dashRole === 'audio') group.audio = item
  }

  const pairs: DashPair[] = []
  for (const [groupId, group] of groupMap) {
    if (group.video && group.audio) {
      pairs.push({ groupId, video: group.video, audio: group.audio })
    }
  }
  return pairs
}