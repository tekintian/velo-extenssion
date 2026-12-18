/**
 * 扩展构建信息（版本号 + git commit）
 *
 * 信源唯一：git 元数据由 `wxt.config.ts` 在构建期采集，经 vite `define` 注入常量；
 * 运行时不自行读取 git、不重复推导，避免与构建口径漂移。
 *
 * 硬约束：git 信息**不得**拼进 `manifest.version`。Chrome / Web Store 要求 version
 * 为 1–4 段纯数字，`2.0.0+77faa7e` 这类 semver build metadata 会直接被拒绝加载，
 * 也会破坏 update.xml 的版本比较。git 信息只作为独立元数据展示与上报。
 *
 * 常量访问一律走 `typeof` 守卫：vitest 不经过 wxt 的 define 注入，
 * 直接引用未定义标识符会抛 ReferenceError。
 */

declare const __GIT_SHA__: string | undefined
declare const __GIT_SHORT__: string | undefined
declare const __GIT_REF__: string | undefined
declare const __GIT_DIRTY__: boolean | undefined
declare const __COMMIT_TIME__: string | undefined
declare const __DEV__: boolean | undefined

export interface ExtensionBuildInfo {
  /** manifest 版本号（与「关于」页同源，禁止硬编码） */
  version: string
  /** git 完整 commit SHA（无 git 环境为空串） */
  gitSha: string
  /** git 短 commit（7 位，无 git 环境为空串） */
  gitShort: string
  /** 分支名；detached HEAD 时为 detached 或 CI 环境变量值 */
  gitRef: string
  /** 工作区是否有未提交的已跟踪改动（已排除 public/_locales 生成物） */
  gitDirty: boolean
  /** 最后一次提交时间（ISO 8601，无 git 环境为空串） */
  commitTime: string
  /** 构建模式 */
  profile: 'dev' | 'build'
}

function readConst(value: string | undefined): string {
  return typeof value === 'string' && value !== 'unknown' ? value : ''
}

function readDirty(value: boolean | undefined): boolean {
  return typeof value === 'boolean' ? value : false
}

/** 读取扩展构建信息（编译期常量 + manifest 版本，零 I/O） */
export function getExtensionBuildInfo(): ExtensionBuildInfo {
  let version = ''
  try {
    version = chrome.runtime.getManifest().version || ''
  } catch {
    // service worker 早期阶段 / 非扩展环境（测试）时 chrome.runtime 可能不可用
  }
  return {
    version,
    gitSha: readConst(typeof __GIT_SHA__ === 'undefined' ? undefined : __GIT_SHA__),
    gitShort: readConst(typeof __GIT_SHORT__ === 'undefined' ? undefined : __GIT_SHORT__),
    gitRef: readConst(typeof __GIT_REF__ === 'undefined' ? undefined : __GIT_REF__),
    gitDirty: readDirty(typeof __GIT_DIRTY__ === 'undefined' ? undefined : __GIT_DIRTY__),
    commitTime: readConst(typeof __COMMIT_TIME__ === 'undefined' ? undefined : __COMMIT_TIME__),
    profile: typeof __DEV__ !== 'undefined' && __DEV__ === true ? 'dev' : 'build',
  }
}

/** 形如 `v2.0.0 · 77faa7e · dirty`；无 git 信息时退化为 `v2.0.0` */
export function formatBuildLabel(info: ExtensionBuildInfo = getExtensionBuildInfo()): string {
  const parts = [`v${info.version || '0.0.0'}`]
  if (info.gitShort) parts.push(info.gitShort)
  if (info.gitDirty) parts.push('dirty')
  return parts.join(' · ')
}

/**
 * 握手上报给桌面端的构建字段
 *
 * 空串表示「未知」，桌面端按 `None` 处理，避免把 unknown 当真实值展示。
 */
export function buildInfoFields(): {
  extension_version: string
  git_short: string
  git_dirty: boolean
} {
  const info = getExtensionBuildInfo()
  return {
    extension_version: info.version,
    git_short: info.gitShort,
    git_dirty: info.gitDirty,
  }
}