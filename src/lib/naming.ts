/**
 * 文件名提取与"无意义段"识别工具
 *
 * 抽取自 sniffer.ts 与 hls/handler.ts 中重复的命名规则。
 * 用于从 m3u8/页面 URL 中提取对用户友好的文件名。
 *
 * 规则：剔除 URL 路径中的"技术段"（index/home/player/cdn/static 等），
 * 保留有意义的内容段，拼接为 baseName。
 */

/**
 * 无意义 URL 路径段（技术/通用名，对用户无信息量）
 *
 * 三处原重复定义（sniffer.ts:507 / handler.ts:491 / handler.ts:575）已统一抽取到此。
 * 修改时只需改这一处。
 */
const BAD_SEG_RE =
  /^(?:index|home|homepage|main|default|start|top|bottom|left|right|middle|center|content|body|page|p|menu|header|footer|sidebar|aside|section|wrapper|container|app|root|layout|component|video|player|online|play|h5|web|mixed|playlist|master|vod|hls|dash|audio|segment|segments|ts|m3u8|mp4|flv|3gp|img|images|image|photo|pic|thumb|thumbnail|cdn|static|public|assets|resource|resources|file|files|stream|streams|media|live|origin|backup|temp|tmp|cache|downloads|download|upload|uploads|api|admin|user|login|register|auth|profile|search|list|all|new|create|edit|delete|update|view|show|add|remove|[0-9a-f]{16,})$/i

/**
 * 无意义文件名（含无标题/未知/test/纯数字/纯符号等，比 BAD_SEG_RE 更宽）
 *
 * 用于识别"无信息量文件名"（hls/handler.ts 下载命名、badge / player-panel 的
 * 标题校验、download-client 的推送文件名兜底），命中则回退到页面标题或 baseName。
 * 在 BAD_SEG_RE 基础上扩展：无标题/untitled/unknown/test/demo/sample/example +
 * 4~6 位纯数字 + 纯符号串 + 16 位以上十六进制哈希名 + 播放器壳页面标题（播放器/视频播放/正在播放/加载中 等）。
 */
const BAD_NAME_RE =
  /^(?:(?:[a-z0-9_-]+)\s*player|index|home|homepage|main|default|start|top|bottom|left|right|middle|center|content|body|page|p|menu|header|footer|sidebar|aside|section|wrapper|container|app|root|layout|component|video|player|.*\s*播放器|播放器|在线播放|在线观看|视频播放|视频播放器|播放视频|正在播放|视频加载中|加载中|正在加载|高清播放|超清播放|蓝光播放|电影播放|影片播放|影视播放|视频页面|播放页面|在线视频|视频在线观看|视频在线播放|.*\.html|.*\.htm|.*\.php|.*\.m3u8|.*\.mp4|.*\.ts|online|play|h5|web|new\s*tab|无标题|untitled|unknown|test|demo|sample|example|mixed|playlist|master|vod|hls|dash|audio|segment|segments|ts|m3u8|mp4|flv|3gp|img|images|image|photo|pic|thumb|thumbnail|cdn|static|public|assets|resource|resources|file|files|stream|streams|media|live|origin|backup|temp|tmp|cache|tempfile|downloads|download|upload|uploads|api|admin|user|login|register|auth|profile|search|list|all|new|create|edit|delete|update|view|show|add|remove|[0-9a-f]{16,}|[0-9]{4,6}|\/?[\s*_\-|·]+\/?)$/i

/**
 * 从 m3u8 URL 提取 baseName（剔除技术段，拼接所有有意义路径段）
 *
 * 算法：
 *   1. 取 URL pathname，按 `/` 分段
 *   2. 剔除扩展名 + 长度 < 2 + 命中 BAD_SEG_RE 的段
 *   3. 剩余段用 `_` 拼接
 *   4. 全部被剔除时回退到 hostname（去 www. 前缀）
 *   5. 清理非法文件名字符，限长 50 字符
 *
 * @example
 *   extractBaseName('https://cdn.example.com/static/video/我的视频/index.m3u8') → '我的视频'
 *   extractBaseName('https://example.com/index.m3u8') → 'example.com'
 */
