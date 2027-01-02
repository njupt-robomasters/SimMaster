import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AssetLoadProgress } from '@/contracts';
import { AssetLoadingOverlay } from '../AssetLoadingOverlay';

describe('AssetLoadingOverlay', () => {
  it('renders nothing when progress is null', () => {
    const html = renderToStaticMarkup(<AssetLoadingOverlay progress={null} />);
    expect(html).toBe('');
  });

  it('renders Stage 0 full-screen blocking launch screen with live telemetry', () => {
    const progress: AssetLoadProgress = {
      phaseLabel: '加载核心资源',
      bundleId: 'core',
      currentFile: 'i18n/zh-CN.json',
      downloadedBytes: 512 * 1024,
      totalBytes: 1024 * 1024,
      percent: 50,
      speedBytesPerSec: 2.5 * 1024 * 1024,
      cachedFileCount: 12,
      downloadedFileCount: 3,
      totalFileCount: 26,
      updatedFileCount: 1,
      isBlocking: true,
      canCancel: false,
      error: null,
    };

    const html = renderToStaticMarkup(<AssetLoadingOverlay progress={progress} />);
    expect(html).toContain('SimMaster 2027');
    expect(html).not.toContain('SIMMASTER');
    expect(html).toContain('加载核心资源');
    expect(html).toContain('512.0 KB / 1.00 MB');
    expect(html).toContain('(2.5 MB/s)');
    expect(html.indexOf('512.0 KB / 1.00 MB')).toBeLessThan(html.indexOf('(2.5 MB/s)'));
    expect(html).toContain('50%');
    expect(html).toContain('i18n/zh-CN.json');
    expect(html).toContain('>15/26<');
    expect(html).not.toContain('缓存');
  });

  it('renders Stage 2 non-blocking switch bar with cancel button', () => {
    const progress: AssetLoadProgress = {
      phaseLabel: '后台切换资源 · arena_rmuc2027_7v7',
      bundleId: 'arena_rmuc2027_7v7',
      currentFile: 'arenas/rmuc2027_7v7/field.glb',
      downloadedBytes: 3 * 1024 * 1024,
      totalBytes: 12 * 1024 * 1024,
      percent: 25,
      speedBytesPerSec: 4.2 * 1024 * 1024,
      cachedFileCount: 4,
      downloadedFileCount: 2,
      totalFileCount: 16,
      updatedFileCount: 0,
      isBlocking: false,
      canCancel: true,
      error: null,
    };

    const html = renderToStaticMarkup(
      <AssetLoadingOverlay progress={progress} onCancel={() => {}} />,
    );
    expect(html).toContain('3.00 MB / 12.00 MB');
    expect(html).toContain('assets/arenas/rmuc2027_7v7/field.glb');
    expect(html).not.toContain('assets/assets/');
    expect(html).toContain('25%');
    expect(html).toContain('4.2 MB/s');
    expect(html).toContain('>6/16<');
    expect(html).toContain('取消');
    expect(html).not.toContain('缓存命中');
  });

  it('renders non-blocking 3D assembly state cleanly without redundant cache clutter or cancel button', () => {
    const progress: AssetLoadProgress = {
      phaseLabel: '正在装配 3D 赛场...',
      bundleId: 'arena_rmul2027_3v3',
      currentFile: 'arenas/rmul2027_3v3/field.glb',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 97,
      speedBytesPerSec: 0,
      cachedFileCount: 16,
      totalFileCount: 16,
      updatedFileCount: 0,
      isBlocking: false,
      canCancel: false,
      error: null,
    };

    const html = renderToStaticMarkup(<AssetLoadingOverlay progress={progress} />);
    expect(html).toContain('data-asset-switch-overlay');
    expect(html).toContain('正在装配 3D 赛场...');
    expect(html).toContain('97%');
    expect(html).toContain('assets/arenas/rmul2027_3v3/field.glb');
    expect(html).not.toContain('data-asset-file-progress');
    expect(html).not.toContain('assets/assets/');
    expect(html).not.toContain('arena_rmul2027_3v3');
    expect(html).not.toContain('缓存命中');
    expect(html).not.toContain('取消');
  });

  it('preserves human-readable prewarm status labels containing slashes without truncating at /', () => {
    const progress: AssetLoadProgress = {
      phaseLabel: '正在预热渲染管线 · 编译赛场道具着色器',
      bundleId: 'arena_rmuc2027_7v7',
      currentFile: '编译赛场道具材质 · 1 / 4',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 88,
      speedBytesPerSec: 0,
      cachedFileCount: 16,
      totalFileCount: 16,
      updatedFileCount: 0,
      isBlocking: false,
      canCancel: false,
      error: null,
    };

    const html = renderToStaticMarkup(<AssetLoadingOverlay progress={progress} />);
    expect(html).toContain('编译赛场道具材质 · 1 / 4');
    expect(html).not.toMatch(/PropsRoot|VenueRoot|RobotsRoot/);
  });

  it('suppresses duplicate bottom status line when currentFile repeats phaseLabel', () => {
    const html = renderToStaticMarkup(
      <AssetLoadingOverlay
        progress={{
          phaseLabel: '预热后处理管线 · RMUC 2027 7V7',
          bundleId: 'arena_rmuc2027_7v7',
          currentFile: '预热后处理管线',
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 92,
          speedBytesPerSec: 0,
          cachedFileCount: 16,
          totalFileCount: 16,
          updatedFileCount: 0,
          isBlocking: false,
          canCancel: false,
          error: null,
        }}
      />,
    );
    expect(html.match(/预热后处理管线/g)?.length).toBe(1);
  });
});
