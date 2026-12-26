import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  beginDesktopHandoff,
  buildDesktopHandoffUrl,
  cancelOrResumeWebHandoff,
  compareProtocolOrAppVersion,
  createDesktopHandoffId,
  createInitialDesktopHandoffState,
  DESKTOP_HANDOFF_URL_MAX_LENGTH,
  formatDesktopOutdatedNoticeZh,
  formatHandoffArenaLabelZh,
  formatHandoffFeatureLabelZh,
  formatHandoffTeamLabelZh,
  formatVersionMismatchMessageZh,
  markDesktopHandoffNotInstalled,
  markDesktopHandoffParked,
  parseDesktopHandoffUrl,
  transitionDesktopHandoffState,
  type DesktopHandoffPayload,
} from '../desktopHandoff';
import { DesktopHandoffOverlay } from '@/ui/common/DesktopHandoffOverlay';
import {
  DesktopUpdateBanner,
  formatBytesMb,
  formatTransferSpeed,
  formatVersionTag,
  summarizeReleaseNotes,
} from '@/ui/common/DesktopUpdateBanner';

function makePayload(overrides: Partial<DesktopHandoffPayload> = {}): DesktopHandoffPayload {
  return {
    handoffId: 'hf_abc12345',
    arenaId: 'rmuc2027_7v7',
    venueId: 'default_studio',
    screen: 'arena',
    selectedTeam: 'red',
    selectedRobotId: 3,
    selectedProfileId: 'wheel_leg',
    roomCode: 'RM2027',
    roomPassword: 'p@ss&word=1#2',
    displayName: '测试飞手 & 1号',
    targetFeature: 'mcu',
    createdAtMs: 1_735_000_000_000,
    ...overrides,
  };
}

describe('desktopHandoff URL encoding & strict validation', () => {
  it('round-trips a full DesktopHandoffPayload with Chinese & special characters cleanly', () => {
    const payload = makePayload();
    const url = buildDesktopHandoffUrl(payload);

    expect(url.startsWith('simmaster://handoff?')).toBe(true);
    expect(url.length).toBeLessThanOrEqual(DESKTOP_HANDOFF_URL_MAX_LENGTH);

    const parsed = parseDesktopHandoffUrl(url);
    expect(parsed).toEqual(payload);
  });

  it('round-trips a minimal payload without optional room fields', () => {
    const payload = makePayload({
      screen: 'solo-setup',
      selectedTeam: 'spectator',
      selectedRobotId: 0,
      roomCode: undefined,
      roomPassword: undefined,
      displayName: undefined,
      targetFeature: 'simrender',
    });

    const url = buildDesktopHandoffUrl(payload);
    const parsed = parseDesktopHandoffUrl(url);
    expect(parsed).toEqual(payload);
    expect(parsed?.roomCode).toBeUndefined();
    expect(parsed?.roomPassword).toBeUndefined();
    expect(parsed?.displayName).toBeUndefined();
  });

  it('accepts readable long-key aliases and normalizes solo screen to solo-setup', () => {
    const url =
      'simmaster://handoff?handoffId=hf_001&arenaId=lab_flat&venueId=none&screen=solo' +
      '&selectedTeam=blue&selectedRobotId=1&selectedProfileId=standard_infantry' +
      '&targetFeature=sensors&createdAtMs=1735000001234';

    const parsed = parseDesktopHandoffUrl(url);
    expect(parsed).toEqual({
      handoffId: 'hf_001',
      arenaId: 'lab_flat',
      venueId: 'none',
      screen: 'solo-setup',
      selectedTeam: 'blue',
      selectedRobotId: 1,
      selectedProfileId: 'standard_infantry',
      targetFeature: 'sensors',
      createdAtMs: 1735000001234,
    });
  });

  it('rejects invalid schemes, wrong actions, bad enums, control chars, and oversized URLs', () => {
    expect(parseDesktopHandoffUrl('')).toBeNull();
    expect(parseDesktopHandoffUrl(null)).toBeNull();
    expect(parseDesktopHandoffUrl('https://example.com/handoff?id=1')).toBeNull();
    expect(parseDesktopHandoffUrl('javascript:alert(1)')).toBeNull();
    expect(parseDesktopHandoffUrl('simmaster://join?code=123456')).toBeNull();
    expect(parseDesktopHandoffUrl('simmaster://handoff?id=abc\n&a=lab_flat')).toBeNull();

    // Missing required parameter
    expect(parseDesktopHandoffUrl('simmaster://handoff?id=abc&a=lab_flat')).toBeNull();

    // Invalid arenaId
    const validUrl = buildDesktopHandoffUrl(makePayload());
    expect(parseDesktopHandoffUrl(validUrl.replace('rmuc2027_7v7', 'evil_arena'))).toBeNull();
    expect(parseDesktopHandoffUrl(validUrl.replace('feat=mcu', 'feat=shell_exec'))).toBeNull();
    expect(parseDesktopHandoffUrl(validUrl.replace('rid=3', 'rid=-1'))).toBeNull();
    expect(parseDesktopHandoffUrl(validUrl.replace('rid=3', 'rid=abc'))).toBeNull();

    // Oversized URL rejected
    const oversized = `${validUrl}&extra=${'x'.repeat(DESKTOP_HANDOFF_URL_MAX_LENGTH)}`;
    expect(parseDesktopHandoffUrl(oversized)).toBeNull();

    // Builder rejects invalid payload values
    expect(() => buildDesktopHandoffUrl(makePayload({ handoffId: 'bad id!' }))).toThrow();
    expect(() => buildDesktopHandoffUrl(makePayload({ selectedRobotId: -5 }))).toThrow();
    expect(() =>
      buildDesktopHandoffUrl(makePayload({ displayName: 'x'.repeat(80) })),
    ).toThrow();
  });

  it('generates valid non-empty handoff IDs', () => {
    const id1 = createDesktopHandoffId();
    const id2 = createDesktopHandoffId();
    expect(id1).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(id2).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(id1).not.toBe(id2);
  });
});

