// @vitest-environment jsdom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { AssetLoadProgress } from '@/contracts';
import type { BootRestoreDecision } from '@/app/SessionPersistence';
import { I18nProvider } from '@/i18n';
import { SplashView } from '../SplashView';

const UPDATE_DECISION: BootRestoreDecision = {
  mode: 'full-reload-updated',
  skipSplash: false,
  reason: 'app-or-assets-updated',
  fallbackScreen: 'menu',
  previousVersion: '0.13.0',
  nextVersion: '0.14.0',
  manifestHash: 'mf2-updated',
};

const BLOCKING_PROGRESS: AssetLoadProgress = {
  phaseLabel: '正在初始化仿真实训环境',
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

describe('SplashView Desktop vs Web version refresh wording', () => {
  afterEach(() => {
    delete (window as { simmasterDesktop?: unknown }).simmasterDesktop;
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
    expect(defaultHtml).toContain('已升级至新版本，正在初始化本地环境');
    expect(defaultHtml).toContain('正在读取本地资源清单…');
    expect(defaultHtml).toContain('本地就绪 10/20');
    expect(defaultHtml).not.toContain('云端资源');

    // Even when a caller supplies legacy cloud-wording updateReason, SplashView normalizes it cleanly
    const legacyCallerHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: UPDATE_DECISION,
        progress: BLOCKING_PROGRESS,
        updateReason: '检测到版本或云端资源更新，正在同步最新资源包',
      }),
    );
    expect(legacyCallerHtml).toContain('已升级至新版本，正在初始化本地环境');
    expect(legacyCallerHtml).not.toContain('云端资源');
  });

  it('never displays 云端资源 in Web / LAN preview and shows clean cache refresh wording', () => {
    delete (window as { simmasterDesktop?: unknown }).simmasterDesktop;

    const webHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: UPDATE_DECISION,
        progress: BLOCKING_PROGRESS,
      }),
    );
    expect(webHtml).toContain('版本已更新，正在刷新缓存');
    expect(webHtml).toContain('校验资源清单 SHA-256 哈希…');
    expect(webHtml).toContain('缓存命中 10/20');
    expect(webHtml).not.toContain('云端资源');

    const legacyWebHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: UPDATE_DECISION,
        progress: BLOCKING_PROGRESS,
        updateReason: '检测到版本或云端资源更新，正在同步最新资源包',
      }),
    );
    expect(legacyWebHtml).toContain('版本已更新，正在刷新缓存');
    expect(legacyWebHtml).not.toContain('云端资源');
  });

  it('suppresses the amber update badge completely when bootDecision.silent is true (already on Main Menu)', () => {
    const silentDecision: BootRestoreDecision = { ...UPDATE_DECISION, silent: true };

    const silentWebHtml = renderSplash(
      React.createElement(SplashView, {
        bootDecision: silentDecision,
        progress: BLOCKING_PROGRESS,
        updateReason: '检测到版本更新，正在刷新缓存',
      }),
    );
    expect(silentWebHtml).not.toContain('版本已更新');
    expect(silentWebHtml).not.toContain('检测到版本');
    expect(silentWebHtml).not.toContain('云端资源');
    expect(silentWebHtml).not.toContain('已升级至新版本');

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
    expect(silentElectronHtml).not.toContain('已升级至新版本');
    expect(silentElectronHtml).not.toContain('版本已更新');
  });
});
