/**
 * naming.ts 单元测试
 *
 * 覆盖 extractBaseName + isBadName 两个核心函数
 */

import { describe, it, expect } from 'vitest'
import { extractBaseName, isBadName, resolveDownloadFileName, resolvePlainDownloadFileName, isFileLikeName, fileNameFromUrl, stripMediaExt, extFromContentType, pseudoUrlFallbackName } from '@/lib/naming'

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

  describe('isFileLikeName', () => {
    it('带真实扩展名的资源名判定为 true', () => {
      expect(isFileLikeName('Navicat_Premium_17.3.4_[TNT].dmg')).toBe(true)
      expect(isFileLikeName('setup_v2.1.0.exe')).toBe(true)
      expect(isFileLikeName('我的电影.mp4')).toBe(true)
    })
    it('无扩展名的分享短码判定为 false', () => {
      expect(isFileLikeName('ccpi6l1c6zb7')).toBe(false)
    })

    it('页面/脚本后缀判定为 false', () => {
      expect(isFileLikeName('download.php')).toBe(false)
      expect(isFileLikeName('index.html')).toBe(false)
      expect(isFileLikeName('api.json')).toBe(false)
    })

    it('纯哈希 / 纯数字主体判定为 false', () => {
      expect(isFileLikeName('d6be5c66a74ed4aa0b90a12fbdd5e352.zip')).toBe(false)
      expect(isFileLikeName('20240101.zip')).toBe(false)
    })

    it('技术段主体判定为 false', () => {
      expect(isFileLikeName('index.zip')).toBe(false)
    })

    it('CDN 变换后缀（.image）判定为 false', () => {
      // 字节系图床把 mp4 也挂在 `~tplv-xxx-image.image` 模板后缀下，不是真实文件格式
      expect(isFileLikeName('abc~tplv-123-image.image')).toBe(false)
    })

    it('空名 / 仅扩展名判定为 false', () => {
      expect(isFileLikeName('')).toBe(false)
      expect(isFileLikeName('.zip')).toBe(false)
      expect(isFileLikeName('abc.')).toBe(false)
    })
  })

  describe('fileNameFromUrl', () => {
    it('百分号解码 URL 末段', () => {
      expect(fileNameFromUrl('https://dl.usercdn.com/d/abc/Navicat_Premium_17.3.4_%5BTNT%5D.dmg'))
        .toBe('Navicat_Premium_17.3.4_[TNT].dmg')
    })

    it('忽略 query string', () => {
      expect(fileNameFromUrl('https://x.com/f/setup.exe?token=abc')).toBe('setup.exe')
    })

    it('忽略末尾斜杠', () => {
      expect(fileNameFromUrl('https://x.com/f/setup.exe/')).toBe('setup.exe')
    })

    it('非法 URL 返回空串', () => {
      expect(fileNameFromUrl('not-a-url')).toBe('')
    })

    it('剥离 CDN 变换标记（与桌面端 strip_cdn_transform_marker 同源）', () => {
      expect(fileNameFromUrl('https://x.byteimg.com/a.mp4~tplv-1-image.image')).toBe('a.mp4')
      expect(fileNameFromUrl('https://x.byteimg.com/x~tplv-1-image.image')).toBe('x')
    })

    it('纯 ~ 开头名字是完整文件名，不裁剪', () => {
      expect(fileNameFromUrl('https://x.com/~$tmp.docx')).toBe('~$tmp.docx')
    })
  })

  describe('resolvePlainDownloadFileName', () => {
    it('URL 末段是 CDN 变换伪后缀时直接交给桌面端（不拼标题假名）', () => {
      expect(
        resolvePlainDownloadFileName({
          url: 'https://p3-sign.byteimg.com/abc~tplv-123-image.image?mime_type=video_mp4',
          suggestedName: '真实的视频.mp4',
          pageTitle: '在线播放 第11集',
        })
      ).toBeUndefined()
    })

    it('跳转后的下载地址末段是真实文件名时直接采用（ddooo 场景）', () => {
      expect(
        resolvePlainDownloadFileName({
          url: 'https://pcsoftcdnms.ddooo.com/pcsf/wpslsb_200868.rar?time=1797899578483&key=be8708a97b8186eaf50f5ffffc5b8e13',
          suggestedName: '多多软件站-提供绿色软件和热门单机游戏下载',
          pageTitle: '多多软件站-提供绿色软件和热门单机游戏下载',
        })
      ).toBe('wpslsb_200868.rar')
    })

    it('优先使用 URL 末段的真实文件名（send.now 场景）', () => {
      expect(
        resolvePlainDownloadFileName({
          url: 'https://dl4130.usercdn.com/d/izyvttgc6cosj4l43ftfjgvd3pakwfo2le6ifpxn7c5eqhhxrw6lnr6i6hs7max3jlofqst2/Navicat_Premium_17.3.4_%5BTNT%5D.dmg',
          suggestedName: 'ccpi6l1c6zb7',
          pageTitle: 'ccpi6l1c6zb7',
        }),
      ).toBe('Navicat_Premium_17.3.4_[TNT].dmg')
    })

    it('URL 末段是脚本页时回退到浏览器建议名', () => {
      expect(
        resolvePlainDownloadFileName({
          url: 'https://site.com/download.php?id=9',
          suggestedName: '真实名字.zip',
        }),
      ).toBe('真实名字.zip')
    })

    it('URL 末段是分享短码时回退到浏览器建议名', () => {
      expect(
        resolvePlainDownloadFileName({
          url: 'https://send.now/ccpi6l1c6zb7',
          suggestedName: '安装包.dmg',
        }),
      ).toBe('安装包.dmg')
    })

    it('URL 与建议名都不可用时回退到页面标题', () => {
      expect(
        resolvePlainDownloadFileName({
          url: 'https://send.now/ccpi6l1c6zb7',
          suggestedName: 'ccpi6l1c6zb7',
          pageTitle: 'Navicat Premium 17 下载',
        }),
      ).toBe('Navicat Premium 17 下载')
    })

    it('全部无信息量时返回 undefined（交给桌面端命名）', () => {
      expect(
        resolvePlainDownloadFileName({ url: 'https://send.now/ccpi6l1c6zb7', suggestedName: 'ccpi6l1c6zb7' }),
      ).toBeUndefined()
    })

    it('清理文件名中的非法字符', () => {
      expect(
        resolvePlainDownloadFileName({ url: 'https://x.com/f/a:b%3Fc.zip' }),
      ).toBe('a_b_c.zip')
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

  describe('extFromContentType', () => {
    it('常见 MIME 推断扩展名', () => {
      expect(extFromContentType('video/mp4')).toBe('.mp4')
      expect(extFromContentType('video/mp4; charset=binary')).toBe('.mp4')
      expect(extFromContentType('application/vnd.apple.mpegurl')).toBe('.m3u8')
      expect(extFromContentType('application/x-rar-compressed')).toBe('.rar')
    })

    it('泛化 / 缺失 MIME 不推断', () => {
      expect(extFromContentType('application/octet-stream')).toBeUndefined()
      expect(extFromContentType(undefined)).toBeUndefined()
    })
  })

  describe('pseudoUrlFallbackName', () => {
    it('CDN 变换后缀 → 按 Content-Type 推断兜底名', () => {
      expect(
        pseudoUrlFallbackName('https://p3-sign.byteimg.com/a~tplv-1-image.image?mime_type=video_mp4', 'video/mp4')
      ).toBe('download.mp4')
    })

    it('真实后缀 / 脚本页后缀不干预（交给 Content-Disposition）', () => {
      expect(pseudoUrlFallbackName('https://x.com/a.zip', 'video/mp4')).toBeUndefined()
      expect(pseudoUrlFallbackName('https://x.com/download.php?id=9', 'application/zip')).toBeUndefined()
      expect(pseudoUrlFallbackName('https://x.com/noext', 'video/mp4')).toBeUndefined()
    })

    it('无法推断扩展名时不干预', () => {
      expect(pseudoUrlFallbackName('https://x.com/a~tplv-1-image.image', 'application/octet-stream')).toBeUndefined()
      expect(pseudoUrlFallbackName('https://x.com/a~tplv-1-image.image', undefined)).toBeUndefined()
    })

    it('多段后缀按最后一段判定（中间段不能误判为真实格式）', () => {
      // 最后一个点之后是 `image`（CDN 变换后缀），中间的 `.mp4` 不能让它当成真实文件格式
      expect(pseudoUrlFallbackName('https://x.com/v.mp4~tplv-1-image.image', 'video/mp4')).toBe('download.mp4')
      // 最后一个点之后是 `php2`（伪后缀），中间的 `.jpg` 同理不能放行
      expect(pseudoUrlFallbackName('https://x.com/a.jpg.thumb.php2', 'video/mp4')).toBe('download.mp4')
    })
  })

})