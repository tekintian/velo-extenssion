/**
 * build-info.ts 单元测试
 *
 * 覆盖扩展构建信息的读取与展示：
 *   - 非扩展环境（chrome 不可用）不抛错，降级为空值
 *   - manifest 版本读取
 *   - formatBuildLabel 的版本 / commit / dirty 拼接
 *   - buildInfoFields 握手上报字段
 *
 * 注意：`__GIT_*__` 是 wxt 构建期注入的常量，vitest 不经过 wxt define，
 * 因此这里只覆盖「未注入时安全降级」的分支，git 信息由 typeof 守卫保证零异常。
 */

import { describe, it, expect, afterEach, vi } from 'vitest'
import { getExtensionBuildInfo, formatBuildLabel, buildInfoFields } from '@/lib/build-info'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('getExtensionBuildInfo', () => {
  it('chrome 不可用时不抛错并降级为空版本', () => {
    const info = getExtensionBuildInfo()
    expect(info.version).toBe('')
    expect(info.gitShort).toBe('')
    expect(info.gitDirty).toBe(false)
  })

  it('读取 manifest 版本', () => {
    vi.stubGlobal('chrome', {
      runtime: { getManifest: () => ({ version: '2.0.0' }) },
    })
    expect(getExtensionBuildInfo().version).toBe('2.0.0')
  })
})

describe('formatBuildLabel', () => {
  it('拼接版本 / commit / dirty', () => {
    const info = {
      ...getExtensionBuildInfo(),
      version: '2.0.0',
      gitShort: '77faa7e',
      gitDirty: false,
    }
    expect(formatBuildLabel(info)).toBe('v2.0.0 · 77faa7e')
    expect(formatBuildLabel({ ...info, gitDirty: true })).toBe('v2.0.0 · 77faa7e · dirty')
  })

  it('无 git 信息时退化为仅版本号', () => {
    expect(formatBuildLabel({ ...getExtensionBuildInfo(), version: '2.0.0', gitShort: '' })).toBe(
      'v2.0.0',
    )
  })
})

describe('buildInfoFields', () => {
  it('空值以空串 / false 上报，桌面端按未上报处理', () => {
    expect(buildInfoFields()).toEqual({
      extension_version: '',
      git_short: '',
      git_dirty: false,
    })
  })
})