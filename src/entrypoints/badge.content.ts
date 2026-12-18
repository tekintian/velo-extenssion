/**
 * HLS 广告过滤角标 — 严格移植 NDM badge.js
 *
 * 三个 UI 元素（全部在页面层，不在播放器内）:
 *
 * 1. 右下角角标 (badge):
 *    显示广告检测结果 — 已过滤广告分片数 / 广告时长 / 内容时长 / 命中规则
 *    高亮 6s + 半透明 12s 后隐藏
 *
 * 2. 顶部 toast (AdSkip):
 *    自动跳过广告时显示「⏭ 已自动跳过广告 Xs」
 *    2.5s 后淡出
 *
 * 3. 左上角下载按钮:
 *    检测到 m3u8 广告后才显示 — 「📥 下载去广告 m3u8 (N 广告已过滤)」
 *    点击 → 调 background downloadCleanedM3u8
 */

import { defineContentScript } from 'wxt/utils/define-content-script'
import { logger } from '@/lib/logger'
import { i18n } from '@/lib/i18n'
import { sendMessage, onMessageAddListener } from '@/lib/runtime'
import { openSampleCard } from '@/lib/sample-confirm'
import { extractBaseName, isBadName, stripMediaExt } from '@/lib/naming'

const BADGE_ID = '__adclear_hls_badge__'
const STYLE_ID = '__adclear_hls_badge_style__'
const TOAST_ID = '__adclear_adskip_toast'
const DL_BTN_ID = '__adclear_dl_btn'
const FADE_MS = 12000
const VISIBLE_MS = 6000

function resolveBadgeFileName(): string | undefined {
  function sanitize(n: string): string {
    return n.replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/_{2,}/g, '_').trim().slice(0, 200)
  }
  const og = document.querySelector('meta[property="og:title"]') as HTMLMetaElement | null
  if (og?.content?.trim()) {
    const t = sanitize(og.content.trim())
    if (!isBadName(t)) return t
  }
  let title = document.title.trim()
  if (title) {
    title = title
      .replace(/[-_]\s*哔哩哔哩_bilibili$/i, '')
      .replace(/[-_]\s*bilibili$/i, '')
      .replace(/[-_]\s*哔哩哔哩$/i, '')
      .replace(/\s*[-–—]\s*YouTube$/i, '')
      .replace(/\s*[-–—]\s*爱奇艺$/i, '')
      .replace(/\s*[-_]\s*优酷.*$/i, '')
      .replace(/\s*[-_]\s*腾讯视频.*$/i, '')
      .replace(/\s*[-_]\s*西瓜视频.*$/i, '')
      .replace(/\s*[-_]\s*抖音.*$/i, '')
    title = sanitize(title)
    if (!isBadName(title)) return title
  }
  // URL 兜底同样可能是技术名（纯数字路径 / 播放页 id），校验后再返回，
  // 否则按钮会显示「12345-1-1」这类无信息量名字
  const base = extractBaseName(location.href)
  return isBadName(base) ? undefined : base
}

/**
 * 计算 cleaned m3u8 的实际落盘文件名（与 background 分发逻辑同源）
 *
 * 分发优先级是 PushClient（velo 已连接）> cfg.client：
 *   - velo 接管时按 merge_format 合并成 mp4/mkv/ts
 *   - aria2 / NDM / 浏览器原生落盘的就是 cleaned m3u8 本身
 * 按钮提示必须显示同一个名字，否则用户看到的和实际保存的不一致。
 */
