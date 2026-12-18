/**
 * 媒体嗅探 + 下载 handler
 *
 * 处理消息:
 *   - getMediaItems(tabId)        返回该 tab 嗅探到的媒体列表
 *   - clearMediaItems(tabId)      清空
 *   - sendToDownload(url, name?)  发送给下载客户端
 *   - getDownloadConfig           读取配置
 *   - setDownloadConfig           保存配置
 */

import { registerHandler } from '@/background/messaging/router'
import { logger } from '@/lib/logger'
import { i18n } from '@/lib/i18n'
import { PushUnconfirmedError } from '@/background/push-client'
import { clearMediaItems, getMediaItems, startSniffer, stopSniffer, isSnifferRunning, addMediaItemExternal, pairDashItems } from './sniffer'
import { getDownloadConfig, sendToDownloadClient, setDownloadConfig, sendToVeloDash, getPushClient, buildVeloHeaders } from './download-client'
import { loadCleanedContext, type CleanedContext } from '@/background/hls/handler'
import { resolveDownloadFileName, isBadName, stripMediaExt } from '@/lib/naming'
import type { DownloadClientConfig } from './types'
import { DEFAULT_DOWNLOAD_CONFIG } from './types'
import {
  sniffFacebookEmbed,
  parseYouTubeScriptFormats,
  parseVimeoScriptProgressive,
} from './site-sniffers'
import { setDeleteKeyDown } from './delete-key-state'

/** 启动媒体嗅探（webRequest 监听），由 background.ts initBackground 调用 */
export function startMediaSniffer(): void {
  startSniffer()
}

/** 停止媒体嗅探（移除 webRequest 监听），委派关闭时调用 */
export function stopMediaSniffer(): void {
  stopSniffer()
}

/** 查询嗅探器是否运行中 */
export function isMediaSnifferRunning(): boolean {
  return isSnifferRunning()
}

/**
 * 下发「已过滤广告的 m3u8」给下载客户端
 *
 * sendToDownload（页面内点击下载链接）的 HLS 分支共用这一套分发逻辑；
 * popup / badge / player-panel 的一键下载走 hls/handler.ts 的 downloadCleanedM3u8。
 * 两处的文件名解析与合并格式必须同源（resolveDownloadFileName + cfg.mergeFormat）。
 */
