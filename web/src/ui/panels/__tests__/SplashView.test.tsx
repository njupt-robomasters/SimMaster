// @vitest-environment jsdom
import React, { act } from 'react';
import wordmark from '@/assets/images/brand/simmaster-wordmark-white.svg';
import luomaLogo from '@/assets/images/brand/luoma-logo-white.svg';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssetLoadProgress } from '@/contracts';
import type { BootRestoreDecision } from '@/app/SessionPersistence';
import { I18nProvider } from '@/i18n';
import { resolveSplashAssetPath, shouldDisplaySplash, SplashView } from '../SplashView';

const UPDATE_DECISION: BootRestoreDecision = {
  mode: 'full-reload-updated',
  skipSplash: false,
  reason: 'app-or-assets-updated',
  fallbackScreen: 'menu',
  previousVersion: '0.1.0',
  nextVersion: '0.14.0',
  manifestHash: 'mf2-updated',
};

const BLOCKING_PROGRESS: AssetLoadProgress = {
  phaseLabel: '正在初始化仿真环境',
  bundleId: 'core',
  currentFile: '',
  downloadedBytes: 0,
  totalBytes: 0,
  percent: 25,
  speedBytesPerSec: 0,
  cachedFileCount: 10,
  totalFileCount: 20,
  updatedFileCount: 0,
  isBlocking: true,
  canCancel: false,
  error: null,
};

function renderSplash(node: React.ReactElement, language: 'zh-CN' | 'en-US' = 'zh-CN'): string {
  return renderToStaticMarkup(
    React.createElement(I18nProvider, { language, children: node }),
  );
}