async function resolveCleanedOutputName(stem: string): Promise<string> {
  try {
    const [cfg, status] = await Promise.all([
      sendMessage<{ client?: string; mergeFormat?: string }>({ type: 'getDownloadConfig' }),
      sendMessage<{ paired?: boolean }>({ type: 'velo-get-status' }),
    ])
    // paired 才是分发判据：background 只要有 PushClient 就优先推送（离线时进队列），
    // 与是否在线无关，最终都由 velo 按 merge_format 合并
    if (cfg?.client === 'velo' || status?.paired) {
      const ext = cfg?.mergeFormat === 'mp4' ? 'mp4' : cfg?.mergeFormat === 'mkv' ? 'mkv' : 'ts'
      return `${stem}_cleaned.${ext}`
    }
  } catch { /* 配置读取失败按 m3u8 展示 */ }
  return `${stem}_cleaned.m3u8`
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  allFrames: true,
  runAt: 'document_idle',

  main() {
    if (window.self !== window.top) {
      runAdSkipInFrame()
      return
    }

    let stats: BadgeStats | null = null
    let fadeTimer: ReturnType<typeof setTimeout> | null = null
    let visibleTimer: ReturnType<typeof setTimeout> | null = null
    let dismissed = false

    // AdSkip 状态
    const adSkipState = {
      ranges: [] as Array<{ start: number; end: number; duration: number; runtime?: boolean }>,
      skipping: false,
      observer: null as MutationObserver | null,
      prevTime: 0,
      seekbarResetCount: 0,
      inRuntimeAd: false,
      runtimeAdStart: 0,
      /** 样本预览进行中：跳过器必须让路，否则会立刻把预览位置挪到区间末尾 */
      previewHold: false,
    }

    interface BadgeStats {
      ads: number
      adDuration: number
      contentDuration: number
      reports: number
      ruleName: string | null
      lastUpdate: number
    }

    function destroyBadge(): void {
      const el = document.getElementById(BADGE_ID)
      if (el) el.remove()
      const style = document.getElementById(STYLE_ID)
      if (style) style.remove()
      const btn = document.getElementById(DL_BTN_ID)
      if (btn) btn.remove()
      const toast = document.getElementById(TOAST_ID)
      if (toast) toast.remove()
      stats = null
      dismissed = false
      if (fadeTimer) { clearTimeout(fadeTimer); fadeTimer = null }
      if (visibleTimer) { clearTimeout(visibleTimer); visibleTimer = null }
      adSkipState.ranges = []
      adSkipState.skipping = false
      adSkipState.inRuntimeAd = false
      if (adSkipState.observer) { adSkipState.observer.disconnect(); adSkipState.observer = null }
    }

    // 监听 background 消息
    onMessageAddListener((message: unknown, _sender, sendResponse) => {
      if (!message || typeof message !== 'object') return false
      const msg = message as { type?: string; report?: unknown; adRanges?: unknown; baseName?: string; pageTitle?: string; cleanedReady?: boolean; payload?: { visible?: boolean } }
      if (msg.type === 'hlsFilterReport') {
        handleReport(msg.report as { ads?: number; adDuration?: number; contentDuration?: number; appliedRule?: { name?: string } | null } | undefined)
      }
      if (msg.type === 'hlsFilterResult') {
        console.info('[AdClear AdSkip][DIAG-4] hlsFilterResult received, adRanges:', (msg.adRanges as unknown[] | undefined)?.length ?? 0, 'baseName:', msg.baseName)
        // 页面播放始终是原始列表，区间有效即直接安装跳过器
        if (msg.adRanges && (msg.adRanges as unknown[]).length > 0) {
          setupAdSkipper(
            msg.adRanges as Array<{ start: number; end: number; duration: number }>,
          )
        }
        // 下载按钮只在 background 已落盘 cleaned m3u8 时展示：
        // 未落盘时点击必然返回「无待下载的 cleaned m3u8（先触发视频检测）」，
        // 展示死按钮比不展示更伤用户信任
        if (msg.cleanedReady && msg.baseName) {
          const title = msg.pageTitle && !isBadName(msg.pageTitle) ? msg.pageTitle : undefined
          // baseName 由 extractBaseName 生成，技术路径下会退化成 'video'，
          // 与 dispatchCleanedM3u8 的兜底保持一致，避免按钮文案出现「video_cleaned.m3u8」
          const displayName = resolveBadgeFileName() ?? title ?? (isBadName(msg.baseName) ? 'velo_video' : msg.baseName)
          showDownloadButton(displayName, (msg.report as { ads?: number } | undefined)?.ads ?? 0).catch(() => {})
        } else if (msg.baseName) {
          console.info('[AdClear AdSkip][DIAG-4] cleanedReady=false, 不展示下载按钮, baseName:', msg.baseName)
        }
      }
      // SPA 路由变化 → 销毁所有 badge UI，等待新页面的 m3u8 检测重新创建
      if (msg.type === 'pageUrlChanged') {
        destroyBadge()
        return false
      }
      // 全局显隐切换
      if (msg.type === 'veloVisibilityChanged') {
        const visible = msg.payload?.visible
        if (visible === false) {
          destroyBadge()
        }
        return false
      }
      // 响应 popup / options 的播放状态查询（保存广告样本时需要 currentTime）
      if (msg.type === 'getPlayback') {
        const v = findVideo()
        if (v) {
          sendResponse({
            ok: true,
            currentTime: v.currentTime || 0,
            duration: Number.isFinite(v.duration) ? v.duration : 0,
            src: v.currentSrc || v.src || '',
          })
        } else {
          sendResponse({ ok: false, error: i18n('options_no_video_element') })
        }
        // 同步响应，无需保持消息通道
        return false
      }
      // popup / options 发起「保存广告样本」：本 frame 有播放器则接管确认卡
      if (msg.type === 'openSampleCard') {
        const payload = (msg as { payload?: { tabId?: number } }).payload
        const tabId = payload?.tabId
        if (typeof tabId === 'number' && findVideo()) {
          void openSampleCard(tabId, { findVideo, onPreviewHoldChange: setPreviewHold })
        }
        return false
      }
      return false
    })

    function handleReport(report: { ads?: number; adDuration?: number; contentDuration?: number; appliedRule?: { name?: string } | null } | undefined): void {
      if (!report) return
      // 读配置检查 showPageBadge 开关
      chrome.storage.local.get(['hlsFilterConfig'], (cfg) => {
        const c = (cfg?.hlsFilterConfig as { showPageBadge?: boolean }) ?? {}
        if (c.showPageBadge === false) return // 用户关闭了角标
        doShow(report)
      })
    }

    function doShow(report: { ads?: number; adDuration?: number; contentDuration?: number; appliedRule?: { name?: string } | null }): void {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => doShow(report), { once: true })
        return
      }
      const el = ensureBadge()
      if (!el || dismissed) return

      if (!stats) {
        stats = { ads: 0, adDuration: 0, contentDuration: 0, reports: 0, ruleName: null, lastUpdate: 0 }
      }
      stats.ads += report.ads ?? 0
      stats.adDuration += report.adDuration ?? 0
      stats.contentDuration = report.contentDuration ?? stats.contentDuration
      stats.reports += 1
      if (report.appliedRule?.name) stats.ruleName = report.appliedRule.name
      stats.lastUpdate = Date.now()

      render(el, stats)
      el.style.display = 'block'
      el.classList.remove('faded')

      if (visibleTimer) clearTimeout(visibleTimer)
      if (fadeTimer) clearTimeout(fadeTimer)
      visibleTimer = setTimeout(() => el.classList.add('faded'), VISIBLE_MS)
      fadeTimer = setTimeout(() => {
        el.style.display = 'none'
      }, FADE_MS)
    }

    function setupAdSkipper(
      adRanges: Array<{ start: number; end: number; duration: number }>,
    ): void {
      if (!adRanges || adRanges.length === 0) return
      // 读配置检查 enableAdSkip 开关
      chrome.storage.local.get(['hlsFilterConfig'], (cfg) => {
        const c = (cfg?.hlsFilterConfig as { enableAdSkip?: boolean }) ?? {}
        if (c.enableAdSkip === false) return // 用户关闭了页面跳过
        adSkipState.ranges = adRanges
        const v = findVideo()
        if (v) {
          attachSkipper(v)
        } else {
          if (adSkipState.observer) adSkipState.observer.disconnect()
          adSkipState.observer = new MutationObserver(() => {
            const vv = findVideo()
            if (vv) {
              attachSkipper(vv)
              if (adSkipState.observer) {
                adSkipState.observer.disconnect()
                adSkipState.observer = null
              }
            }
          })
          adSkipState.observer.observe(document.documentElement ?? document.body!, { childList: true, subtree: true })
        }
        logger.info('[AdClear AdSkip] 监听', adRanges.length, '个广告区间')
      })
    }

    /**
     * 判断播放器时间轴是否仍包含广告
     *
     * 页面播放链路永不替换数据源，播放器拿到的始终是原始 m3u8，
     * 广告分片仍在时间轴上，因此只要下发了区间就必须 seek 跳过。
     */
    function timelineHasAds(_video: HTMLVideoElement): boolean {
      return true
    }

    function findVideo(): HTMLVideoElement | null {
      const candidates = collectVideos(document)
      for (const f of Array.from(document.querySelectorAll('iframe'))) {
        try {
          candidates.push(...collectVideos(f.contentDocument))
        } catch {
          // cross-origin iframe — 由该 iframe 自身的 content script 响应
        }
      }
      return pickBestVideo(candidates)
    }

    /**
     * 切换样本预览互斥状态
     *
     * 同时写两处：本实例的 adSkipState.previewHold 供主 frame 的跳过器使用，
     * video 上的 _adclearPreviewHold 供其它实例（含跨域 iframe 的 runAdSkipInFrame）识别。
     * 进入时顺手清掉 skipping，避免上一次跳广告留下的 500ms 抑制窗口吃掉预览。
     */
    function setPreviewHold(holding: boolean): void {
      adSkipState.previewHold = holding
      if (holding) adSkipState.skipping = false
      const v = findVideo()
      if (v) {
        (v as HTMLVideoElement & { _adclearPreviewHold?: boolean })._adclearPreviewHold = holding
      }
    }

    function attachSkipper(video: HTMLVideoElement): void {
      if ((video as HTMLVideoElement & { _adclearSkipAttached?: boolean })._adclearSkipAttached) return
      ;(video as HTMLVideoElement & { _adclearSkipAttached?: boolean })._adclearSkipAttached = true
      video.addEventListener('timeupdate', () => {
        const t = video.currentTime
        // 样本预览期间整体让路：预览分片通常就在广告区间内，
        // 任何自动 seek 都会把用户正在看的预览画面破坏掉
        if (adSkipState.previewHold) {
          adSkipState.prevTime = t
          return
        }
        // 运行时广告结束检测
        if (adSkipState.inRuntimeAd && t > adSkipState.runtimeAdStart + 5 && !adSkipState.skipping) {
          const range = { start: adSkipState.runtimeAdStart, end: t, duration: t - adSkipState.runtimeAdStart, runtime: true }
          adSkipState.ranges.push(range)
          adSkipState.inRuntimeAd = false
          showSkipToast(i18n('badge_runtime_ad_detected', [range.duration.toFixed(1)]) ?? `⏭ Ad detected ${range.duration.toFixed(1)}s (recorded, will skip next time)`)
          adSkipState.prevTime = t
          return
        }
        // 运行时 seekbar 重置检测
        if (!adSkipState.skipping && adSkipState.prevTime > 30 && t < adSkipState.prevTime - 10 && t < 30) {
          adSkipState.seekbarResetCount++
          adSkipState.inRuntimeAd = true
          adSkipState.runtimeAdStart = adSkipState.prevTime
          showSkipToast(i18n('badge_seekbar_reset_detected') ?? '⏭ Ad insertion detected (seekbar reset), recording...')
          adSkipState.prevTime = t
          return
        }
        // 常规广告区间跳过
        if (!adSkipState.skipping && adSkipState.ranges.length > 0) {
          // 时间轴已被清洗（页面 hook 替换了响应）时广告不在轴上，不能按原坐标 seek
          if (!timelineHasAds(video)) return
          for (const r of adSkipState.ranges) {
            if (t >= r.start && t < r.end) {
              adSkipState.skipping = true
              video.currentTime = r.end + 0.05
              showSkipToast(i18n('badge_ad_skipped', [(r.duration || 0).toFixed(1)]) ?? `⏭ Ad skipped ${(r.duration || 0).toFixed(1)}s`)
              setTimeout(() => {
                adSkipState.skipping = false
              }, 500)
              break
            }
          }
        }
        adSkipState.prevTime = t
      })
    }

    function showSkipToast(text: string): void {
      try {
        let t = document.getElementById(TOAST_ID)
        if (!t) {
          t = document.createElement('div')
          t.id = TOAST_ID
          t.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;' +
            'background:#059669;color:#fff;font:600 13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;' +
            'padding:8px 16px;border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.25);' +
            'transition:opacity .3s;opacity:0;pointer-events:none;'
          ;(document.body ?? document.documentElement).appendChild(t)
        }
        t.textContent = text
        t.style.opacity = '1'
        clearTimeout((t as HTMLElement & { _timer?: ReturnType<typeof setTimeout> })._timer)
        ;(t as HTMLElement & { _timer?: ReturnType<typeof setTimeout> })._timer = setTimeout(() => {
          t!.style.opacity = '0'
        }, 2500)
      } catch {
        // ignore
      }
    }

    async function showDownloadButton(displayName: string, adCount: number): Promise<void> {
      try {
        // 提示名与实际落盘名同源：先按客户端配置算出最终文件名
        const outName = await resolveCleanedOutputName(stripMediaExt(displayName))
        let btn = document.getElementById(DL_BTN_ID) as HTMLDivElement | null
        if (!btn) {
          btn = document.createElement('div')
          btn.id = DL_BTN_ID
          btn.style.cssText = 'position:fixed;left:12px;top:12px;z-index:2147483647;' +
            'background:#059669;color:#fff;font:600 12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;' +
            'padding:8px 14px;border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.25);cursor:pointer;' +
            'transition:opacity .3s;opacity:0;user-select:none;' +
            'display:flex;align-items:flex-start;gap:6px;'
          btn.innerHTML = `
            <span class="dl-body" style="flex:1;white-space:pre-line"></span>
            <span class="dl-close" title="${i18n('badge_close')}" style="cursor:pointer;color:rgba(255,255,255,.6);font-size:14px;line-height:1;padding:0 2px;margin:-2px -6px 0 0;flex-shrink:0;">×</span>
          `
          btn.querySelector('.dl-close')!.addEventListener('click', (e) => {
            e.stopPropagation()
            btn!.style.opacity = '0'
            setTimeout(() => btn!.remove(), 300)
          })
          btn.addEventListener('click', async () => {
            const body = btn!.querySelector('.dl-body') as HTMLElement
            body.textContent = '⏬ ' + i18n('badge_downloading')
            try {
              const tabResp = (await sendMessage<{ tabId?: number }>({ type: 'getCurrentTabId' }))
              // 直接把按钮上展示的名称作为 payloadFileName 下发：
              // background 的候选①优先取它，保证「看到的提示名」与「实际落盘名」逐字一致
              const fileName = stripMediaExt(displayName)
              const r = await sendMessage<{ ok: boolean; filename?: string; error?: string; queued?: boolean; pending?: boolean; unconfirmed?: boolean }>({
                type: 'downloadCleanedM3u8',
                payload: { tabId: tabResp?.tabId ?? 0, fileName: fileName || undefined },
              })
              if (r?.ok && r.queued) {
                body.textContent = '✓ ' + i18n('download_queued')
                btn!.style.background = '#0f766e'
                setTimeout(() => {
                  btn!.style.opacity = '0'
                  setTimeout(() => btn!.remove(), 300)
                }, 3000)
              } else if (r?.ok && r.pending) {
                body.textContent = '✓ ' + i18n('push_pending_confirm')
                btn!.style.background = '#0f766e'
                setTimeout(() => {
                  btn!.style.opacity = '0'
                  setTimeout(() => btn!.remove(), 300)
                }, 3000)
              } else if (r?.unconfirmed) {
                body.textContent = '? ' + i18n('push_unconfirmed')
                btn!.style.background = '#b45309'
                setTimeout(() => {
                  body.textContent = i18n('badge_download_m3u8')
                  btn!.style.background = '#059669'
                }, 4000)
              } else if (r?.ok) {
                body.textContent = '✓ ' + i18n('badge_downloaded') + ' ' + (r.filename ?? 'cleaned.m3u8')
                btn!.style.background = '#0f766e'
                setTimeout(() => {
                  btn!.style.opacity = '0'
                  setTimeout(() => btn!.remove(), 300)
                }, 3000)
              } else {
                body.textContent = '✗ ' + (r?.error ?? i18n('badge_download_failed'))
                btn!.style.background = '#dc2626'
                setTimeout(() => {
                  body.textContent = i18n('badge_download_m3u8')
                  btn!.style.background = '#059669'
                }, 2500)
              }
            } catch (e) {
              body.textContent = '✗ ' + (e as Error).message
            }
          })
          ;(document.body ?? document.documentElement).appendChild(btn)
        }
        const body = btn.querySelector('.dl-body') as HTMLElement
        body.textContent = i18n('badge_download_m3u8') + (adCount > 0 ? ` (${i18n('badge_ad_filtered', String(adCount))})` : '') + '\n📁 ' + outName
        btn.style.background = '#059669'
        btn.style.opacity = '1'
      } catch {
        // ignore
      }
    }

    function ensureBadge(): HTMLElement | null {
      ensureStyles()
      let el = document.getElementById(BADGE_ID)
      if (el) return el
      el = document.createElement('div')
      el.id = BADGE_ID
      el.innerHTML = `
        <div class="b-hd">
          <div class="b-title"><span class="b-dot"></span><span>${i18n('badge_title')}</span></div>
          <span class="b-close" title="${i18n('badge_close')}">×</span>
        </div>
        <div class="b-body">
          <div class="b-row"><span>${i18n('badge_ad_segments')}</span><b class="b-ads">0</b></div>
          <div class="b-row"><span>${i18n('badge_ad_duration')}</span><b class="b-adv">0s</b></div>
          <div class="b-row"><span>${i18n('badge_content_duration')}</span><b class="b-cv">0s</b></div>
          <div class="b-rule" style="display:none"></div>
        </div>
      `
      document.documentElement.appendChild(el)

      // 拖拽
      let dragging = false
      let sx = 0, sy = 0, sl = 0, st = 0
      el.addEventListener('mousedown', (e) => {
        if ((e.target as HTMLElement).classList.contains('b-close')) return
        dragging = true
        sx = e.clientX
        sy = e.clientY
        const rect = el!.getBoundingClientRect()
        sl = rect.left
        st = rect.top
        el!.style.right = 'auto'
        el!.style.bottom = 'auto'
        e.preventDefault()
      })
      document.addEventListener('mousemove', (e) => {
        if (!dragging) return
        el!.style.left = `${sl + e.clientX - sx}px`
        el!.style.top = `${st + e.clientY - sy}px`
      })
      document.addEventListener('mouseup', () => {
        dragging = false
      })

      // 关闭
      el.querySelector('.b-close')?.addEventListener('click', (e) => {
        e.stopPropagation()
        dismissed = true
        el!.style.display = 'none'
      })

      return el
    }

    function ensureStyles(): void {
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = `
        #__adclear_hls_badge {
          position: fixed; right: 12px; bottom: 12px; z-index: 2147483647;
          background: rgba(15,15,23,.92); color: #fff;
          font: 11px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
          border-radius: 10px; padding: 8px 10px;
          min-width: 180px; max-width: 260px;
          box-shadow: 0 4px 14px rgba(0,0,0,.25);
          backdrop-filter: blur(6px);
          transition: opacity .4s; opacity: 1;
          cursor: move; user-select: none;
          display: none;
        }
        #__adclear_hls_badge.faded { opacity: .55; }
        #__adclear_hls_badge .b-hd { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
        #__adclear_hls_badge .b-title { font-weight: 600; font-size: 11px; display: flex; align-items: center; gap: 5px; }
        #__adclear_hls_badge .b-dot { width: 7px; height: 7px; border-radius: 50%; background: #059669; box-shadow: 0 0 6px #10b981; }
        #__adclear_hls_badge .b-close { cursor: pointer; color: #a8a29e; font-size: 13px; line-height: 1; padding: 0 2px; }
        #__adclear_hls_badge .b-close:hover { color: #fff; }
        #__adclear_hls_badge .b-body { font-size: 11px; }
        #__adclear_hls_badge .b-row { display: flex; justify-content: space-between; padding: 2px 0; color: #d4d4d8; }
        #__adclear_hls_badge .b-row b { color: #10b981; font-weight: 600; }
        #__adclear_hls_badge .b-rule { margin-top: 4px; padding-top: 4px; border-top: 1px solid rgba(255,255,255,.1); font-size: 10px; color: #a8a29e; }
      `
      document.head?.appendChild(style)
    }

    function render(el: HTMLElement, s: BadgeStats): void {
      const adsEl = el.querySelector('.b-ads')
      const advEl = el.querySelector('.b-adv')
      const cvEl = el.querySelector('.b-cv')
      const ruleEl = el.querySelector('.b-rule') as HTMLElement | null
      if (adsEl) adsEl.textContent = String(s.ads)
      if (advEl) advEl.textContent = fmtDur(s.adDuration)
      if (cvEl) cvEl.textContent = fmtDur(s.contentDuration)
      if (ruleEl) {
        if (s.ruleName && s.reports > 0) {
          ruleEl.style.display = ''
          ruleEl.textContent = `${i18n('badge_matched_rule')}: ${s.ruleName}`
        } else {
          ruleEl.style.display = 'none'
        }
      }
    }

    function fmtDur(sec: number): string {
      const s = Math.round(sec || 0)
      if (s < 60) return `${s}s`
      const m = Math.floor(s / 60)
      const r = s % 60
      return `${m}m${r ? `${r}s` : ''}`
    }

    logger.info('[AdClear badge] content script loaded')
  },
})

