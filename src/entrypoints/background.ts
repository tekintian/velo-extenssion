import { defineBackground } from 'wxt/utils/define-background'
import { logger } from '@/lib/logger'
import { i18n } from '@/lib/i18n'
import { initMessageRouter, registerHandler } from '@/background/messaging/router'
import { PairingManager, type ProbeResult } from '@/background/pairing'
import { createPushClient, PushUnconfirmedError } from '@/background/push-client'
import { startSniffer, setM3u8ProcessHandler, getMediaItems, resolveHlsDelegation } from '@/background/media/sniffer'
import { setPushClient, pushNormal, initCachedDownloadConfig, updateCachedDownloadConfig } from '@/background/media/download-client'
import type { DownloadClientConfig } from '@/background/media/types'
import { registerMediaHandlers } from '@/background/media/handler'
import { buildConfig, DEFAULT_CONFIG, processPlaylist, resolveMediaVariant } from '@/engine/hls/hls-filter'
import { registerHlsHandlers } from '@/background/hls/handler'
import { hlsProcessedBy, markHlsProcessed } from '@/background/hls/recent'
import { registerDashHandlers } from '@/background/dash/handler'
import { loadRemoteCacheFromStorage } from '@/engine/hls/hls-rules'
import { migrateAdFilterKeys } from '@engine/shared/storage'
import { recordStats } from '@/engine/hls/stats'
import { DEFAULT_PORT, STORAGE_KEYS } from '@/types'
import { persistentStorage, settingsStore } from '@/lib/storage'
import type { Settings } from '@/types'
import { extractBaseName } from '@/lib/naming'
import { initSeedSitesIfNeeded } from '@/engine/hls/hls-sites'
import { fetchWithTimeout } from '@/lib/net'
import { getExtensionBuildInfo } from '@/lib/build-info'

export default defineBackground({
  type: 'module',

  main() {
    self.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
      const reason = event.reason
      logger.error(
        'Unhandled Promise rejection:',
        reason === null ? 'null' : reason === undefined ? 'undefined' : reason,
      )
      event.preventDefault()
    })

    initMessageRouter()
    registerHandlers()

    void initBackground().catch((e) => {
      logger.error('initBackground failed:', (e as Error).message)
    })

    // 启动日志带构建信息：dev 热加载排查时据此确认当前跑的到底是哪个 commit
    // （dev 模式为 `wxt dev` 启动快照，commit 后需重启 dev 才刷新）
    logger.info('Background service worker started', getExtensionBuildInfo())
  },

  persistent: false,
})

let pushClient: ReturnType<typeof createPushClient> | null = null