describe('compareProtocolOrAppVersion & Chinese mismatch messages', () => {
  it('compares versions cleanly across v-prefix, build metadata, and prereleases', () => {
    expect(compareProtocolOrAppVersion('0.13.0', '0.13.0')).toBe('match');
    expect(compareProtocolOrAppVersion('v0.13.0+sha.111', '0.13.0+sha.222')).toBe('match');
    expect(compareProtocolOrAppVersion('0.13.0', '0.14.0')).toBe('local-outdated');
    expect(compareProtocolOrAppVersion('0.14.0-rc.1', '0.14.0')).toBe('local-outdated');
    expect(compareProtocolOrAppVersion('0.14.0', '0.13.9')).toBe('remote-outdated');
    expect(compareProtocolOrAppVersion('1.0.0', '0.99.99')).toBe('remote-outdated');
  });

  it('formats objective Chinese version messages', () => {
    expect(formatVersionMismatchMessageZh('0.13.0', '0.13.0')).toContain('版本一致');
    const localOld = formatVersionMismatchMessageZh('0.13.0', '0.14.0', {
      localLabel: '本地桌面端',
      remoteLabel: '房主端',
    });
    expect(localOld).toContain('本地桌面端');
    expect(localOld).toContain('v0.13.0');
    expect(localOld).toContain('v0.14.0');

    const remoteOld = formatVersionMismatchMessageZh('0.14.0', '0.13.0', {
      localLabel: '当前客户端',
      remoteLabel: '本地引擎',
    });
    expect(remoteOld).toContain('高于');
    expect(remoteOld).toContain('本地引擎');

    const outdatedNotice = formatDesktopOutdatedNoticeZh('0.13.0', '0.14.0');
    expect(outdatedNotice).toContain('v0.13.0');
    expect(outdatedNotice).toContain('v0.14.0');
    expect(outdatedNotice).toContain('更新桌面端');
  });
});

