import React from 'react';
import { ExternalLink, Info, Scale } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME } from '@/ui/arena/arenaTheme';
import { isRunningInsideDesktopApp } from '@/ui/common';
import {
  APP_BUILD_DATE,
  APP_BUILD_VERSION,
  formatCompactBrowserVersion,
} from '@/version';

const CARD_SURFACE = 'rgba(11, 18, 31, 0.86)';
const CARD_BORDER = '#334964';

const REPO_URL = 'https://github.com/njupt-robomasters/SimMaster';
const FULL_LICENSES_URL =
  'https://github.com/njupt-robomasters/SimMaster/blob/master/THIRD-PARTY-LICENSES.md';
const CC_LICENSE_URL = 'https://creativecommons.org/licenses/by-nc-sa/4.0/';

export interface AssetAttributionEntry {
  id: 'arena' | 'wheel_leg' | 'tunnel_sentry' | 'bgm_robot_heart';
  badgeZh: string;
  badgeEn: string;
  titleZh: string;
  titleEn: string;
  authorLabelZh?: string;
  authorLabelEn?: string;
  authorZh: string;
  authorEn: string;
  noteZh?: string;
  noteEn?: string;
  licenseZh: string;
  licenseEn: string;
  licenseTone?: 'cc' | 'authorized';
  url?: string;
  logoPath?: string;
  logoAltZh?: string;
  logoAltEn?: string;
}

/**
 * Strictly ordered open-source & authorized asset attributions:
 * 1. Official 2027 Arena & Movable Props
 * 2. Robot #1: Wheel-Legged Infantry (Born of Fire)
 * 3. Robot #2: Tunnel Sentry (South China Tigers / NJUPT Potential)
 * 4. Background Music: Robot Heart (South China Tigers · RoboSouls, authorized)
 */
export const OPEN_SOURCE_ASSET_ATTRIBUTIONS: readonly AssetAttributionEntry[] = [
  {
    id: 'arena',
    badgeZh: '官方场地开源',
    badgeEn: 'Official Arena',
    titleZh: 'RMU 2027 场地图纸 & 可移动道具开源（7V7 / 3V3 / 1V1）',
    titleEn: 'RMU 2027 Official Arena CAD & Movable Props (7V7 / 3V3 / 1V1)',
    authorZh: 'DJI / RoboMaster 组委会',
    authorEn: 'DJI / RoboMaster Organizing Committee',
    licenseZh: 'CC BY-NC-SA 4.0',
    licenseEn: 'CC BY-NC-SA 4.0',
    licenseTone: 'cc',
    url: 'https://bbs.robomaster.com/article/1970956',
  },
  {
    id: 'wheel_leg',
    badgeZh: '机器人开源 · 轮腿步兵',
    badgeEn: 'Open-Source Robot · Wheel-Legged Infantry',
    titleZh: '【RM2026-串联腿步兵机械结构开源】',
    titleEn: 'RM2026 Serial-Legged Infantry Mechanical Structure Open Source',
    authorZh: '南京航空航天大学金城学院 · Born of Fire 战队',
    authorEn: 'NUAA Jincheng College · Born of Fire Team',
    licenseZh: 'CC BY-NC-SA 4.0',
    licenseEn: 'CC BY-NC-SA 4.0',
    licenseTone: 'cc',
    url: 'https://bbs.robomaster.com/article/1938192',
    logoPath: './assets/images/credits/born-of-fire.png',
    logoAltZh: '南京航空航天大学金城学院 Born of Fire 战队队徽',
    logoAltEn: 'NUAA Jincheng College Born of Fire Team Logo',
  },
  {
    id: 'tunnel_sentry',
    badgeZh: '机器人开源 · 过洞哨兵',
    badgeEn: 'Open-Source Robot · Tunnel Sentry',
    titleZh: '【RM2026-元胤哨兵机器人机械结构开源】',
    titleEn: 'RM2026 Yuanyin Sentry Robot Mechanical Structure Open Source',
    authorZh: '华南理工大学 · 华南虎战队',
    authorEn: 'South China University of Technology · South China Tigers Team',
    noteZh:
      '经南京邮电大学 · Potential 战队模型转换（转换辅助成果附 MIT 许可，衍生三维模型延续 CC BY-NC-SA 4.0）',
    noteEn:
      'Converted by NJUPT · Potential Team (conversion tooling under MIT; derivative 3D model under CC BY-NC-SA 4.0)',
    licenseZh: 'CC BY-NC-SA 4.0',
    licenseEn: 'CC BY-NC-SA 4.0',
    licenseTone: 'cc',
    url: 'https://bbs.robomaster.com/article/1969791',
    logoPath: './assets/images/credits/south-china-tigers.png',
    logoAltZh: '华南理工大学 华南虎战队队徽',
    logoAltEn: 'South China University of Technology South China Tigers Team Logo',
  },
  {
    id: 'bgm_robot_heart',
    badgeZh: '背景音乐 · 授权使用',
    badgeEn: 'Background Music · Authorized',
    titleZh: '《机甲之心》',
    titleEn: 'Robot Heart (《机甲之心》)',
    authorLabelZh: '创作者：',
    authorLabelEn: 'Creator: ',
    authorZh: '华南理工大学 · 华南虎战队 · RoboSouls',
    authorEn: 'South China University of Technology · South China Tigers · RoboSouls',
    noteZh: '已取得华南理工大学华南虎战队授权，用于本项目非商业展示与仿真体验',
    noteEn:
      'Used with authorization from South China University of Technology · South China Tigers (RoboSouls) for non-commercial simulation',
    licenseZh: '已获授权',
    licenseEn: 'Authorized',
    licenseTone: 'authorized',
    logoPath: './assets/images/credits/south-china-tigers.png',
    logoAltZh: '华南理工大学 华南虎战队队徽',
    logoAltEn: 'South China University of Technology South China Tigers Team Logo',
  },
];