function registerHandlers(): void {
  registerHlsHandlers()
  registerDashHandlers()
  // P0-3: 注册媒体嗅探/下载相关 handler（getCurrentTabId/getMediaItems/sendToDownload 等 8 个）
  // 此前遗漏调用，导致 player-panel.content.ts 轮询全失败、所有下载按钮报错
  registerMediaHandlers()

  // P0-5: HLS 委派状态查询 — hls-bridge.content.ts 启动时调用，决定 MAIN world 是否安装 fetch/XHR hook
  // 返回 'active' 表示扩展接管页面 m3u8 过滤
  registerHandler('getHlsDelegation', async (_message, sender) => {
    const pageUrl = sender.tab?.url ?? ''
    const { active, reason } = await resolveHlsDelegation(pageUrl)
    return { mode: active ? ('active' as const) : ('delegated' as const), reason }
  })

  registerHandler('velo-get-status', async () => {
    const pairing = new PairingManager()
    return {
      paired: !!pushClient,
      connected: !!pushClient?.isConnected(),
      pairing: await pairing.getPairing(),
    }
  })

  // === task #13: MSE 媒体用户提示 UI ===
  // 旧实现仅 log，无 UI 反馈。新实现：
  //   1. chrome.notifications 桌面通知（用户在系统通知中心看到）
  //   2. 广播给当前 tab 的 player-panel.content.ts 显示页面内 toast
  // 仅在「首次检测到 MSE 源」时通知一次（per tab），避免分片流刷屏
  const mseNotifiedTabs = new Set<number>()
  registerHandler<{ mimeType?: string; url?: string }>('velo-mse-source', async (message, sender) => {
    const { mimeType, url } = message.payload
    logger.info('MSE detected media:', mimeType, url)
    const tabId = sender.tab?.id ?? 0
    if (tabId > 0 && !mseNotifiedTabs.has(tabId)) {
      mseNotifiedTabs.add(tabId)
      // 桌面通知
      try {
        void chrome.notifications.create(`velo-mse-${tabId}`, {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon128.png'),
          title: i18n('mse_detected_title'),
          message: i18n('mse_detected_body'),
          priority: 1,
        })
      } catch (e) {
        logger.debug('chrome.notifications 不可用:', (e as Error).message)
      }
      // 页面内 toast
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'mseMediaDetected',
          payload: { mimeType: mimeType ?? '', url: url ?? '' },
        })
      } catch {
        // content script 未注入 — 忽略
      }
    }
    return { ok: true }
  })

  registerHandler<{ hash?: string; size?: number; mimeType?: string; url?: string }>('velo-mse-segment', async (message) => {
    // task #12: 接收 SHA-256 指纹，仅 log（未来可用于广告指纹比对）
    const { hash, size, mimeType } = message.payload
    if (hash) {
      logger.debug('MSE segment hash:', hash.slice(0, 16) + '...', 'size:', size, 'mime:', mimeType)
    }
    return { ok: true }
  })

  // === task #7: pageUrl 主动上报 ===
  // content script 在 SPA 路由变化时主动告知 background 当前 URL+title
  // 等价 NDM ct.js va() 函数：postMessage([2, tabId, location.href, document.title])
  registerHandler<{ url: string; title?: string }>('velo-report-page-url', async (message, sender) => {
    const { url, title } = message.payload
    const tabId = sender.tab?.id ?? 0
    logger.info('[velo] pageUrl reported:', url.slice(0, 80), 'tabId:', tabId, 'title:', title ? title.slice(0, 40) : '(empty)')
    return { ok: true, tabId }
  })

  // === task #9/#11: 全局显隐广播 [13, visibility] ===
  // 工具栏图标点击 / popup 切换 → 广播给当前 tab 所有 content script
  registerHandler<{ visible: boolean }>('velo-toggle-visibility', async (message, sender) => {
    const { visible } = message.payload
    const tabId = sender.tab?.id
    logger.info('[velo] toggle visibility:', visible, 'tabId:', tabId)
    if (tabId && tabId > 0) {
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'veloVisibilityChanged',
          payload: { visible },
        })
      } catch {
        // content script 未注入 — 忽略
      }
    }
    return { ok: true, visible }
  })

  registerHandler('getExtensionEnabled', async () => {
    const val = await persistentStorage.get<{ enabled: boolean }>('extensionGlobalConfig')
    return { enabled: val?.enabled ?? true }
  })

  registerHandler<{ enabled: boolean }>('setExtensionEnabled', async (message) => {
    const { enabled } = message.payload
    await persistentStorage.set('extensionGlobalConfig', { enabled })
    return { ok: true, enabled }
  })

  registerHandler('velo-get-pairing', async () => {
    const pairing = new PairingManager()
    return { pairing: await pairing.getPairing() }
  })

  registerHandler<{ token?: string; port?: number }>('velo-save-pairing', async (message) => {
    const { token, port } = message.payload
    const pairing = new PairingManager()
    await pairing.savePairing(token ?? '', port ?? DEFAULT_PORT)
    // 用户主动保存配对 → 清除自动连接冷却，立即建立连接
    await clearAutoConnectFailure()
    if (pushClient) pushClient.disconnect()
    pushClient = createPushClient(port ?? DEFAULT_PORT, token ?? '')
    pushClient.connect()
    setPushClient(pushClient)
    return { ok: true }
  })

  registerHandler('velo-clear-pairing', async () => {
    const pairing = new PairingManager()
    await pairing.clearPairing()
    if (pushClient) {
      pushClient.disconnect()
      pushClient = null
    }
    setPushClient(null)
    return { ok: true }
  })

  registerHandler('velo-auto-connect', async () => {
    // popup 手动触发属于用户主动行为，绕过节流冷却
    const result = await tryAutoConnect(true)
    return result
  })
}

