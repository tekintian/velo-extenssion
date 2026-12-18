import { defineConfig } from 'wxt'
import tailwindcss from '@tailwindcss/vite'
import { version } from './package.json'
import { resolve } from 'path'
import { cpSync, existsSync, mkdirSync } from 'fs'
import { execFileSync } from 'child_process'
import type { Plugin } from 'vite'

function localesSyncPlugin(): Plugin {
  const localesSrc = resolve(__dirname, 'src/locales')
  const localesDest = resolve(__dirname, 'public/_locales')
  const localeDirs = ['zh_CN', 'en_US']

  function syncLocales() {
    for (const dir of localeDirs) {
      const src = resolve(localesSrc, `${dir}.json`)
      const destDir = resolve(localesDest, dir)
      if (!existsSync(src)) continue
      if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true })
      cpSync(src, resolve(destDir, 'messages.json'))
    }
  }

  return {
    name: 'vite-plugin-locales-sync',
    buildStart() {
      syncLocales()
    },
    configureServer(server) {
      server.watcher.add(localesSrc)
      server.watcher.on('change', (file) => {
        if (file.startsWith(localesSrc)) {
          syncLocales()
        }
      })
      server.watcher.on('add', (file) => {
        if (file.startsWith(localesSrc)) {
          syncLocales()
        }
      })
    },
  }
}

/** 构建期 git 元数据（经 vite define 注入代码常量，**不写入** manifest.version） */
interface GitMeta {
  sha: string
  short: string
  ref: string
  dirty: boolean
  commitTime: string
}

function runGit(args: string[]): string | null {
  try {
    const out = execFileSync('git', ['-C', __dirname, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return out || null
  } catch {
    return null
  }
}

function envOverride(key: string): string | null {
  const value = process.env[key]?.trim()
  return value ? value : null
}

/**
 * 采集扩展仓库自身的 git 元数据
 *
 * 支持 `VELO_GIT_*` 环境变量覆盖（与 crates/velo-tauri/build.rs 同名），便于 CI 统一注入。
 * 注意：扩展是独立 git 仓库，这里拿到的是**扩展端自己的** commit，与桌面端二进制不同源。
 * dev 模式下该值是 `wxt dev` 启动那一刻的快照，HMR 不会刷新。
 */
function collectGitMeta(): GitMeta {
  const refRaw = runGit(['rev-parse', '--abbrev-ref', 'HEAD'])
  const dirtyEnv = envOverride('VELO_GIT_DIRTY')
  return {
    sha: envOverride('VELO_GIT_SHA') ?? runGit(['rev-parse', 'HEAD']) ?? 'unknown',
    short: envOverride('VELO_GIT_SHORT') ?? runGit(['rev-parse', '--short=7', 'HEAD']) ?? 'unknown',
    ref:
      envOverride('VELO_GIT_REF') ??
      (refRaw && refRaw !== 'HEAD' ? refRaw : null) ??
      envOverride('GITHUB_REF_NAME') ??
      envOverride('GITHUB_REF') ??
      'detached',
    // 排除 public/_locales：该目录是 localesSyncPlugin 每次构建从 src/locales 生成的产物（仍入库），
    // 不排除会让 dirty 恒为 true，标记彻底失去意义
    dirty: dirtyEnv
      ? dirtyEnv === '1' || dirtyEnv.toLowerCase() === 'true'
      : runGit(['status', '--porcelain', '--untracked-files=no', '--', '.', ':!public/_locales']) !== null,
    commitTime: envOverride('VELO_COMMIT_TIME') ?? runGit(['log', '-1', '--format=%cI']) ?? 'unknown',
  }
}

const gitMeta = collectGitMeta()

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],

  dev: {
    server: {
      port: 3000,
      strictPort: true,
      origin: 'http://localhost:3000',
    },
  },

  webExt: {
    binaries: {
      chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    },
    chromiumArgs: ['--test-type'],
  },

  vite: ({ mode }) => ({
    plugins: [tailwindcss() as never, localesSyncPlugin() as never],
    define: {
      __DEV__: mode === 'development',
      __GIT_SHA__: JSON.stringify(gitMeta.sha),
      __GIT_SHORT__: JSON.stringify(gitMeta.short),
      __GIT_REF__: JSON.stringify(gitMeta.ref),
      __GIT_DIRTY__: JSON.stringify(gitMeta.dirty),
      __COMMIT_TIME__: JSON.stringify(gitMeta.commitTime),
    },
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src'),
        '@engine': resolve(__dirname, 'src/engine'),
        '@background': resolve(__dirname, 'src/background'),
        '@lib': resolve(__dirname, 'src/lib'),
        '@types': resolve(__dirname, 'src/types'),
      },
    },
    build: {
      target: 'chrome116',
      // 禁用 Vite modulepreload polyfill。
      // 该 polyfill 生成 __vitePreload 辅助函数，内部引用 document.querySelector /
      // document.createElement / document.head.appendChild 等 DOM API。
      // Service Worker 无 DOM 全局对象，V8 解析阶段即抛出
      // "Uncaught ReferenceError: document is not defined"，
      // 导致 Service Worker 注册失败（Status code: 15）。
      // 设为 false 后 Vite 不注入此 polyfill，background.js 不再包含 DOM 引用。
      modulePreload: false,
    },
  }) as never,

  manifest: ({ mode }) => ({
    name: 'Velo Extension',
    description: '__MSG_ext_description__',
    version,
    default_locale: 'zh_CN',
    minimum_chrome_version: '116',

    permissions: [
      'webRequest',
      'webNavigation',
      'cookies',
      'contextMenus',
      'storage',
      'scripting',
      'notifications',
      'activeTab',
      'downloads',
      'tabs',
    ],

    host_permissions: [
      'http://*/*',
      'https://*/*',
      // FTP / 本地文件嗅探（移植自 NDM bg.js：onBeforeRequest 匹配 ftp:// + file:///）
      'ftp://*/*',
      'file:///*',
    ],

    content_security_policy: {
      extension_pages:
        mode === 'development'
          ? "script-src 'self'; object-src 'self'; connect-src 'self' ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:* https: http:"
          : "script-src 'self'; object-src 'self'; connect-src 'self' ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:* https: http:",
    },

    icons: {
      '16': 'icons/icon16.png',
      '48': 'icons/icon48.png',
      '128': 'icons/icon128.png',
    },
  }),
})