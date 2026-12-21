/**
 * 带超时与重试的 fetch
 *
 * 扩展后台（Service Worker）里所有外网请求都应走这里：
 * 部分 CDN 节点异常时会长时间挂起（实测央视某节点 9s 后才返回 504），
 * 无上限的 fetch 会把整个消息处理链路拖过调用方的超时窗口，
 * 最终表现为「页面 hook 检测超时、角标与跳过迟迟不生效」。
 */

export interface FetchWithTimeoutOptions {
  /** fetch 的 init（headers / cache / method 等） */
  readonly init?: RequestInit
  /** 单次请求超时（毫秒），默认 5000 */
  readonly timeoutMs?: number
  /** 总尝试次数（含首次），默认 3 */
  readonly retries?: number
  /** 重试基础间隔（毫秒），指数退避，默认 500 */
  readonly retryBaseMs?: number
  /** 命中哪些 HTTP 状态码需要重试，默认 5xx 与 429 */
  readonly retryOnStatus?: (status: number) => boolean
  /** 日志用标签，默认 url */
  readonly label?: string
  /** 每次重试前的回调（用于打日志） */
  readonly onRetry?: (attempt: number, error: Error) => void
}

const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_RETRIES = 3
const DEFAULT_RETRY_BASE_MS = 500

const defaultRetryOnStatus = (status: number): boolean => status >= 500 || status === 429

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 执行带超时的单次请求（超时即 abort，不残留悬挂连接）
 */
export async function fetchOnce(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
  label?: string,
): Promise<Response> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  let timedOut = false
  const timer = controller
    ? setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
    : null

  try {
    const res = await fetch(url, controller ? { ...init, signal: controller.signal } : init)
    return res
  } catch (e) {
    if (timedOut) throw new Error(`timeout after ${timeoutMs}ms${label ? `: ${label}` : ''}`)
    throw e
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * 带超时与指数退避重试的 fetch
 *
 * 非可重试的错误状态码（如 404）会原样返回 Response，由调用方判断 res.ok，
 * 避免把「资源不存在」也当成瞬时故障反复重试。
 */
export async function fetchWithTimeout(
  url: string,
  options: FetchWithTimeoutOptions = {},
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retries = Math.max(1, options.retries ?? DEFAULT_RETRIES)
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS
  const retryOnStatus = options.retryOnStatus ?? defaultRetryOnStatus
  const label = options.label ?? url

  let lastError: Error = new Error('fetch failed')

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetchOnce(url, options.init, timeoutMs, label)
      if (res.ok || !retryOnStatus(res.status)) return res
      lastError = new Error(`HTTP ${res.status}`)
    } catch (e) {
      lastError = e as Error
    }

    if (attempt < retries) {
      options.onRetry?.(attempt, lastError)
      await sleep(retryBaseMs * Math.pow(2, attempt - 1))
    }
  }

  throw lastError
}