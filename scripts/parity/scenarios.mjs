import { setTimeout as sleep } from 'node:timers/promises';
import { VIEWPORT } from './options.mjs';
import {
  closeOverlays, enterArena, getDiagState, measureFps, pointAt, selectCameraView, waitForScreen,
  waitFrames, waitRemoved, waitVisible,
} from './page.mjs';
import { runRefreshStateRestorationTest, runStage1StabilityAndDriveCheck } from './checks.mjs';
import { captureOverlays, captureSettings } from './overlays.mjs';

const arenaId = 'rmuc2027_7v7';
const robotId = 3;
const profileId = 'wheel_leg';

async function captureLab(cdp, recordCapture) {
  await recordCapture('06-arena-lab-flat', async () => {
    await enterArena(cdp, 'lab_flat', 2200);
    return { arenaId: 'lab_flat', profileId, robotId };
  });
  console.log('[parity] Checking lab_flat stability and driving...');
  return runStage1StabilityAndDriveCheck(cdp);
}

async function captureArena(cdp, recordCapture, full) {
  await recordCapture('04-arena-7v7-broadcast', async () => {
    await enterArena(cdp, arenaId, 2800);
    await closeOverlays(cdp);
    const camera = await selectCameraView(cdp, 'broadcast');
    return { arenaId, profileId, robotId, camera };
  });

  const { fps } = await measureFps(cdp, 1000);
  const { activeRenderBackendId, renderStats } = await getDiagState(cdp);
  const renderBackend = {
    activeRenderBackendId: activeRenderBackendId ?? null,
    backendBadge: renderStats?.backendBadge ?? null,
    gpuName: renderStats?.gpuName ?? null,
    reportedFps: renderStats?.fps ?? null,
    measuredFps: fps,
    drawCalls: renderStats?.drawCalls ?? null,
  };

  if (full) {
    const card = `[data-official-scoreboard] [data-roster-card="${robotId}"]`;
    const popup = `[data-robot-hover-popup][data-hover-robot-id="${robotId}"]`;
    try {
      await recordCapture('04b-arena-7v7-robot3', async () => {
        const hovered = await pointAt(cdp, card, { hover: true });
        const visible = hovered && await waitVisible(cdp, popup + ' [data-hover-seat-status]');
        return { arenaId, robotId, view: 'broadcast-hud', hovered, visible, status: visible ? 'captured' : 'fallback' };
      });
    } finally {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: VIEWPORT.width / 2, y: VIEWPORT.height / 2,
      });
      if (!await waitRemoved(cdp, popup)) throw Error('Robot hover popup remained open');
    }
  }
  for (const [id, view] of [['05-arena-7v7-tpv', 'tpv'], ['05b-arena-7v7-fpv', 'fpv']]) {
    await recordCapture(id, async () => ({ arenaId, robotId, camera: await selectCameraView(cdp, view) }));
  }

  await recordCapture('06b-aimbot-low-exp', async () => {
    await cdp.eval('window.__SIMMASTER_DIAG__.toggleAimbotPreview(true)');
    await sleep(650);
    await waitFrames(cdp, 5);
    if (!(await getDiagState(cdp)).previewAimbotCamera) throw Error('Low-exposure preview did not open');
    return { previewAimbotCamera: true };
  });
  await cdp.eval('window.__SIMMASTER_DIAG__.toggleAimbotPreview(false)');
  return renderBackend;
}

async function captureMenus(cdp, recordCapture) {
  const menu = 'nav[aria-label="Main Menu"] > button';
  const settings = menu + ':nth-of-type(3)';
  await recordCapture('01-main-menu', async () => {
    const hovered = await pointAt(cdp, settings, { hover: true });
    return { screen: 'menu', hovered, status: hovered ? 'captured' : 'fallback' };
  });

  // System preferences are available from the menu before entering a match.
  await captureSettings(cdp, recordCapture, settings);
  for (const [id, target, order, selector] of [
    ['02-create-room', 'solo-setup', 1, '[data-solo-spectator-hint]'],
    ['03-join-match', 'lobby', 2, '[data-lobby-room-code-input]'],
  ]) {
    await recordCapture(id, async () => {
      const clicked = await pointAt(cdp, menu + `:nth-of-type(${order})`);
      const shown = clicked && await waitVisible(cdp, selector);
      await waitFrames(cdp, 3);
      const { screen } = await getDiagState(cdp);
      return { method: 'button', screen, status: shown && screen === target ? 'captured' : 'fallback' };
    });
    await cdp.eval('window.__SIMMASTER_DIAG__.setScreen("menu")');
    await waitFrames(cdp, 3);
  }
}

export async function runScenarios(cdp, recordCapture, baseUrl, opts) {
  await cdp.send('Page.navigate', { url: baseUrl });
  await waitForScreen(cdp, 'menu');
  if (opts.mode === 'stage1') {
    const stage1Stability = await captureLab(cdp, recordCapture);
    const renderBackend = await captureArena(cdp, recordCapture, false);
    return { stage1Stability, renderBackend, refreshRestoration: null };
  }

  await captureMenus(cdp, recordCapture);
  const renderBackend = await captureArena(cdp, recordCapture, true);
  const stage1Stability = await captureLab(cdp, recordCapture);
  await enterArena(cdp, arenaId, 2400);
  await selectCameraView(cdp, 'broadcast');
  await captureOverlays(cdp, recordCapture);
  await enterArena(cdp, arenaId, 1800);
  const refreshRestoration = await runRefreshStateRestorationTest(cdp, opts.outDir);
  return { stage1Stability, renderBackend, refreshRestoration };
}
