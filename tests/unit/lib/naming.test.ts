/**
 * naming.ts 单元测试
 *
 * 覆盖 extractBaseName + isBadName 两个核心函数
 */

import { describe, it, expect } from 'vitest'
import { extractBaseName, isBadName, resolveDownloadFileName, stripMediaExt } from '@/lib/naming'

describe('naming', () => {
  describe('extractBaseName', () => {
    it('从 m3u8 URL 提取有意义的路径段', () => {
      const url = 'https://cdn.example.com/static/video/episode01/index.m3u8'
      const name = extractBaseName(url)
      expect(name).toBe('episode01')
    })

    it('剔除技术段（index/home/player/cdn/static 等）', () => {
      const url = 'https://example.com/cdn/static/episode01/index.m3u8'
      const name = extractBaseName(url)
      expect(name).toBe('episode01')
    })

    it('全部被剔除时回退到 hostname', () => {
      const url = 'https://example.com/index.m3u8'
      const name = extractBaseName(url)
      expect(name).toBe('example.com')
    })

    it('去 www. 前缀', () => {
      const url = 'https://www.example.com/index.m3u8'
      const name = extractBaseName(url)
      expect(name).toBe('example.com')
    })

    it('限长 50 字符', () => {
      const longSegment = 'a'.repeat(100)
      const url = `https://example.com/${longSegment}/index.m3u8`
      const name = extractBaseName(url)
      expect(name.length).toBeLessThanOrEqual(50)
    })

    it('非法 URL 返回 video 兜底', () => {
      const name = extractBaseName('not-a-url')
      expect(name).toBe('video')
    })

    it('空字符串返回 video 兜底', () => {
      const name = extractBaseName('')
      expect(name).toBe('video')
    })

    it('多段拼接用 _ 连接', () => {
      const url = 'https://example.com/movies/season1/episode01/index.m3u8'
      const name = extractBaseName(url)
      expect(name).toBe('movies_season1_episode01')
    })

    it('清理非法文件名字符', () => {
      const url = 'https://example.com/视频:名/称/index.m3u8'
      const name = extractBaseName(url)
      // : 被替换为 _
      expect(name).not.toContain(':')
    })
  })

  describe('isBadName', () => {
    it('空字符串返回 true', () => {
      expect(isBadName('')).toBe(true)
      expect(isBadName(undefined)).toBe(true)
    })

    it('长度 < 3 返回 true', () => {
      expect(isBadName('ab')).toBe(true)
    })

    it('长度 >= 3 的正常名返回 false', () => {
      expect(isBadName('我的视频')).toBe(false)
      expect(isBadName('episode01')).toBe(false)
    })

    it('技术段名返回 true', () => {
      expect(isBadName('index')).toBe(true)
      expect(isBadName('home')).toBe(true)
      expect(isBadName('player')).toBe(true)
      expect(isBadName('video')).toBe(true)
      expect(isBadName('cdn')).toBe(true)
      expect(isBadName('static')).toBe(true)
    })

    it('无标题/未知类返回 true', () => {
      expect(isBadName('无标题')).toBe(true)
      expect(isBadName('untitled')).toBe(true)
      expect(isBadName('unknown')).toBe(true)
    })

    it('纯数字返回 true', () => {
      expect(isBadName('12345')).toBe(true)
    })

    it('纯符号返回 true', () => {
      expect(isBadName('___')).toBe(true)
      expect(isBadName('---')).toBe(true)
    })

    it('不含字母或中文返回 true', () => {
      expect(isBadName('123')).toBe(true)
      expect(isBadName('...')).toBe(true)
    })

    it('trim 后判断', () => {
      expect(isBadName('  ab  ')).toBe(true)  // trim 后长度 2
      expect(isBadName('  abc  ')).toBe(false) // trim 后长度 3
    })

    it('播放器壳页面名返回 true（应回退到页面标题）', () => {
      expect(isBadName('DPlayer播放器')).toBe(true)
      expect(isBadName('dplayer播放器')).toBe(true)
      expect(isBadName('ckplayer播放器')).toBe(true)
      expect(isBadName('H5 Player')).toBe(true)
      expect(isBadName('web player')).toBe(true)
      expect(isBadName('DPlayer')).toBe(true)
      expect(isBadName('播放器')).toBe(true)
      expect(isBadName('在线播放')).toBe(true)
    })

    it('页面脚本名返回 true', () => {
      expect(isBadName('index.php')).toBe(true)
      expect(isBadName('index.html')).toBe(true)
      expect(isBadName('playlist.m3u8')).toBe(true)
    })

    it('中文泛化播放器标题返回 true', () => {
      expect(isBadName('视频播放')).toBe(true)
      expect(isBadName('视频播放器')).toBe(true)
      expect(isBadName('播放视频')).toBe(true)
      expect(isBadName('正在播放')).toBe(true)
      expect(isBadName('视频加载中')).toBe(true)
      expect(isBadName('加载中')).toBe(true)
      expect(isBadName('高清播放')).toBe(true)
      expect(isBadName('电影播放')).toBe(true)
      expect(isBadName('在线视频')).toBe(true)
    })

    it('十六进制哈希名返回 true', () => {
      expect(isBadName('d6be5c66a74ed4aa0b90a12fbdd5e352')).toBe(true)
    })

    it('真实站点标题不是坏名', () => {
      expect(isBadName('之后3_电影_高清完整版在线观看-_影视窝')).toBe(false)
    })
  })

  describe('resolveDownloadFileName', () => {
    it('坏文件名回退到页面标题', () => {
      expect(
        resolveDownloadFileName({
          fileName: '视频播放',
          pageTitle: '之后3_电影_高清完整版在线观看-_影视窝',
        }),
      ).toBe('之后3_电影_高清完整版在线观看-_影视窝')
    })

    it('URL 末段技术名（index.m3u8 / playlist.m3u8）回退到页面标题', () => {
      expect(resolveDownloadFileName({ fileName: 'index.m3u8', pageTitle: '我的电影 第一集' })).toBe('我的电影 第一集')
      expect(resolveDownloadFileName({ fileName: 'playlist.m3u8', pageTitle: '我的电影 第一集' })).toBe('我的电影 第一集')
    })

    it('文件名与页面标题都坏时回退到 URL baseName', () => {
      expect(
        resolveDownloadFileName({
          fileName: 'index.m3u8',
          pageTitle: '正在播放',
          url: 'https://cdn.example.com/movies/ep01/index.m3u8',
        }),
      ).toBe('movies_ep01')
    })

    it('正常文件名原样保留并清理非法字符', () => {
      expect(resolveDownloadFileName({ fileName: '我的电影/第一集.mp4' })).toBe('我的电影_第一集.mp4')
    })

    it('无任何可用来源返回 undefined', () => {
      expect(resolveDownloadFileName({})).toBeUndefined()
    })

    it('URL 兜底值也是技术名时返回 undefined', () => {
      expect(
        resolveDownloadFileName({
          fileName: '视频播放',
          pageTitle: '正在播放',
          url: 'not-a-url',
        }),
      ).toBeUndefined()
    })
  })

  describe('stripMediaExt', () => {
    it('剥离常见媒体扩展名', () => {
      expect(stripMediaExt('我的电影.mp4')).toBe('我的电影')
      expect(stripMediaExt('index.m3u8')).toBe('index')
      expect(stripMediaExt('segment.M4S')).toBe('segment')
    })

    it('无扩展名原样返回', () => {
      expect(stripMediaExt('我的电影')).toBe('我的电影')
      expect(stripMediaExt('报告.2024')).toBe('报告.2024')
    })

    it('拼接后缀不会出现双重扩展名', () => {
      expect(`${stripMediaExt('我的电影.mp4')}_cleaned.m3u8`).toBe('我的电影_cleaned.m3u8')
      expect(`${stripMediaExt('我的电影.mkv')}_cleaned.ts`).toBe('我的电影_cleaned.ts')
    })
  })
})