describe('DesktopHandoffState transitions', () => {
  it('transitions idle -> requesting -> parked-in-desktop -> idle cleanly', () => {
    const payload = makePayload();
    const s0 = createInitialDesktopHandoffState();
    expect(s0.status).toBe('idle');
    expect(s0.payload).toBeNull();

    // Guard: parked or not-installed while idle is a no-op
    expect(markDesktopHandoffParked(s0)).toBe(s0);
    expect(markDesktopHandoffNotInstalled(s0)).toBe(s0);

    const s1 = beginDesktopHandoff(s0, payload, 1000);
    expect(s1.status).toBe('requesting');
    expect(s1.payload).toEqual(payload);
    expect(s1.handoffUrl?.startsWith('simmaster://handoff?')).toBe(true);
    expect(s1.startedAtMs).toBe(1000);

    const s2 = markDesktopHandoffParked(s1, 2500);
    expect(s2.status).toBe('parked-in-desktop');
    expect(s2.parkedAtMs).toBe(2500);
    expect(s2.payload).toEqual(payload);

    const s3 = cancelOrResumeWebHandoff(s2);
    expect(s3.status).toBe('idle');
    expect(s3.payload).toBeNull();
    expect(s3.handoffUrl).toBeNull();
  });

  it('transitions idle -> requesting -> not-installed-fallback -> idle via unified reducer', () => {
    const payload = makePayload({ targetFeature: 'sensors' });
    let state = createInitialDesktopHandoffState();

    state = transitionDesktopHandoffState(state, { type: 'request', payload, nowMs: 5000 });
    expect(state.status).toBe('requesting');

    state = transitionDesktopHandoffState(state, {
      type: 'not-installed',
      reason: 'protocol-timeout',
    });
    expect(state.status).toBe('not-installed-fallback');
    expect(state.reason).toBe('protocol-timeout');

    state = transitionDesktopHandoffState(state, { type: 'reset' });
    expect(state.status).toBe('idle');
  });

  it('formats Chinese labels and update banner helpers cleanly', () => {
    expect(formatHandoffFeatureLabelZh('mcu')).toBe('硬件电控仿真');
    expect(formatHandoffFeatureLabelZh('sensors')).toBe('本地传感器接入');
    expect(formatHandoffFeatureLabelZh('simrender')).toBe('SimRender 原生渲染');
    expect(formatHandoffArenaLabelZh('rmuc2027_7v7')).toBe('RMUC 2027 7V7');
    expect(formatHandoffTeamLabelZh('red', 3)).toBe('红方 · #3');
    expect(formatHandoffTeamLabelZh('spectator')).toBe('观战席');

    expect(formatVersionTag('0.14.0')).toBe('v0.14.0');
    expect(formatVersionTag('v0.14.0')).toBe('v0.14.0');
    expect(formatBytesMb(10 * 1024 * 1024)).toBe('10.0 MB');
    expect(formatTransferSpeed(5.5 * 1024 * 1024)).toBe('5.5 MB/s');
    expect(formatTransferSpeed(512 * 1024)).toBe('512 KB/s');
    expect(summarizeReleaseNotes('## 更新\n- 优化渲染\n- 修复同步')).toBe('更新 · 优化渲染 · 修复同步');
  });
});