export function extractBaseName(url: string): string {
  try {
    const u = new URL(url)
    const segs = u.pathname.replace(/\/+$/, '').split('/').filter(Boolean)
    let name = segs
      .map((s) => s.replace(/\.[^.]+$/, ''))
      .filter((s) => s.length >= 2 && !BAD_SEG_RE.test(s))
      .join('_')
    if (!name) name = u.hostname.replace(/^www\./, '')
    name = name.replace(/[\\/:*?"<>|\s]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '')
    if (name.length > 50) name = name.slice(-50)
    return name || 'video'
  } catch {
    return 'video'
  }
}

/**
 * 判断文件名是否为"无信息量"（应回退到 baseName）
 *
 * 用于 hls/handler.ts 中识别 pageTitle / og:title / payloadFileName 是否
 * 值得作为最终文件名。命中以下任一条件视为无效：
 *   - 空或长度 < 3
 *   - 命中 BAD_NAME_RE（无标题/unknown/test/纯数字/纯符号等）
 *   - 不含任何字母或中文字符（纯符号/纯数字已在上一步覆盖，这里防御性）
 */
export function isBadName(s: string | undefined): boolean {
  if (!s) return true
  const t = s.trim()
  if (t.length < 3) return true
  if (BAD_NAME_RE.test(t)) return true
  if (/^[^a-z\u4e00-\u9fa5]*$/i.test(t)) return true
  return false
}

/** 清理文件系统非法字符（保留扩展名） */
function sanitizeFileName(s: string): string {
  return s
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/_{2,}/g, '_')
    .trim()
    .slice(0, 200)
}

/** 媒体扩展名（校验时需剥离，避免 .mp4/.m3u8 被 BAD_NAME_RE 误伤） */
const MEDIA_EXT_RE = /\.(mp4|m3u8|ts|flv|mkv|webm|mov|avi|m4v|m4s)$/i

/**
 * 页面/脚本类扩展名
 *
 * URL 末段带这些后缀说明是「页面或接口」而不是资源文件（download.php / index.html），
 * 不能当作下载文件名使用。
 */
const NON_FILE_EXT_RE =
  /\.(?:php|phtml|asp|aspx|ashx|axd|jsp|jspx|do|action|cgi|pl|html?|shtml|xhtml|js|mjs|json|xml|css|txt)$/i

/**
 * URL 末段是否为「像资源文件名」的字符串
 *
 * 判定条件：有真实扩展名 + 非页面/脚本后缀 + 主体段有信息量
 * （纯哈希 / 纯数字 / 技术段 / 无字母中文 一律视为无信息量，如 `ccpi6l1c6zb7`）。
 *
 * @example
 *   isFileLikeName('Navicat_Premium_17.3.4_[TNT].dmg') → true
 *   isFileLikeName('download.php') → false
 *   isFileLikeName('ccpi6l1c6zb7') → false（无扩展名）
 */
export function isFileLikeName(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return false
  const ext = name.slice(dot + 1)
  if (!/^[a-z0-9]{1,12}$/i.test(ext)) return false
  if (NON_FILE_EXT_RE.test(name)) return false
  const stem = name.slice(0, dot)
  if (!stem) return false
  // 主体段无信息量：哈希 / 纯数字 / 技术段 / 无字母或中文
  if (/^[0-9a-f]{16,}$/i.test(stem)) return false
  if (/^[0-9]{4,}$/.test(stem)) return false
  if (BAD_SEG_RE.test(stem)) return false
  if (/^[^a-z\u4e00-\u9fa5]*$/i.test(stem)) return false
  return true
}

/**
 * 从 URL 末段提取原始文件名（百分号解码，解码失败保留原样）
 *
 * @example
 *   fileNameFromUrl('https://cdn.x.com/d/abc/Navicat_Premium_17.3.4_%5BTNT%5D.dmg')
 *     → 'Navicat_Premium_17.3.4_[TNT].dmg'
 *   fileNameFromUrl('https://send.now/ccpi6l1c6zb7') → 'ccpi6l1c6zb7'
 */
export function fileNameFromUrl(url: string): string {
  try {
    const u = new URL(url)
    const segs = u.pathname.replace(/\/+$/, '').split('/').filter(Boolean)
    const last = segs[segs.length - 1] ?? ''
    if (!last) return ''
    try {
      return decodeURIComponent(last)
    } catch {
      return last
    }
  } catch {
    return ''
  }
}

/**
 * 剥离媒体扩展名，返回纯名称
 *
 * 用于需要自行拼接后缀的场景（`${stem}_cleaned.m3u8` / `${stem}_cleaned.mp4`），
 * 否则「我的电影.mp4」会变成「我的电影.mp4_cleaned.m3u8」。
 */
export function stripMediaExt(name: string): string {
  return name.replace(MEDIA_EXT_RE, '')
}

/**
 * 解析下载/推送用的最终文件名
 *
 * 优先级：调用方文件名 > 页面标题 > URL baseName。
 *
 * 播放器壳页面（dplayer.html / super.php?url=...）的 document.title 常是
 * 「视频播放」「正在播放」「DPlayer播放器」这类无信息量名称，content script
 * 在跨域 iframe 内也拿不到顶层标题，只能把坏名字传上来。因此推送前必须在这里
 * 统一做一次 isBadName 校验：坏名字一律丢弃，回退到页面标题（顶层 tab title），
 * 再回退到 URL 提取的 baseName，避免桌面端出现「视频播放_cleaned.mp4」这类文件。
 *
 * @example
 *   resolveDownloadFileName({ fileName: '视频播放', pageTitle: '之后3_电影_高清完整版在线观看-_影视窝' })
 *     → '之后3_电影_高清完整版在线观看-_影视窝'
 *   resolveDownloadFileName({ fileName: 'index.m3u8', pageTitle: '', url: 'https://cdn.x.com/movies/ep01/index.m3u8' })
 *     → 'movies_ep01'
 */
export function resolveDownloadFileName(opts: {
  fileName?: string | undefined
  pageTitle?: string | undefined
  url?: string | undefined
}): string | undefined {
  const { fileName, pageTitle, url } = opts
  // 扩展名参与 BAD_NAME_RE 匹配（.*\.mp4 / .*\.m3u8），会误伤「我的电影.mp4」这类
  // 合法文件名，因此校验主体时先剥掉扩展名，通过后仍保留原文件名
  const stem = fileName ? stripMediaExt(fileName) : ''
  if (stem && !isBadName(stem)) return sanitizeFileName(fileName!)
  if (pageTitle && !isBadName(pageTitle)) return sanitizeFileName(pageTitle)
  if (url) {
    // extractBaseName 在路径全被剔除时会回退 hostname / 'video' 兜底值，
    // 后者同样是无信息量名字，必须再校验一次，宁可返回 undefined 交给客户端自行命名
    const base = extractBaseName(url)
    if (!isBadName(base)) return base
  }
  return undefined
}

/**
 * 无信息量短码（分享码 / 资源 ID）
 *
 * 纯字母数字且长度 ≥ 8 的「词元」几乎都是短链码（`ccpi6l1c6zb7`），
 * 既不像资源文件名，也不像页面标题，不应用作下载文件名。
 */
const TOKEN_LIKE_RE = /^[0-9a-z]{8,}$/i

/**
 * 判断字符串是否「不足以作为下载文件名」
 *
 * 比 isBadName 更严格：额外把无扩展名的短码（分享码/资源 ID）判为无信息量。
 * 用于普通下载文件名兜底链，避免把 `ccpi6l1c6zb7` 这类短码一路传下去。
 */
export function isLowInfoName(name: string | undefined): boolean {
  if (!name) return true
  if (isBadName(name)) return true
  if (isFileLikeName(name)) return false
  return TOKEN_LIKE_RE.test(stripMediaExt(name))
}

/**
 * 解析「普通文件下载」（浏览器 downloads.onCreated 接管）的最终文件名
 *
 * 与 resolveDownloadFileName 的差别在优先级：普通下载的 URL 末段几乎就是服务器给的
 * 真实文件名，是最可信的来源，必须优先使用；页面标题/baseName 只能兜底。
 *
 * 反例（旧实现踩过的坑）：send.now 分享页 `send.now/ccpi6l1c6zb7` 点下载，
 * 真实地址是 `dl4130.usercdn.com/d/<hash>/Navicat_Premium_17.3.4_%5BTNT%5D.dmg`，
 * 旧实现拿页面标题/分享短码当文件名，最终落盘成 `ccpi6l1c6zb7`。
 *
 * 优先级：URL 末段（像资源文件名时）> 浏览器建议名（Content-Disposition）> 页面标题 > URL baseName
 *
 * @example
 *   resolvePlainDownloadFileName({
 *     url: 'https://dl.usercdn.com/d/abc/Navicat_Premium_17.3.4_%5BTNT%5D.dmg',
 *     suggestedName: 'ccpi6l1c6zb7',
 *     pageTitle: 'ccpi6l1c6zb7',
 *   }) → 'Navicat_Premium_17.3.4_[TNT].dmg'
 *
 *   resolvePlainDownloadFileName({
 *     url: 'https://site.com/download.php?id=9',
 *     suggestedName: '真实名字.zip',
 *   }) → '真实名字.zip'（URL 末段是脚本页，回退到 Content-Disposition 建议名）
 */
export function resolvePlainDownloadFileName(opts: {
  url?: string | undefined
  suggestedName?: string | undefined
  pageTitle?: string | undefined
}): string | undefined {
  const { url, suggestedName, pageTitle } = opts
  if (url) {
    const fromUrl = fileNameFromUrl(url)
    if (fromUrl && isFileLikeName(fromUrl)) return sanitizeFileName(fromUrl)
  }
  if (suggestedName && !isLowInfoName(suggestedName)) return sanitizeFileName(suggestedName)
  if (pageTitle && !isLowInfoName(pageTitle)) return sanitizeFileName(pageTitle)
  if (url) {
    const base = extractBaseName(url)
    if (!isLowInfoName(base)) return base
  }
  return undefined
}