interface SkipRange {
  readonly start: number
  readonly end: number
  readonly duration: number
}

/**
 * 收集文档内全部 video 元素
 *
 * 播放器常把 video 放在 shadow root 内（自定义元素封装），普通
 * querySelector('video') 无法穿透。这里对已声明的 open shadow root 递归收集。
 */
function collectVideos(root: Document | ShadowRoot | null): HTMLVideoElement[] {
  if (!root) return []
  const out: HTMLVideoElement[] = []
  for (const v of Array.from(root.querySelectorAll('video') ?? [])) {
    out.push(v)
  }
  for (const el of Array.from(root.querySelectorAll('*') ?? [])) {
    const shadow = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot
    if (shadow) out.push(...collectVideos(shadow))
  }
  return out
}

/**
 * 从候选 video 中选出真正的播放器元素
 *
 * 页面里常存在多个 video（广告位、预加载占位、隐藏播放器）。评分规则：
 *   1. 正在播放（!paused 且 readyState >= HAVE_CURRENT_DATA）最高优先
 *   2. 已有有效时长（duration 非 NaN）次之
 *   3. 可见面积最大者优先（排除 display:none / 0 尺寸占位）
 */
function pickBestVideo(candidates: readonly HTMLVideoElement[]): HTMLVideoElement | null {
  if (candidates.length === 0) return null
  let best: HTMLVideoElement | null = null
  let bestScore = -1
  for (const v of candidates) {
    let score = 0
    if (v.readyState >= 2) score += 4
    if (Number.isFinite(v.duration) && v.duration > 0) score += 2
    if (!v.paused && !v.ended) score += 1
    const rect = v.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) score += 1
    if (score > bestScore) {
      best = v
      bestScore = score
    }
  }
  return best
}