async function dispatchCleanedM3u8(
  ctx: CleanedContext,
  opts: {
    fileName?: string | undefined
    pageUrl?: string | undefined
    requestHeaders?: Record<string, string> | undefined
    cookieUrl?: string | undefined
  } = {},
): Promise<{ success: boolean; queued?: boolean; pending?: boolean; unconfirmed?: boolean; message?: string | undefined }> {
  const { fileName, pageUrl, requestHeaders, cookieUrl } = opts
  const cfg = await getDownloadConfig()
  const finalPageUrl = pageUrl || ctx.baseUrl || ''
  // 文件名统一校验：坏名字（播放器壳标题/哈希名）回退到页面标题 → URL baseName
  // ctx.baseName 由 extractBaseName 生成，路径全为技术段时会退化成 hostname / 'video'，
  // 因此兜底值同样要过 isBadName，否则会产出「video_cleaned.mp4」这类无法区分的文件
  const resolvedName = resolveDownloadFileName({
    fileName,
    pageTitle: ctx.pageTitle,
    url: ctx.baseUrl,
  })
  // 本函数只下发 HLS（cleaned m3u8 / ts），文件名统一取纯名称：
  // 下面会自行拼接 `_cleaned.m3u8`，若保留原扩展名会得到
  // 「我的电影.mp4_cleaned.m3u8」这类错误文件名
  const finalName = stripMediaExt(resolvedName ?? (isBadName(ctx.baseName) ? 'velo_video' : ctx.baseName))
  // page_title 与 filename 必须同源：坏标题（播放器壳页面）不下发，避免桌面端展示/命名错乱
  const finalTitle = ctx.pageTitle && !isBadName(ctx.pageTitle) ? ctx.pageTitle : undefined
  let cookies = ''
  try {
    const cookieList = await chrome.cookies.getAll({ url: cookieUrl || ctx.baseUrl })
    if (cookieList.length > 0) cookies = cookieList.map((c) => `${c.name}=${c.value}`).join('; ')
  } catch { /* ignore */ }
  const downloadExtra = { pageUrl: finalPageUrl, cookies, requestHeaders, title: finalTitle }
  const pushClient = getPushClient()
  const headers = buildVeloHeaders(downloadExtra)
  const pushMsg = {
    version: 1,
    token: '',
    action: 'push_m3u8' as const,
    url: ctx.baseUrl,
    m3u8_text: ctx.cleaned,
    base_url: ctx.baseUrl,
    headers,
    options: {
      filename: finalName,
      output_dir: undefined as string | undefined,
      // 与 sendToVeloM3u8 / pushHls 保持一致：合并格式取用户配置，
      // 否则同一条 cleaned m3u8 从页面下载是 .ts、从 popup 下载是 .mp4
      merge_format: cfg.mergeFormat,
      extra_headers: undefined as Record<string, string> | undefined,
    },
    page_url: finalPageUrl || undefined,
    page_title: finalTitle,
  }
  if (pushClient) {
    try {
      const pushed = await pushClient.push(pushMsg)
      if (pushed.queued) {
        logger.info('[media] cleaned m3u8 queued (velo offline)')
        return { success: true, queued: true, message: i18n('download_queued') }
      }
      if (pushed.pending) {
        logger.info('[media] cleaned m3u8 awaiting user confirm in velo')
        return { success: true, pending: true, message: i18n('push_pending_confirm') }
      }
      logger.info('[media] pushed cleaned m3u8 via PushClient')
      return { success: true }
    } catch (e) {
      if (e instanceof PushUnconfirmedError) {
        logger.warn('[media] cleaned m3u8 push unconfirmed:', e.message)
        return { success: false, unconfirmed: true, message: i18n('push_unconfirmed') }
      }
      // 桌面端明确拒绝：客户端已是 velo 时不再回退（回退等于向同一端重推）
      if (cfg.client === 'velo') {
        logger.warn('[media] cleaned m3u8 push rejected:', (e as Error).message)
        return { success: false, message: (e as Error).message }
      }
      logger.warn('[media] PushClient cleaned m3u8 push failed falling back:' + (e as Error).message)
    }
  }
  if (cfg.client === 'aria2') {
    const bytes = new TextEncoder().encode(ctx.cleaned)
    let bin = ''
    for (const b of bytes) bin += String.fromCharCode(b)
    const b64 = btoa(bin)
    const dataUrl = `data:application/vnd.apple.mpegurl;base64,${b64}`
    const m3u8OutName = `${finalName}_cleaned.m3u8`
    const { materializeDataUrl, sendToAria2 } = await import('./download-client')
    const materialized = await materializeDataUrl(dataUrl, m3u8OutName)
    if (!materialized.ok) return { success: false, message: materialized.error }
    // aria2 不支持 HLS 解析，实际下载产物就是 cleaned m3u8 文本，
    // 输出名必须与内容一致（用 _cleaned.m3u8，而不是误导性的 _noads.ts）
    const r = await sendToAria2(materialized.fileUrl, m3u8OutName, cfg, downloadExtra, true)
    return { success: r.success, message: r.message }
  }
  if (cfg.client === 'velo') {
    const { sendToVeloM3u8 } = await import('./download-client')
    const r = await sendToVeloM3u8(ctx.cleaned, ctx.baseUrl, finalName, cfg, downloadExtra)
    return {
      success: r.success,
      ...(r.queued ? { queued: true } : {}),
      ...(r.pending ? { pending: true } : {}),
      ...(r.unconfirmed ? { unconfirmed: true } : {}),
      ...(r.message ? { message: r.message } : {}),
    }
  }
  if (cfg.client === 'ndm') {
    const bytes = new TextEncoder().encode(ctx.cleaned)
    let bin = ''
    for (const b of bytes) bin += String.fromCharCode(b)
    const b64 = btoa(bin)
    const dataUrl = `data:application/vnd.apple.mpegurl;base64,${b64}`
    const { sendToNdm } = await import('./download-client')
    // 推送的是 cleaned m3u8 文本（data URL），文件名必须带 .m3u8 后缀，
    // 否则 NDM 落盘得到的是无扩展名的 m3u8 内容
    const r = await sendToNdm(dataUrl, `${finalName}_cleaned.m3u8`, cfg, downloadExtra)
    return { success: r.success, message: r.message }
  }
  // native 模式：浏览器原生下载（仅在无 PushClient 且 cfg.client=native 时到达）
  const bytes = new TextEncoder().encode(ctx.cleaned)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  const b64 = btoa(bin)
  const dataUrl = `data:application/vnd.apple.mpegurl;base64,${b64}`
  await chrome.downloads.download({ url: dataUrl, filename: `${finalName}_cleaned.m3u8`, saveAs: false })
  return { success: true }
}