async function initBackground(): Promise<void> {
  logger.info('Background async init starting')

  await migrateAdFilterKeys()

  try {
    const seedSettings = await settingsStore.get<Partial<Settings>>()
    const runMode = seedSettings?.hlsRunMode ?? 'smart'
    await initSeedSitesIfNeeded(runMode)
  } catch (e) {
    logger.warn('[hls-sites] seed init failed:', (e as Error).message)
  }

  await initCachedDownloadConfig()

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.downloadClientConfig?.newValue) {
      updateCachedDownloadConfig(changes.downloadClientConfig.newValue as DownloadClientConfig)
    }
  })

  // P3-1: SW 重启后远程规则内存缓存丢失，从 storage 恢复
  // 否则要等下次 refreshRemoteRules 才能恢复，期间远程规则不生效
  await loadRemoteCacheFromStorage().catch((e) => {
    logger.warn('loadRemoteCacheFromStorage failed:', (e as Error).message)
  })

  const pairing = new PairingManager()
  const pairingInfo = await pairing.getPairing()
  if (await isAutoConnectCoolingDown()) {
    // 冷却窗口内不再探测：桌面端未启动是常规状态，避免 SW 频繁唤醒反复建 WS
    logger.info('Auto-connect skipped: recent failure within cooldown window')
  } else if (pairingInfo) {
    const probeResult = await pairing.probeClient([pairingInfo.port])
    if (probeResult.available) {
      await clearAutoConnectFailure()
      pushClient = createPushClient(probeResult.port, pairingInfo.token)
      pushClient.connect()
      setPushClient(pushClient)
    } else {
      await markAutoConnectFailed()
      logger.info(
        'Paired client on port',
        pairingInfo.port,
        'is not reachable — skip auto-connect (cooldown)',
      )
    }
  } else {
    void tryAutoConnect()
  }

  // 先注入 m3u8 处理器再启动嗅探：startSniffer 注册 webRequest 监听后，
  // 首个 m3u8 事件可能在微任务间隙到达，顺序颠倒会让该事件落到已删除的兜底路径。
  setM3u8ProcessHandler(veloProcessM3u8)
  startSniffer()

  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create(
      {
        id: 'velo-download-link',
        title: '使用 velo 下载',
        contexts: ['link', 'image', 'video', 'audio'],
      },
      () => {
        // 必须消费 lastError，否则 Chrome 会打印 "Unchecked runtime.lastError"
        if (chrome.runtime.lastError) {
          logger.debug('contextMenus.create failed:', chrome.runtime.lastError.message ?? '')
        }
      },
    )
  })

  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'velo-download-link') {
      void handleContextMenu(info, tab)
    }
  })

  logger.info('Background async init done')
}

/**
 * 自动连接失败冷却窗口（5 分钟）
 *
 * 桌面端未启动属于常规状态。直接 new WebSocket 探测会在扩展控制台产生
 * `net::ERR_CONNECTION_REFUSED` 浏览器原生日志（JS 无法捕获）。MV3 service worker
 * 会被频繁唤醒，若每次唤醒都无脑探测就会刷屏。因此把「上次失败时间」持久化，
 * 冷却窗口内跳过自动探测；用户主动触发（popup 手动连接 / 保存配对 / 点击下载）不受限制。
 */
const AUTO_CONNECT_COOLDOWN_MS = 5 * 60 * 1000