/**
 * Tab 4 (`关于`): Open-source & authorized asset attributions (Official Arena -> Wheel-Leg ->
 * Tunnel Sentry -> BGM Robot Heart), software version/build stamp, MIT code license,
 * third-party notices, and trademark statement.
 */
export function SystemAboutTab() {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
  const isElectronShell = useAppStore((s) => s.capabilities.isElectronShell);
  const isDesktopApp = isRunningInsideDesktopApp(isElectronShell);

  return (
    <div
      className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[1.16fr_0.84fr] gap-5 overflow-hidden"
      data-system-tab-panel="about"
    >
      {/* Left column (Primary): Official Arena -> Wheel-Legged Infantry -> Tunnel Sentry -> BGM */}
      <div className="min-h-0 overflow-y-auto sm-scroll pr-1 space-y-4">
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor="#F4A261"
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-3"
          data-about-asset-attributions
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Scale className="w-4 h-4 text-[#F4A261]" />
              <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">
                {isEn ? 'Open-Source & Authorized Attributions' : '开源模型与授权素材署名'}
              </h2>
            </div>
            <a
              href={CC_LICENSE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#FAD48E] hover:text-[#FFE7B5] hover:underline"
            >
              <span>CC BY-NC-SA 4.0（{isEn ? 'Non-Commercial' : '仅限非商业用途'}）</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>

          <div className="space-y-2.5">
            {OPEN_SOURCE_ASSET_ATTRIBUTIONS.map((item) => (
              <div
                key={item.id}
                data-oss-attribution={item.id}
                className="rounded-[4px] bg-[#080F1B]/92 border border-[#223650] px-3.5 py-2.5"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center px-1.5 py-0.5 rounded-[2px] text-[10.5px] font-semibold bg-[#00B4D8]/14 border border-[#00B4D8]/35 text-[#8CE7FB]">
                        {isEn ? item.badgeEn : item.badgeZh}
                      </span>
                      <span
                        className={`sm-mono text-[10.5px] ${
                          item.licenseTone === 'authorized'
                            ? 'text-[#6EE7B7]'
                            : 'text-[#FAD48E]'
                        }`}
                      >
                        {isEn ? item.licenseEn : item.licenseZh}
                      </span>
                    </div>
                    <div className="text-[13px] font-semibold text-[#EAF3FC]">
                      {isEn ? item.titleEn : item.titleZh}
                    </div>
                    <div className="text-[11.5px] text-[#9EB6D0]">
                      {isEn
                        ? (item.authorLabelEn ?? 'Author: ')
                        : (item.authorLabelZh ?? '开源作者：')}
                      <span className="text-[#D6E6F6]">
                        {isEn ? item.authorEn : item.authorZh}
                      </span>
                    </div>
                    {(item.noteZh || item.noteEn) && (
                      <div className="text-[11px] leading-relaxed text-[#7F98B4]">
                        {isEn ? item.noteEn : item.noteZh}
                      </div>
                    )}
                    {item.url && (
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex max-w-full items-center gap-1 text-[10px] sm:text-[11px] sm-mono text-[#52D6F5] hover:text-[#B5F1FF] hover:underline pt-0.5"
                      >
                        <span className="min-w-0 [overflow-wrap:anywhere]">{item.url}</span>
                        <ExternalLink className="w-3 h-3 shrink-0" />
                      </a>
                    )}
                  </div>
                  {item.logoPath && (
                    <div className="shrink-0 w-14 h-14 sm:w-[60px] sm:h-[60px] rounded-[7px] bg-white p-1.5 border border-[#D8E6F5]/30 shadow-[0_2px_10px_rgba(0,0,0,0.35)] flex items-center justify-center overflow-hidden">
                      <img
                        src={item.logoPath}
                        alt={isEn ? (item.logoAltEn ?? item.authorEn) : (item.logoAltZh ?? item.authorZh)}
                        data-oss-logo={item.id}
                        className="w-full h-full object-contain"
                      />
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </ArenaChamferFrame>
      </div>

      {/* Right column: Version Info, Software License, Third-Party Components & Trademarks */}
      <div className="min-h-0 overflow-y-auto sm-scroll pr-1 space-y-4">
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor={SM_THEME.blue}
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-3"
          data-about-software-info
        >
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Info className="w-4 h-4 shrink-0 text-[#38C8E8]" />
                <h2 className="text-[13.5px] font-bold text-[#F1F6FC] truncate">
                  {t('web.brand.windowTitle')}
                </h2>
              </div>
              <span className="shrink-0 sm-mono text-[11px] px-2 py-0.5 rounded-[2px] bg-[#00B4D8]/14 border border-[#00B4D8]/40 text-[#7CE6FC]">
                MIT License
              </span>
            </div>
            <p className="pl-6 text-[11.5px] text-[#8EA9C6]">
              {t('web.brand.subtitle')}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-1.5 rounded-[4px] bg-[#080F1B]/88 border border-[#1E3148] px-3 py-2.5 text-[11.5px] sm-mono">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[#738CA8]">{isEn ? 'Version' : '软件版本'}</span>
              <span className="font-semibold text-[#E5F0FA]">{APP_BUILD_VERSION}</span>
            </div>
            {APP_BUILD_DATE && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#738CA8]">{isEn ? 'Built' : '编译时间'}</span>
                <span className="text-[#B8CCE0]">{APP_BUILD_DATE}</span>
              </div>
            )}
            <div className="flex items-center justify-between gap-2">
              <span className="text-[#738CA8]">{isEn ? 'Runtime' : '运行环境'}</span>
              <span className="text-[#9DB4CC]">
                {isDesktopApp
                  ? isEn
                    ? 'Desktop App (Electron)'
                    : '桌面客户端 (Electron)'
                  : formatCompactBrowserVersion()}
              </span>
            </div>
          </div>

          <p className="text-[11.5px] leading-relaxed text-[#A7BDD4]">
            {isEn
              ? 'SimMaster source code, protocols, and original documentation are licensed under the MIT License (Copyright © 2026 SimMaster Contributors).'
              : 'SimMaster 源代码、通信协议与原创文档采用 MIT License 开源（Copyright © 2026 SimMaster Contributors）。'}
          </p>

          <div className="flex flex-wrap items-center gap-3 pt-0.5 text-[11.5px]">
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-[#52D6F5] hover:text-[#BDF3FF] hover:underline"
            >
              <span>GitHub</span>
              <ExternalLink className="w-3 h-3" />
            </a>
            <span aria-hidden="true" className="text-[#38506E]">·</span>
            <a
              href={FULL_LICENSES_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-[#7CE6FC] hover:text-[#C4F4FF] hover:underline"
            >
              <span>
                {isEn ? 'Full THIRD-PARTY-LICENSES.md' : '查看完整 THIRD-PARTY-LICENSES.md'}
              </span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        </ArenaChamferFrame>

        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor="#38C8E8"
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-2.5 text-[11.5px] leading-relaxed"
          data-about-third-party-and-trademark
        >
          <h3 className="text-[12.5px] font-bold text-[#E6F0FA]">
            {isEn ? 'Third-Party Components & Trademarks' : '核心第三方开源组件与商标声明'}
          </h3>
          <p className="text-[#96AFC8]">
            {isEn
              ? 'Three.js (MIT), React (MIT), Zustand (MIT), MuJoCo (Apache-2.0), Diligent Engine (Apache-2.0), QEMU (GPL-2.0-or-later), Electron (MIT), libjpeg-turbo (IJG/BSD), meshoptimizer (MIT), libwebp (BSD-3-Clause), Chakra Petch (SIL OFL 1.1).'
              : 'Three.js (MIT)、React (MIT)、Zustand (MIT)、MuJoCo (Apache-2.0)、Diligent Engine (Apache-2.0)、QEMU (GPL-2.0-or-later)、Electron (MIT)、libjpeg-turbo (IJG/BSD)、meshoptimizer (MIT)、libwebp (BSD-3-Clause)、Chakra Petch (SIL OFL 1.1)。'}
          </p>
          <p className="text-[11px] text-[#7891AD] pt-1 border-t border-[#1E3148]">
            {isEn
              ? 'RoboMaster / RMUC / RMUL names and brand marks belong to SZ DJI Technology Co., Ltd. / RoboMaster Organizing Committee. SimMaster is an independent non-commercial community project.'
              : 'RoboMaster / RMUC / RMUL 名称与官方视觉标志归深圳市大疆创新科技有限公司 / RoboMaster 组委会所有；SimMaster 为非商业社区开源仿真项目，与官方无从属或背书关系。'}
          </p>
        </ArenaChamferFrame>
      </div>
    </div>
  );
}