export function registerMediaHandlers(): void {
  // content script 没有 chrome.tabs.query 权限，通过 background 获取当前 tabId
  registerHandler('getCurrentTabId', async (_message, sender) => {
    return { tabId: sender.tab?.id ?? 0 }
  })

  // === Delete 键状态接收（NDM ct.js 行 1-2 → velo delete-key.content.ts） ===
  // content script 监听 keydown/keyup 的 Delete 键，通过消息告知 background
  // background 在 onBeforeSendHeaders 阶段读取 getDeleteKeyDown() 快照到 pending.isKeyDown
  // onHeadersReceived 阶段读取 pending.isKeyDown 决定是否跳过拦截（让浏览器原生下载）
  registerHandler<{ pressed: boolean }>('deleteKeyStateChanged', async (message) => {
    const { pressed } = message.payload
    setDeleteKeyDown(pressed)
    return { success: true as const }
  })

  registerHandler<{ tabId: number }>('getMediaItems', async (message) => {
    const { tabId } = message.payload
    pairDashItems(tabId)
    return getMediaItems(tabId)
  })

  registerHandler<{ tabId: number }>('clearMediaItems', async (message) => {
    const { tabId } = message.payload
    clearMediaItems(tabId)
    return { success: true as const }
  })

  // 站点特殊抓取（Facebook/Vimeo）content script 主动加媒体项
  registerHandler<{ url: string; label: string; ext: string }>('addMediaItem', async (message, sender) => {
    const { url, label, ext } = message.payload
    const tabId = sender.tab?.id ?? 0
    if (tabId === 0) return { success: true as const }
    addMediaItemExternal(tabId, url, label, ext)
    logger.info('[media] external media item added:', ext, url.slice(0, 80), 'tabId:', tabId)
    return { success: true as const }
  })

  // === NDM ct.js 100% 移植的站点嗅探 handler ===

  // Facebook 视频嵌入抓取（NDM ct.js ga 函数）
  // 由 content script MutationObserver 检测到 /videos/{id}/ 链接时触发
  registerHandler<{ videoId: string }>('sniffFacebookEmbed', async (message, sender) => {
    const { videoId } = message.payload
    const tabId = sender.tab?.id ?? 0
    if (tabId === 0 || !videoId) return { success: false as const }
    await sniffFacebookEmbed(tabId, videoId)
    return { success: true as const }
  })

  // YouTube <script> 标签扫描（NDM ct.js za 函数 YouTube 分支）
  // 由 content script 在 DOMContentLoaded 扫描所有 <script> innerText 时触发
  registerHandler<{ scriptText: string }>('parseYouTubeScriptFormats', async (message, sender) => {
    const { scriptText } = message.payload
    const tabId = sender.tab?.id ?? 0
    if (tabId === 0 || !scriptText) return { success: false as const }
    const parsed = parseYouTubeScriptFormats(tabId, scriptText)
    return { success: true as const, parsed }
  })

  // Vimeo <script> 标签扫描（NDM ct.js za 函数 Vimeo 分支）
  // 由 content script 在 DOMContentLoaded 扫描所有 <script> innerText 时触发
  registerHandler<{ scriptText: string }>('parseVimeoScriptProgressive', async (message, sender) => {
    const { scriptText } = message.payload
    const tabId = sender.tab?.id ?? 0
    if (tabId === 0 || !scriptText) return { success: false as const }
    const parsed = parseVimeoScriptProgressive(tabId, scriptText)
    return { success: true as const, parsed }
  })

  registerHandler<{ url: string; fileName?: string; pageUrl?: string; contentType?: string; contentDisposition?: string; method?: string; requestBody?: string; requestHeaders?: Record<string, string>; ext?: string; contentLength?: string }>('sendToDownload', async (message, sender) => {
    const { url, fileName, pageUrl, contentType, contentDisposition, method, requestBody, requestHeaders, ext, contentLength } = message.payload
    logger.info('[media] sendToDownload: url=', url?.slice(0, 80), 'fileName=', fileName, 'method=', method, 'ext=', ext)
    if (!url) {
      return { success: false, message: 'URL 为空' }
    }
    // === m3u8 自动广告过滤：如果有 cleaned context（检测到过广告），用 cleaned m3u8 文本 ===
    const isM3u8 = /\.m3u8?$/i.test(ext || '') || /\.m3u8?$/i.test((url || '').split('?')[0] ?? '')
    if (isM3u8) {
      const tabId = sender.tab?.id ?? 0
      let cleanedCtx: CleanedContext | null = null
      try { cleanedCtx = await loadCleanedContext(tabId) } catch { /* ignore */ }
      if (cleanedCtx && cleanedCtx.report && cleanedCtx.report.ads > 0 && cleanedCtx.cleaned) {
        logger.info('[media] m3u8 has cleaned context (ads=' + cleanedCtx.report.ads + ') using cleaned m3u8')
        return await dispatchCleanedM3u8(cleanedCtx, {
          fileName,
          pageUrl: pageUrl || sender.tab?.url,
          requestHeaders,
          cookieUrl: url,
        })
      }
    }
    // 获取页面 URL（从 sender 或 payload）
    const finalPageUrl = pageUrl || sender.tab?.url || ''
    // 获取 cookies
    let cookies = ''
    try {
      const cookieList = await chrome.cookies.getAll({ url })
      if (cookieList.length > 0) {
        cookies = cookieList.map((c) => `${c.name}=${c.value}`).join('; ')
      }
    } catch {
      // ignore
    }
    // NDM V.aa case 6: e["6"] = c["6"] || "media";
    //   !c.fEx || "vtt"!=c.fEx.toLowerCase() && "srt"!=c.fEx.toLowerCase() || (e["6"] = "normal");
    // VTT/SRT 字幕 priority 为 "normal"，其余为 "media"
    const isSubtitle = ext && /^(?:vtt|srt)$/i.test(ext)
    const priority = isSubtitle ? 'normal' : 'media'
    return await sendToDownloadClient(url, fileName, {
      pageUrl: finalPageUrl,
      contentType,
      contentDisposition,
      method: method || 'GET',
      cookies,
      requestBody,
      requestHeaders,
      title: sender.tab?.title || undefined,
      contentLength,
      priority,
    })
  })

  registerHandler<{ videoUrl: string; audioUrl: string; fileName?: string; pageUrl?: string }>('sendToDashDownload', async (message, sender) => {
    const { videoUrl, audioUrl, fileName, pageUrl } = message.payload
    logger.info('[media] sendToDashDownload: video=', videoUrl?.slice(0, 80), 'audio=', audioUrl?.slice(0, 80))
    if (!videoUrl || !audioUrl) {
      return { success: false, message: 'DASH 音视频 URL 不完整' }
    }

    const cfg = await getDownloadConfig()
    const finalPageUrl = pageUrl || sender.tab?.url || ''

    // 获取 cookies（video 和 audio 共享同源 cookies）
    let cookies = ''
    try {
      const cookieList = await chrome.cookies.getAll({ url: videoUrl })
      if (cookieList.length > 0) {
        cookies = cookieList.map((c) => `${c.name}=${c.value}`).join('; ')
      }
    } catch {
      // ignore
    }

    // 从当前 tab 的嗅探媒体项中提取 requestHeaders（含 User-Agent 等认证头）
    const dashTabId = sender.tab?.id ?? 0
    let dashRequestHeaders: Record<string, string> | undefined
    try {
      const items = getMediaItems(dashTabId)
      const dashItem = items.find((i) => i.ext === 'm4s' || i.ext === 'mp4')
      if (dashItem?.requestHeaders && Object.keys(dashItem.requestHeaders).length > 0) {
        dashRequestHeaders = dashItem.requestHeaders
      }
    } catch { /* ignore */ }

    const extra = { pageUrl: finalPageUrl, cookies, requestHeaders: dashRequestHeaders, title: sender.tab?.title || undefined }

    // DASH 下载名统一校验：fileName 可能来自 URL 末段（index.m3u8 / 哈希名），
    // 页面标题是唯一可靠的兜底来源；留空会让桌面端按 URL 推断出 index.m3u8 这类技术名。
    // 取纯名称：下面要拼 `.video.m4s` / `.audio.m4s`，保留原扩展名会重复
    const dashName = stripMediaExt(resolveDownloadFileName({
      fileName,
      pageTitle: sender.tab?.title || undefined,
      url: videoUrl,
    }) ?? 'velo_video')

    const pushClient = getPushClient()
    if (pushClient) {
      try {
        const headers = buildVeloHeaders(extra)
        const msg = {
          version: 1,
          token: '',
          action: 'push_dash' as const,
          video_url: videoUrl,
          audio_url: audioUrl,
          url: undefined as string | undefined,
          m3u8_text: undefined as string | undefined,
          base_url: finalPageUrl || undefined,
          headers,
          options: {
            filename: dashName,
            output_dir: undefined as string | undefined,
            merge_format: 'mp4',
            extra_headers: undefined as Record<string, string> | undefined,
          },
          page_url: finalPageUrl || undefined,
          page_title: sender.tab?.title || undefined,
        }
        const pushed = await pushClient.push(msg)
        if (pushed.queued) {
          logger.info('[media] DASH queued (velo offline): video=', videoUrl.slice(0, 80))
          return { success: true, queued: true, message: i18n('download_queued') }
        }
        if (pushed.pending) {
          logger.info('[media] DASH awaiting user confirm in velo: video=', videoUrl.slice(0, 80))
          return { success: true, pending: true, message: i18n('push_pending_confirm') }
        }
        logger.info('[media] pushed DASH via PushClient: video=', videoUrl.slice(0, 80), 'audio=', audioUrl.slice(0, 80))
        return { success: true }
      } catch (e) {
        if (e instanceof PushUnconfirmedError) {
          logger.warn('[media] DASH push unconfirmed:', e.message)
          return { success: false, unconfirmed: true, message: i18n('push_unconfirmed') }
        }
        // 桌面端明确拒绝：客户端已是 velo 时不再回退（回退等于向同一端重推）
        if (cfg.client === 'velo') {
          logger.warn('[media] DASH push rejected:', (e as Error).message)
          return { success: false, message: (e as Error).message }
        }
        logger.warn('[media] PushClient DASH push failed, falling back:', (e as Error).message)
      }
    }

    if (cfg.client === 'velo') {
      const r = await sendToVeloDash(videoUrl, audioUrl, dashName, cfg, extra)
      return {
        success: r.success,
        ...(r.queued ? { queued: true } : {}),
        ...(r.pending ? { pending: true } : {}),
        ...(r.unconfirmed ? { unconfirmed: true } : {}),
        ...(r.message ? { message: r.message } : {}),
      }
    }

    // aria2/ndm/native：分别推送 video + audio，提示用户需手动合并
    // 文件名必须带校验后的 stem，否则会产出 video.video.m4s / index.video.m4s 这类技术名
    const videoResult = await sendToDownloadClient(videoUrl, `${dashName}.video.m4s`, {
      ...extra,
      contentType: 'video/mp4',
      method: 'GET',
    })
    const audioResult = await sendToDownloadClient(audioUrl, `${dashName}.audio.m4s`, {
      ...extra,
      contentType: 'audio/mp4',
      method: 'GET',
    })

    if (!videoResult.success || !audioResult.success) {
      return {
        success: false,
        message: `视频: ${videoResult.message ?? 'ok'}, 音频: ${audioResult.message ?? 'ok'}（非 velo 客户端不支持自动合并，请用 FFmpeg 手动合并）`,
      }
    }
    return {
      success: true,
      message: '音视频已分别推送下载，请用 FFmpeg 手动合并: ffmpeg -i video.m4s -i audio.m4s -c copy output.mp4',
    }
  })

  registerHandler('getDownloadConfig', async () => {
    return await getDownloadConfig()
  })

  registerHandler<Partial<DownloadClientConfig>>('setDownloadConfig', async (message) => {
    const cfg = message.payload
    await setDownloadConfig({
      client: cfg.client ?? DEFAULT_DOWNLOAD_CONFIG.client,
      rpcUrl: cfg.rpcUrl ?? DEFAULT_DOWNLOAD_CONFIG.rpcUrl,
      rpcSecret: cfg.rpcSecret ?? DEFAULT_DOWNLOAD_CONFIG.rpcSecret,
      ndmUrl: cfg.ndmUrl || DEFAULT_DOWNLOAD_CONFIG.ndmUrl,
      headerLevel: cfg.headerLevel ?? DEFAULT_DOWNLOAD_CONFIG.headerLevel,
      mergeFormat: cfg.mergeFormat ?? DEFAULT_DOWNLOAD_CONFIG.mergeFormat,
      autoPush: cfg.autoPush ?? DEFAULT_DOWNLOAD_CONFIG.autoPush,
    })
    logger.info('[media] download config saved:', cfg.client)
    return { success: true as const }
  })
}