async function isAutoConnectCoolingDown(): Promise<boolean> {
  try {
    const lastFailAt = await persistentStorage.get<number>(STORAGE_KEYS.autoConnectFailAt)
    if (typeof lastFailAt !== 'number') return false
    return Date.now() - lastFailAt < AUTO_CONNECT_COOLDOWN_MS
  } catch {
    return false
  }
}

async function markAutoConnectFailed(): Promise<void> {
  try {
    await persistentStorage.set(STORAGE_KEYS.autoConnectFailAt, Date.now())
  } catch {
    /* ignore */
  }
}

async function clearAutoConnectFailure(): Promise<void> {
  try {
    await persistentStorage.remove(STORAGE_KEYS.autoConnectFailAt)
  } catch {
    /* ignore */
  }
}

async function tryAutoConnect(force = false): Promise<ProbeResult & { connected?: boolean }> {
  if (!force && (await isAutoConnectCoolingDown())) {
    logger.info('Auto-connect skipped: recent failure within cooldown window')
    return { available: false, port: 0, tokenRequired: true, connected: false }
  }
  const pairing = new PairingManager()
  const savedPairing = await pairing.getPairing()
  const probePorts = [DEFAULT_PORT]
  if (savedPairing && savedPairing.port !== DEFAULT_PORT) {
    probePorts.push(savedPairing.port)
  }
  const result = await pairing.probeClient(probePorts)
  if (result.available) {
    let token = ''
    if (result.tokenRequired) {
      // 客户端要求 token：使用已保存的配对 token
      token = savedPairing?.token ?? ''
      if (!token) {
        // 无可用 token → 用空 token 尝试握手，验证客户端是否实际需要 token
        // 有些客户端 tokenRequired=true 但空 token 也能通过（宽松模式）
        const valid = await pairing.validatePairing('', result.port)
        if (!valid) {
          logger.warn('Client requires token but none configured — skipping auto-connect. Please set token in settings.')
          return { ...result, connected: false }
        }
        // 空 token 握手成功 → 继续用空 token 连接
      }
    }
    await clearAutoConnectFailure()
    await pairing.savePairing(token, result.port)
    if (pushClient) pushClient.disconnect()
    pushClient = createPushClient(result.port, token)
    pushClient.connect()
    setPushClient(pushClient)
    logger.info('Auto-connected to Velo client on port', result.port, 'tokenRequired:', result.tokenRequired, 'token:', token ? '***' : '(empty)')
    return { ...result, connected: true }
  }
  await markAutoConnectFailed()
  logger.info('Velo client not detected, auto-connect skipped (cooldown 5min)')
  return { ...result, connected: false }
}

/**
 * m3u8 拉取单次超时（毫秒）
 *
 * 央视等直播 CDN 存在异常节点：实测某个节点 9s 后才返回 504，
 * 无超时的 fetch 会把整条检测链路拖过页面 hook 的等待窗口。
 * 超时即 abort 并换节点重试，而不是继续等同一个坏节点。
 */
const M3U8_FETCH_TIMEOUT_MS = 6000

/**
 * 正在处理的 m3u8 任务键（`tabId|url`）
 *
 * 直播播放器会按固定间隔轮询同一个 m3u8。若某个 CDN 节点响应极慢，
 * 每一轮轮询都会新起一次完整处理（拉取 + 下钻 + 指纹），任务不断堆积：
 * 既成倍放大对该 CDN 的压力，也让角标/跳过结果越来越滞后。
 * 同一个 URL 在同一标签页只允许一个在途任务，重复触发直接丢弃。
 */
const inflightM3u8Tasks = new Set<string>()

/**
 * 统一 m3u8 处理入口（移植自 NDM bg.js X.i + V.V m3u8 分支）
 *
 * 对齐 NDM 行为：
 *   1. fetch m3u8 文本 → processPlaylist 广告检测+清洗
 *   2. 广播 hlsFilterReport 给 badge content script（显示角标统计）
 *   3. 广播 hlsFilterResult 给 badge content script（显示下载按钮 + AdSkipper）
 *   4. 持久化 cleaned context 到 storage（供下载按钮用）
 *
 * 嗅探阶段不推送下载：下载仅在用户点击面板/角标按钮后经消息通道触发。
 *
 * 旧实现仅做推送，不广播给 badge，导致角标不显示、AdSkipper 不工作、广告跳过无效。
 */
