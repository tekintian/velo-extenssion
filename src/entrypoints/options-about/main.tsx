import { mountReact } from '@/lib/mount'
import { PageLayout } from '@/components/PageLayout'
import { i18n } from '@/lib/i18n'
import { getExtensionBuildInfo, formatBuildLabel } from '@/lib/build-info'
import '@/assets/options.css'

function AboutPage() {
  const manifest = chrome.runtime.getManifest()
  const build = getExtensionBuildInfo()

  return (
    <PageLayout title={i18n('options_nav_about') ?? '关于'}>
      <section className="options-section">
        <div className="options-info-grid">
          <div className="info-row">
            <span className="info-label">{i18n('options_name_label') ?? '名称'}</span>
            <span className="info-value">{manifest.name}</span>
          </div>
          <div className="info-row">
            <span className="info-label">{i18n('options_version_label') ?? '版本'}</span>
            <span className="info-value">{formatBuildLabel(build)}</span>
          </div>
          <div className="info-row">
            <span className="info-label">{i18n('options_description_label') ?? '描述'}</span>
            <span className="info-value">{manifest.description}</span>
          </div>
          <div className="info-row">
            <span className="info-label">{i18n('options_build_time_label') ?? '构建时间'}</span>
            <span className="info-value">{build.commitTime || '-'}</span>
          </div>
          <div className="info-row">
            <span className="info-label">{i18n('options_build_ref_label') ?? '分支'}</span>
            <span className="info-value">{build.gitRef || '-'}</span>
          </div>
          <div className="info-row">
            <span className="info-label">{i18n('options_build_profile_label') ?? '构建模式'}</span>
            <span className="info-value">
              {build.profile === 'dev'
                ? (i18n('options_build_profile_dev') ?? '开发')
                : (i18n('options_build_profile_build') ?? '发布')}
            </span>
          </div>
        </div>
      </section>

      <section className="options-section">
        <h2>{i18n('options_about_features') ?? '功能特性'}</h2>
        <ul className="privacy-notice">
          <li>{i18n('options_about_feature_1') ?? 'm3u8 / mpd 流媒体嗅探与提取'}</li>
          <li>{i18n('options_about_feature_2') ?? 'HLS 广告分片智能过滤'}</li>
          <li>{i18n('options_about_feature_3') ?? '一键推送到 Velo 桌面端下载'}</li>
          <li>{i18n('options_about_feature_4') ?? '支持 Aria2、NDM、浏览器原生等多种下载方式'}</li>
        </ul>
      </section>

      <section className="options-section">
        <h2>{i18n('options_about_links') ?? '相关链接'}</h2>
        <div className="options-info-grid">
          <div className="info-row">
            <span className="info-label">GitHub</span>
            <a href="https://github.com/tekintian/velo" target="_blank" rel="noopener noreferrer" className="info-value" style={{ color: 'var(--color-primary)' }}>
              github.com/tekintian/velo
            </a>
          </div>
          <div className="info-row">
            <span className="info-label">{i18n('options_about_author') ?? '作者'}</span>
            <span className="info-value">tekintian</span>
          </div>
        </div>
      </section>
    </PageLayout>
  )
}

mountReact('root', <AboutPage />)