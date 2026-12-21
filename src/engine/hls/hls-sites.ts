import { persistentStorage, settingsStore } from '@/lib/storage'
import { DEFAULT_SETTINGS, type Settings } from '@/types'

export const HLS_SITE_SEEDS: string[] = [
  'iqiyi.com',
  'youku.com',
  'mgtv.com',
  'pptv.com',
  'ixigua.com',
  'migu.cn',
  'le.com',
  'pplive.cn',
  'letv.com',
  'youtube.com',
  'youtu.be',
  'netflix.com',
  'qiqi89.com',
  'vidhub.tv',
  'www.qianbianse.com',
  // 央视系（tv.cctv.cn 直播页使用 live.worker.js 拉流，站点不在白名单时
  // 委派直接判为 site-not-allowed，页面 hook 与后台嗅探都不会生效）
  'cctv.cn',
  'cctv.com',
  'cntv.cn',
]

/**
 * 本批次新增的种子站点
 *
 * 老版本一次性种子初始化（hlsSitesSeeded=true）已经写入过列表，
 * 升级时需要把本批次新增的种子补进去，但不能把用户手动删除的老种子重新加回，
 * 因此迁移时以「当前种子 - 本批次新增」视为历史已应用集合。
 */
const SEEDS_ADDED_IN_THIS_BATCH: string[] = ['cctv.cn', 'cctv.com', 'cntv.cn']

const SEED_INIT_KEY = 'hlsSitesSeeded'
const APPLIED_SEEDS_KEY = 'hlsAppliedSeeds'
const MAX_LEARNED_SITES = 500

export function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

export function matchDomain(domain: string, pattern: string): boolean {
  const d = domain.toLowerCase()
  const p = pattern.toLowerCase()
  if (d === p) return true
  if (d.endsWith('.' + p)) return true
  return false
}

export function isInList(list: string[], domain: string): boolean {
  if (!domain) return false
  const lower = domain.toLowerCase()
  return list.some((pattern) => matchDomain(lower, pattern))
}

export function addSite(list: string[], domain: string): string[] {
  const normalized = domain.toLowerCase().trim()
  if (!normalized) return list
  if (isInList(list, normalized)) return list
  return [...list, normalized]
}

export function removeSite(list: string[], domain: string): string[] {
  const normalized = domain.toLowerCase().trim()
  if (!normalized) return list
  return list.filter((s) => !matchDomain(s, normalized))
}

export function getActiveSiteList(settings: Settings): string[] {
  return settings.hlsRunMode === 'smart'
    ? settings.hlsLearnedSites
    : settings.hlsEnabledSites
}

export function isHlsSite(domain: string, settings: Settings): boolean {
  if (!domain) return false
  if (isInList(settings.hlsDisabledSites, domain)) return false
  return isInList(getActiveSiteList(settings), domain)
}

export async function initSeedSitesIfNeeded(runMode: 'smart' | 'manual'): Promise<void> {
  const appliedSeeds = await persistentStorage.get<string[]>(APPLIED_SEEDS_KEY)
  const legacySeeded = await persistentStorage.get<boolean>(SEED_INIT_KEY)

  // 历史已应用集合：优先读新键；老版本（只有 hlsSitesSeeded 布尔值）迁移时
  // 视为「除本批次新增外都已应用」，避免把用户手动删除的老种子重新加回。
  const appliedSet = new Set<string>(
    appliedSeeds ?? (legacySeeded ? HLS_SITE_SEEDS.filter((s) => !SEEDS_ADDED_IN_THIS_BATCH.includes(s)) : []),
  )
  const missingSeeds = HLS_SITE_SEEDS.filter((s) => !appliedSet.has(s))

  if (missingSeeds.length === 0) {
    if (!legacySeeded || appliedSeeds === undefined) {
      await persistentStorage.set(APPLIED_SEEDS_KEY, [...HLS_SITE_SEEDS])
      await persistentStorage.set(SEED_INIT_KEY, true)
    }
    return
  }

  const stored = await settingsStore.get<Partial<Settings>>()
  const settings = { ...DEFAULT_SETTINGS, ...stored }
  const targetList = runMode === 'smart'
    ? settings.hlsLearnedSites
    : settings.hlsEnabledSites

  const merged = [...new Set([...targetList, ...missingSeeds])]

  if (runMode === 'smart') {
    await settingsStore.set<Partial<Settings>>({ hlsLearnedSites: merged })
  } else {
    await settingsStore.set<Partial<Settings>>({ hlsEnabledSites: merged })
  }
  await persistentStorage.set(APPLIED_SEEDS_KEY, [...HLS_SITE_SEEDS])
  await persistentStorage.set(SEED_INIT_KEY, true)
}

export async function supplementSeedSites(runMode: 'smart' | 'manual'): Promise<{ added: number }> {
  const stored = await settingsStore.get<Partial<Settings>>()
  const settings = { ...DEFAULT_SETTINGS, ...stored }
  const targetList = runMode === 'smart'
    ? settings.hlsLearnedSites
    : settings.hlsEnabledSites

  const currentSet = new Set(targetList.map((s) => s.toLowerCase()))
  const missingSeeds = HLS_SITE_SEEDS.filter((s) => !currentSet.has(s))

  if (missingSeeds.length === 0) return { added: 0 }

  const merged = [...targetList, ...missingSeeds]
  if (runMode === 'smart') {
    await settingsStore.set<Partial<Settings>>({ hlsLearnedSites: merged })
  } else {
    await settingsStore.set<Partial<Settings>>({ hlsEnabledSites: merged })
  }
  return { added: missingSeeds.length }
}

export async function addLearnedSite(domain: string): Promise<boolean> {
  const normalized = domain.toLowerCase().trim()
  if (!normalized) return false

  const stored = await settingsStore.get<Partial<Settings>>()
  const settings = { ...DEFAULT_SETTINGS, ...stored }

  if (isInList(settings.hlsDisabledSites, normalized)) return false
  if (isInList(settings.hlsLearnedSites, normalized)) return false

  const trimmed = settings.hlsLearnedSites.length >= MAX_LEARNED_SITES
    ? settings.hlsLearnedSites.slice(settings.hlsLearnedSites.length - MAX_LEARNED_SITES + 1)
    : settings.hlsLearnedSites
  const updated = [...trimmed, normalized]
  await settingsStore.set<Partial<Settings>>({ hlsLearnedSites: updated })
  return true
}