async function veloProcessM3u8(
  m3u8Url: string,
  tabId: number,
  sniffedHeaders?: Record<string, string>,
): Promise<void> {
  const taskKey = `${tabId}|${m3u8Url}`
  if (inflightM3u8Tasks.has(taskKey)) {
    logger.info('[velo] m3u8 already processing, skip duplicate trigger, url:', m3u8Url.slice(0, 100))
    return
  }
  inflightM3u8Tasks.add(taskKey)
  try {
    logger.info('[velo][DIAG-1] veloProcessM3u8 entered, url:', m3u8Url.slice(0, 100), 'tabId:', tabId)
    // 双链路去重：同一 m3u8 刚被页面 hook 链路（handler.ts processHlsPlaylist）成功处理过，
    // 则本链路直接放弃——两条链路产出完全一致的区间与报告，重复执行只会翻倍解析与
    // 分片首帧拉取。只跳过「另一条链路」的登记，本链路自己的登记必须继续处理，
    // 否则直播区间不再随播放列表轮询更新。
    if (tabId >= 0 && hlsProcessedBy(tabId, m3u8Url) === 'hook') {
      logger.info('[velo] m3u8 already processed by page hook, skip sniffer path, url:', m3u8Url.slice(0, 100))
      return
    }
    // 总开关以 settings.enableHlsAdFilter 为准，与 bridge 链路（handler.ts）保持一致。
    // 旧实现只看 hlsFilterConfig.enableAdSkip（页面跳过子开关），导致用户关闭
    // 「HLS 广告过滤」总开关后，嗅探链路仍继续检测并下发区间，广告照样被跳过。
    const stored = await settingsStore.get<Partial<Settings>>()
    if (stored?.enableHlsAdFilter === false) {
      logger.info('[velo] HLS filter disabled by settings, skip m3u8 processing')
      return
    }
    const hlsCfg = (await persistentStorage.get<Record<string, unknown>>('hlsFilterConfig')) ?? {}
    const enableFilter = (hlsCfg.enableAdSkip as boolean) ?? true
    const scoreThreshold = (hlsCfg.scoreThreshold as number) ?? 3
    if (!enableFilter) {
      logger.info('[velo] page ad-skip disabled, skip m3u8 processing')
      return
    }

    let pageTitle = ''
    if (tabId > 0) {
      try {
        const tab = await chrome.tabs.get(tabId)
        pageTitle = tab.title?.trim() || ''
      } catch { /* ignore */ }
    }

    const fetchHeaders: Record<string, string> = {}
    try {
      const cookieList = await chrome.cookies.getAll({ url: m3u8Url })
      if (cookieList.length > 0) {
        fetchHeaders['Cookie'] = cookieList.map((c) => `${c.name}=${c.value}`).join('; ')
      }
    } catch { /* ignore */ }
    if (sniffedHeaders) {
      for (const [name, value] of Object.entries(sniffedHeaders)) {
        fetchHeaders[name] = value
      }
    }
    const fetchInit: RequestInit = { cache: 'no-store' }
    if (Object.keys(fetchHeaders).length > 0) {
      fetchInit.headers = fetchHeaders
    }
    const MAX_FETCH_RETRIES = 2
    let resp: Response
    try {
      resp = await fetchWithTimeout(m3u8Url, {
        init: fetchInit,
        timeoutMs: M3U8_FETCH_TIMEOUT_MS,
        retries: MAX_FETCH_RETRIES,
        label: `m3u8 ${m3u8Url.slice(0, 80)}`,
        onRetry: (attempt, err) => {
          logger.warn('[velo] fetch m3u8 retry', attempt, 'reason:', err.message)
        },
      })
    } catch (fetchErr) {
      logger.error('[velo] fetch m3u8 failed after', MAX_FETCH_RETRIES, 'attempts:', (fetchErr as Error).message, 'url:', m3u8Url.slice(0, 120))
      return
    }
    if (!resp.ok) {
      logger.error('[velo] fetch m3u8 returned', resp.status, 'url:', m3u8Url.slice(0, 120))
      return
    }
    const text = await resp.text()

    let pageHost = ''
    try {
      pageHost = new URL(m3u8Url).host
    } catch { /* ignore */ }

    // 页面播放链路永不替换响应，广告一律靠 adRanges seek 跳过，
    // 因此这里不再需要判定 hook 委派状态，区间恒为原始时间轴坐标全量下发。
    const cfg = await buildConfig(
      {
        ...DEFAULT_CONFIG,
        enabled: enableFilter,
        scoreThreshold,
      },
      pageHost,
    )

    let hlsAuthHeaders: Record<string, string> | undefined
    try {
      const items = getMediaItems(tabId)
      const m3u8Item = items.find((i) => i.ext === 'm3u8' || i.ext === 'm3u')
      if (m3u8Item?.requestHeaders && Object.keys(m3u8Item.requestHeaders).length > 0) {
        hlsAuthHeaders = m3u8Item.requestHeaders
      }
    } catch { /* ignore */ }

    const raw = await processPlaylist(text, m3u8Url, m3u8Url, cfg, hlsAuthHeaders)

    // master 列表下钻：广告都在变体媒体列表里，主列表只有索引（几十字节），
    // 不递归就只能得到 0 广告，导致角标不显示、下载按钮消失、跳过失效。
    // 下钻后的地址供检测与下载上下文使用，避免把主列表当地址。
    let resolved = raw
    let mediaUrl = m3u8Url
    if (raw.mode === 'master') {
      const variant = await resolveMediaVariant(text, m3u8Url, cfg, hlsAuthHeaders)
      if (!variant) {
        logger.info('[velo] master playlist has no usable variant, url:', m3u8Url.slice(0, 100))
        return
      }
      mediaUrl = variant.url
      resolved = await processPlaylist(variant.text, variant.url, m3u8Url, cfg, hlsAuthHeaders)
    }

    // === 广播 hlsFilterReport 给 badge（对齐 NDM bg.js 行 504-510：广播 [16, report]） ===
    if (resolved.report && tabId > 0) {
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'hlsFilterReport',
          report: resolved.report,
        })
      } catch (e) {
        logger.warn('[velo][DIAG-2FAIL] hlsFilterReport send failed, tabId:', tabId, 'err:', (e as Error).message)
      }
    }

    logger.info('[velo][DIAG-2] processPlaylist done, mode:', resolved.mode,
      'hasCleaned:', 'cleaned' in resolved,
      'hasAdRanges:', 'adRanges' in resolved ? (resolved.adRanges as unknown[]).length : 0,
      'report.ads:', resolved.report && 'ads' in resolved.report ? resolved.report.ads : 0)

    // === 记录统计 ===
    if (resolved.report && 'ads' in resolved.report && resolved.report.ads > 0) {
      try {
        await recordStats(
          resolved.report as { ads: number; adDuration: number; contentDuration: number; appliedRule?: { id: string } | null },
          pageHost,
        )
      } catch (e) {
        logger.warn('[velo] recordStats failed:', (e as Error).message)
      }
    }

    // === 持久化 cleaned context + 广播 hlsFilterResult 给 badge（对齐 NDM bg.js 行 543-558） ===
    // NDM：存 _lastCleaned[tabId]，广播 [18] 给 ct 显示"下载"按钮 + AdSkipper
    // cleaned 只供下载/推送；页面播放数据源始终为原始列表，广告靠区间 seek 跳过
    if ('cleaned' in resolved && typeof resolved.cleaned === 'string' && tabId > 0) {
      const baseName = extractBaseName(mediaUrl)
      const adRanges = 'adRanges' in resolved ? resolved.adRanges : []

      // 持久化 cleaned context（供下载按钮用，对齐 NDM _lastCleaned + _persistCtx）
      let cleanedReady = false
      try {
        const ctx = {
          cleaned: resolved.cleaned,
          baseName,
          pageTitle,
          report: resolved.report,
          segments: 'segments' in resolved ? resolved.segments : [],
          reasons: 'reasons' in resolved ? resolved.reasons : {},
          pageHost,
          baseUrl: mediaUrl,
          detectedAt: Date.now(),
          playback: 'original' as const,
        }
        const CLEANED_KEY = 'hlsLastCleaned'
        const all = (await persistentStorage.get<Record<string, typeof ctx>>(CLEANED_KEY)) ?? {}
        all[String(tabId)] = ctx
        await persistentStorage.set(CLEANED_KEY, all)
        cleanedReady = true
      } catch (e) {
        logger.warn('[velo] persist cleaned context failed:', (e as Error).message)
      }

      // 广播 hlsFilterResult 给 badge（显示下载按钮 + AdSkipper）
      // cleanedReady 与落盘结果同源：未落盘时 badge / player-panel 不展示下载入口
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'hlsFilterResult',
          adRanges,
          baseName,
          pageTitle,
          report: resolved.report,
          cleanedReady,
        })
        logger.info('[velo][DIAG-3] hlsFilterResult sent:', adRanges?.length ?? 0, 'ad ranges, baseName:', baseName, 'cleanedReady:', cleanedReady)
      } catch (e) {
        logger.warn('[velo][DIAG-3FAIL] hlsFilterResult send failed, tabId:', tabId, 'baseName:', baseName, 'err:', (e as Error).message)
      }
    }
    // 登记本次成功处理：页面 hook 链路（handler.ts processHlsPlaylist）在时间窗内
    // 看到该登记会直接跳过，避免同一份播放列表被两条链路各解析一遍。
    if (tabId >= 0 && resolved.mode !== 'disabled') {
      markHlsProcessed(tabId, m3u8Url, 'sniffer')
    }

    // 嗅探阶段只负责清洗与展示下载入口，绝不自动推送下载：
    // 下载统一由用户点击面板/角标按钮后经消息通道触发。
  } catch (e) {
    logger.error('[velo] HLS processing failed:', (e as Error).message)
  } finally {
    inflightM3u8Tasks.delete(taskKey)
  }
}