describe('SplashView Desktop vs Web version refresh wording, update indicator & plain asset path', () => {
  afterEach(() => {
    delete (window as { simmasterDesktop?: unknown }).simmasterDesktop;
  });

  it('holds the 100% splash for its 220 ms fade and never animates a timed-out or warm boot', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    const container = document.createElement('div');
    const root = createRoot(container);
    const retry = vi.fn();
    const update = (progress: AssetLoadProgress | null) => act(() => {
      root.render(<I18nProvider language="zh-CN"><SplashView progress={progress} onRetry={retry} /></I18nProvider>);
    });
    try {
      update({ ...BLOCKING_PROGRESS, percent: 98 });
      update({ ...BLOCKING_PROGRESS, percent: 98, error: '等待赛场首帧' });
      expect(container.querySelector('[data-splash-fading="false"]')).not.toBeNull();
      const retryButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.includes('重试'));
      act(() => retryButton!.click());
      expect(retry).toHaveBeenCalledTimes(1);
      update({ ...BLOCKING_PROGRESS, percent: 100, isBlocking: false });
      update(null);
      expect(container.querySelector('[data-splash-percent]')).toBeNull();
      update({ ...BLOCKING_PROGRESS, percent: 100 });
      const splash = container.querySelector<HTMLElement>('[data-splash-percent="100"]')!;
      expect(splash.style.opacity).toBe('1');
      update(null);
      expect(splash.style.opacity).toBe('0');
      expect(splash.style.transition).toContain('220ms');
      act(() => { vi.advanceTimersByTime(219); });
      expect(container.contains(splash)).toBe(true);
      act(() => { vi.advanceTimersByTime(1); });
      expect(container.contains(splash)).toBe(false);
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('never displays 云端资源 in Electron Desktop and shows local initialization wording even if legacy updateReason is passed', () => {
    (window as { simmasterDesktop?: unknown }).simmasterDesktop = {
      isElectron: true,
      platform: 'win32',
    };

    const defaultHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: UPDATE_DECISION,
        progress: BLOCKING_PROGRESS,
      }),
    );
    expect(defaultHtml).toContain('data-splash-update-notice');
    expect(defaultHtml).toContain('已升级至新版本');
    expect(defaultHtml).toContain('正在读取本地资源清单…');
    expect(defaultHtml).not.toContain('data-asset-file-progress');
    expect(defaultHtml).not.toContain('本地就绪');
    expect(defaultHtml).not.toContain('云端资源');

    // Even when a caller supplies legacy cloud-wording updateReason, SplashView normalizes it cleanly
    const legacyCallerHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: UPDATE_DECISION,
        progress: BLOCKING_PROGRESS,
        updateReason: '检测到版本或云端资源更新，正在同步最新资源包',
      }),
    );
    expect(legacyCallerHtml).toContain('已升级至新版本');
    expect(legacyCallerHtml).not.toContain('云端资源');
  });

  it.each(['zh-CN', 'en-US'] as const)('counts each verified file once without a cache label in %s', language => {
    const progress = { ...BLOCKING_PROGRESS, downloadedFileCount: 7, updatedFileCount: 3,
      totalBytes: 1024, downloadedBytes: 512, speedBytesPerSec: 256 };
    const html = renderSplash(<SplashView progress={progress} />, language);
    expect(html).toContain('>17/20<');
    expect(html).not.toMatch(/缓存命中|本地就绪|Cache |Local \d|Updated 3|更新 3/);
    expect(renderSplash(<SplashView progress={{ ...progress, totalFileCount: 0 }} />, language))
      .not.toContain('data-asset-file-progress');
  });

  it('never displays 云端资源 in Web / LAN preview and shows concise asset update wording', () => {
    delete (window as { simmasterDesktop?: unknown }).simmasterDesktop;

    const webHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: UPDATE_DECISION,
        progress: BLOCKING_PROGRESS,
      }),
    );
    expect(webHtml).toContain('data-splash-update-notice');
    expect(webHtml).toContain('检测到资源更新');
    expect(webHtml).toContain('校验资源清单 SHA-256 哈希…');
    expect(webHtml).not.toContain('data-asset-file-progress');
    expect(webHtml).not.toContain('缓存命中');
    expect(webHtml).not.toContain('云端资源');
    // Minimalist cleanup: omits redundant 0.00 MB / 0.00 MB noise when totalBytes === 0
    expect(webHtml).not.toContain('0.00 MB');

    const legacyWebHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: UPDATE_DECISION,
        progress: BLOCKING_PROGRESS,
        updateReason: '检测到版本或云端资源更新，正在同步最新资源包',
      }),
    );
    expect(legacyWebHtml).toContain('检测到资源更新');
    expect(legacyWebHtml).not.toContain('云端资源');
  });

  it('displays the concise amber update notice whenever bootDecision.mode === full-reload-updated (even when silent: true)', () => {
    const silentDecision: BootRestoreDecision = { ...UPDATE_DECISION, silent: true };

    const silentWebHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: silentDecision,
        progress: BLOCKING_PROGRESS,
        updateReason: '检测到资源更新',
      }),
    );
    expect(silentWebHtml).toContain('data-splash-update-notice');
    expect(silentWebHtml).toContain('检测到资源更新');
    expect(silentWebHtml).not.toContain('云端资源');

    // Even without an explicit updateReason prop, bootDecision.mode === 'full-reload-updated' still shows it
    const silentDefaultHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: silentDecision,
        progress: BLOCKING_PROGRESS,
      }),
    );
    expect(silentDefaultHtml).toContain('data-splash-update-notice');
    expect(silentDefaultHtml).toContain('检测到资源更新');

    (window as { simmasterDesktop?: unknown }).simmasterDesktop = {
      isElectron: true,
      platform: 'win32',
    };
    const silentElectronHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: silentDecision,
        progress: BLOCKING_PROGRESS,
      }),
    );
    expect(silentElectronHtml).toContain('data-splash-update-notice');
    expect(silentElectronHtml).toContain('已升级至新版本');
  });

  it('renders a single plain assets/... path without clickable link or duplicate filename', () => {
    expect(resolveSplashAssetPath('arenas/rmuc2027_7v7/field.glb')).toBe(
      'assets/arenas/rmuc2027_7v7/field.glb',
    );
    expect(resolveSplashAssetPath('assets/arenas/rmuc2027_7v7.glb')).toBe(
      'assets/arenas/rmuc2027_7v7.glb',
    );
    expect(resolveSplashAssetPath('/assets/audio/sfx/hit_17mm.mp3')).toBe(
      'assets/audio/sfx/hit_17mm.mp3',
    );
    expect(resolveSplashAssetPath('NVIDIA GeForce RTX 4090')).toBeNull();
    expect(resolveSplashAssetPath('编译赛场道具材质 · 1 / 4')).toBeNull();
    expect(resolveSplashAssetPath('编译体育馆光照管线')).toBeNull();

    const assetHtml = renderSplash(
      React.createElement(SplashView, {
        progress: {
          ...BLOCKING_PROGRESS,
          currentFile: 'arenas/rmuc2027_7v7/field.glb',
          downloadedBytes: 2 * 1024 * 1024,
          totalBytes: 8 * 1024 * 1024,
          speedBytesPerSec: 4 * 1024 * 1024,
        },
      }),
    );
    expect(assetHtml).toContain('data-splash-asset-path');
    expect(assetHtml).toContain('assets/arenas/rmuc2027_7v7/field.glb');
    expect(assetHtml).not.toContain('<a ');
    expect(assetHtml).not.toContain('data-splash-asset-link');
    expect(assetHtml).not.toContain('data-splash-asset-name');
    // Filename appears ONLY inside the single full path (not repeated with a dot prefix)
    expect(assetHtml.match(/field\.glb/g)?.length).toBe(2); // title attribute + text content once

    const nonAssetHtml = renderSplash(
      React.createElement(SplashView, {
        progress: {
          ...BLOCKING_PROGRESS,
          phaseLabel: '编译赛场道具着色器 · RMUC 2027 7V7',
          currentFile: '编译赛场道具材质 · 1 / 4',
        },
      }),
    );
    expect(nonAssetHtml).not.toContain('data-splash-asset-path');
    expect(nonAssetHtml).not.toContain('<a ');
    expect(nonAssetHtml).toContain('编译赛场道具材质 · 1 / 4');
    expect(nonAssetHtml).not.toMatch(/PropsRoot|VenueRoot|RobotsRoot|ArenaRoot/);

    // Post-download ready state must never flash back to manifest SHA-256 fallback or duplicate top line.
    const readyHtml = renderSplash(
      React.createElement(SplashView, {
        progress: {
          ...BLOCKING_PROGRESS,
          phaseLabel: '3D 赛场首帧就绪',
          currentFile: '',
          percent: 100,
        },
      }),
    );
    expect(readyHtml).toContain('3D 赛场首帧就绪');
    expect(readyHtml).not.toContain('校验资源清单 SHA-256 哈希');
    expect(readyHtml).not.toContain('正在读取本地资源清单');
  });

  it('leads with both white wordmarks above the bilingual tagline and subtitle', () => {
    const checkLogos = (html: string) => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const logos = [...doc.querySelectorAll('[data-splash-cobrand] img')];
      expect(logos.map(img => img.getAttribute('src'))).toEqual([wordmark, luomaLogo]);
    };
    const zhHtml = renderSplash(
      React.createElement(SplashView, {
        progress: BLOCKING_PROGRESS,
      }),
      'zh-CN',
    );
    expect(zhHtml).toContain('data-splash-tagline');
    expect(zhHtml).toContain('机甲全栈模拟器');
    expect(zhHtml).toContain('data-splash-subtitle');
    expect(zhHtml).toContain('赛场对战 · 电控 · 算法一体化模拟');
    expect(zhHtml).toContain('SimMaster');
    expect(zhHtml).toContain('data-splash-cobrand');
    checkLogos(zhHtml);
    expect(zhHtml).not.toContain('ROBOMASTER');
    expect(zhHtml.indexOf('机甲全栈模拟器')).toBeGreaterThan(zhHtml.indexOf('SimMaster'));
    expect(zhHtml.indexOf('SimMaster')).toBeLessThan(zhHtml.indexOf('赛场对战 · 电控 · 算法一体化模拟'));

    const enHtml = renderSplash(
      React.createElement(SplashView, {
        progress: BLOCKING_PROGRESS,
      }),
      'en-US',
    );
    expect(enHtml).toContain('data-splash-tagline');
    expect(enHtml).toContain('Full-Stack RoboMaster Simulator');
    expect(enHtml).toContain('data-splash-subtitle');
    expect(enHtml).toContain('Arena Combat · MCU · Algorithm Simulation');
    expect(enHtml).toContain('SimMaster');
    expect(enHtml).toContain('data-splash-cobrand');
    checkLogos(enHtml);
    expect(enHtml).not.toContain('ROBOMASTER');
    expect(enHtml.indexOf('Full-Stack RoboMaster Simulator')).toBeGreaterThan(
      enHtml.indexOf('SimMaster'),
    );
    expect(enHtml.indexOf('SimMaster')).toBeLessThan(
      enHtml.indexOf('Arena Combat · MCU · Algorithm Simulation'),
    );
  });

  it('preserves zero-splash instant-restore fast-boot suppression when skipSplash is true', () => {
    const instantDecision: BootRestoreDecision = {
      mode: 'instant-restore',
      skipSplash: true,
      manifestHash: 'mf-cached',
      targetState: {
        schemaVersion: 2,
        appVersion: '0.14.0',
        manifestHash: 'mf-cached',
        savedAtMs: Date.now(),
        screen: 'menu',
        arenaId: 'rmuc2027_7v7',
        venueId: 'shenzhen_bay_sports_center_gymnasium',
        selectedProfileId: 'wheel_leg',
        selectedTeam: 'red',
        selectedRobotId: 3,
        controlSource: 'direct',
        cameraMode: 3,
        hadCompletedInitialLoad: true,
      },
    };
    expect(shouldDisplaySplash(instantDecision, BLOCKING_PROGRESS)).toBe(false);
    expect(
      renderSplash(
        React.createElement(SplashView, {
          bootDecision: instantDecision,
          progress: BLOCKING_PROGRESS,
        }),
      ),
    ).toBe('');
  });
});