function runAdSkipInFrame(): void {
  let ranges: SkipRange[] = []
  let skipping = false
  let attached = false

  // 页面播放链路永不替换数据源，时间轴上广告始终存在，有区间即 seek
  function timelineHasAds(_video: HTMLVideoElement): boolean {
    return true
  }

  /** 样本预览期间跳过器必须让路（标记挂在 video 上，跨实例/跨 frame 都可见） */
  function isPreviewHold(video: HTMLVideoElement): boolean {
    return (video as HTMLVideoElement & { _adclearPreviewHold?: boolean })._adclearPreviewHold === true
  }

  function findFrameVideo(): HTMLVideoElement | null {
    const candidates = collectVideos(document)
    for (const f of Array.from(document.querySelectorAll('iframe'))) {
      try {
        candidates.push(...collectVideos(f.contentDocument))
      } catch {
        continue
      }
    }
    return pickBestVideo(candidates)
  }

  function attach(video: HTMLVideoElement): void {
    if (attached) return
    attached = true
    video.addEventListener('timeupdate', () => {
      if (skipping || ranges.length === 0) return
      if (isPreviewHold(video)) return
      const t = video.currentTime
      if (!timelineHasAds(video)) return
      for (const r of ranges) {
        if (t >= r.start && t < r.end) {
          skipping = true
          video.currentTime = r.end + 0.05
          setTimeout(() => {
            skipping = false
          }, 500)
          break
        }
      }
    })
  }

  function tryAttach(): void {
    const v = findFrameVideo()
    if (v) {
      attach(v)
      return
    }
    if (ranges.length === 0) return
    const mo = new MutationObserver(() => {
      const vv = findFrameVideo()
      if (vv) {
        attach(vv)
        mo.disconnect()
      }
    })
    mo.observe(document.documentElement ?? document.body!, { childList: true, subtree: true })
  }

  onMessageAddListener((message: unknown, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false
    const msg = message as { type?: string; adRanges?: unknown }

    // 播放器位于 iframe 内时，播放状态查询会由该 iframe 的本监听器响应。
    // 主 frame 分支的同类监听器拿不到 video 会返回 ok:false，因此子 frame 必须
    // 也注册，否则跨域 iframe 场景下永远读不到播放进度。
    if (msg.type === 'getPlayback') {
      const v = findFrameVideo()
      if (v) {
        sendResponse({
          ok: true,
          currentTime: v.currentTime || 0,
          duration: Number.isFinite(v.duration) ? v.duration : 0,
          src: v.currentSrc || v.src || '',
        })
      } else {
        sendResponse({ ok: false, error: i18n('options_no_video_element') })
      }
      return false
    }

    // 播放器在本 frame 内时，确认卡必须渲染在这里：
    // 若交给主 frame，用户暂停了视频却看不到画面，无法判断分片是否为广告
    if (msg.type === 'openSampleCard') {
      const payload = (msg as { payload?: { tabId?: number } }).payload
      const tabId = payload?.tabId
      if (typeof tabId === 'number' && findFrameVideo()) {
        void openSampleCard(tabId, {
          findVideo: findFrameVideo,
          // 本分支靠 video 上的标记与其它跳过器实例互斥，无需回调本实例的 adSkipState
          onPreviewHoldChange: (holding: boolean) => {
            const v = findFrameVideo()
            if (v) (v as HTMLVideoElement & { _adclearPreviewHold?: boolean })._adclearPreviewHold = holding
          },
        })
      }
      return false
    }

    if (msg.type !== 'hlsFilterResult') return false
    const list = Array.isArray(msg.adRanges) ? (msg.adRanges as SkipRange[]) : []
    if (list.length === 0) return false
    chrome.storage.local.get(['hlsFilterConfig'], (cfg) => {
      const c = (cfg?.hlsFilterConfig as { enableAdSkip?: boolean }) ?? {}
      if (c.enableAdSkip === false) return
      ranges = list
      tryAttach()
      logger.info('[AdClear AdSkip] frame skipper ready, ranges:', list.length)
    })
    return false
  })

  tryAttach()
}