async function handleContextMenu(info: chrome.contextMenus.OnClickData, tab: chrome.tabs.Tab | undefined): Promise<void> {
  const url = info.linkUrl || info.srcUrl || info.pageUrl
  if (!url) return

  // P0 修复：右键下载也需携带认证信息（Cookie/Referer/Origin）
  // NDM V.W: c["2"] = a.linkUrl || a.srcUrl, c.pageUrl = a.pageUrl, c["4"] = b.title, c["5"] = b.url || a.pageUrl
  const pageUrl = tab?.url || info.pageUrl || url
  const title = tab?.title || ''
  let cookies = ''
  try {
    const cookieList = await chrome.cookies.getAll({ url })
    if (cookieList.length > 0) {
      cookies = cookieList.map((c) => `${c.name}=${c.value}`).join('; ')
    }
  } catch { /* ignore */ }

  try {
    const pushed = await pushNormal(
      { url, pageUrl, method: 'GET', ext: '', mime: '', contentLength: 0, contentType: '', contentDisposition: '', headers: {} },
      { pageUrl, cookies, title },
    )
    if (pushed.queued) logger.info('[contextMenu] push queued (velo offline):', url.slice(0, 80))
    else if (pushed.pending) logger.info('[contextMenu] push awaiting user confirm in velo:', url.slice(0, 80))
  } catch (e) {
    if (e instanceof PushUnconfirmedError) {
      logger.warn('[contextMenu] push unconfirmed:', e.message)
      return
    }
    logger.error('[contextMenu] push failed:', (e as Error).message)
  }
}