describe('DesktopHandoffOverlay & DesktopUpdateBanner UI rendering', () => {
  it('renders all DesktopHandoffOverlay states cleanly with rounded borders and zero chamfer clips', () => {
    const payload = makePayload();

    expect(renderToStaticMarkup(React.createElement(DesktopHandoffOverlay, { status: 'idle' }))).toBe('');

    const requestingHtml = renderToStaticMarkup(
      React.createElement(DesktopHandoffOverlay, { status: 'requesting', payload }),
    );
    expect(requestingHtml).toContain('正在唤起桌面端…');
    expect(requestingHtml).toContain('尚未安装？前往下载');
    expect(requestingHtml).toContain('取消');
    expect(requestingHtml).not.toContain('clip-path');

    const parkedHtml = renderToStaticMarkup(
      React.createElement(DesktopHandoffOverlay, { status: 'parked-in-desktop', payload }),
    );
    expect(parkedHtml).toContain('当前会话已切至桌面端运行');
    expect(parkedHtml).toContain('RMUC 2027 7V7');
    expect(parkedHtml).toContain('红方 · #3');
    expect(parkedHtml).toContain('RM2027');
    expect(parkedHtml).toContain('返回主菜单');
    expect(parkedHtml).not.toContain('切回网页端继续');
    expect(parkedHtml).not.toContain('clip-path');

    const fallbackHtml = renderToStaticMarkup(
      React.createElement(DesktopHandoffOverlay, { status: 'not-installed-fallback', payload }),
    );
    expect(fallbackHtml).toContain('未检测到运行中的桌面端');
    expect(fallbackHtml).toContain('下载桌面端');
    expect(fallbackHtml).toContain('继续在网页端使用');
    expect(fallbackHtml).not.toContain('clip-path');
  });

  it('renders DesktopUpdateBanner states (available, downloading, verifying, restarting, web outdated) without chamfer clips', () => {
    const updateInfo = {
      status: 'update-available' as const,
      currentVersion: '0.13.0',
      latestVersion: '0.14.0',
      tagName: 'v0.14.0',
      releaseUrl: 'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0',
      releaseNotes: '## 本次更新\n- 物理步进加速\n- 桌面端自动更新',
      assetName: 'SimMaster-v0.14.0-win-x64.zip',
      assetUrl: 'https://example.invalid/SimMaster-v0.14.0-win-x64.zip',
      assetSizeBytes: 120 * 1024 * 1024,
      sha256Url: 'https://example.invalid/SHA256SUMS.txt',
    };

    const idleHtml = renderToStaticMarkup(
      React.createElement(DesktopUpdateBanner, {
        updateInfo,
        onAutoUpdate: () => {},
      }),
    );
    expect(idleHtml).toContain('发现新版本 v0.14.0');
    expect(idleHtml).toContain('当前 v0.13.0');
    expect(idleHtml).toContain('自动下载并更新');
    expect(idleHtml).toContain('手动下载');
    expect(idleHtml).toContain('稍后再说');
    expect(idleHtml).not.toContain('clip-path');

    const dlHtml = renderToStaticMarkup(
      React.createElement(DesktopUpdateBanner, {
        updateInfo,
        progress: {
          stage: 'downloading',
          downloadedBytes: 42 * 1024 * 1024,
          totalBytes: 120 * 1024 * 1024,
          percent: 35,
          bytesPerSec: 8.5 * 1024 * 1024,
        },
      }),
    );
    expect(dlHtml).toContain('42.0 MB / 120.0 MB');
    expect(dlHtml).toContain('35%');
    expect(dlHtml).toContain('8.5 MB/s');

    const verifyHtml = renderToStaticMarkup(
      React.createElement(DesktopUpdateBanner, {
        updateInfo,
        progress: { stage: 'verifying' },
      }),
    );
    expect(verifyHtml).toContain('校验中');

    const restartHtml = renderToStaticMarkup(
      React.createElement(DesktopUpdateBanner, {
        updateInfo,
        progress: { stage: 'restarting' },
      }),
    );
    expect(restartHtml).toContain('准备替换重启');

    const webOutdatedHtml = renderToStaticMarkup(
      React.createElement(DesktopUpdateBanner, {
        desktopOutdated: {
          desktopVersion: '0.13.0',
          latestVersion: '0.14.0',
        },
      }),
    );
    expect(webOutdatedHtml).toContain('发现新版本 v0.14.0');
    expect(webOutdatedHtml).toContain('手动下载');
    expect(webOutdatedHtml).not.toContain('自动下载并更新');
  });
});
