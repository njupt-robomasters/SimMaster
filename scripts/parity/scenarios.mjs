import { setTimeout as sleep } from 'node:timers/promises';
import {
  clickButtonByText, closeAllOverlaysSafe, enterArena, getDiagState, measureFps, selectCameraView,
  waitForDiagReady, waitForNoBlockingSplash, waitFrames,
} from './page.mjs';
import { runRefreshStateRestorationTest, runStage1StabilityAndDriveCheck } from './checks.mjs';
import { captureOverlays } from './overlays.mjs';

async function captureLab(cdp, recordCapture) {
  await recordCapture('06-arena-lab-flat', '06-web-arena-lab-flat.png', async () => {
    await enterArena(cdp, 'lab_flat', 'wheel_leg', 3, 2200);
    return { arenaId: 'lab_flat', profileId: 'wheel_leg', robotId: 3 };
  });

  console.log('[parity] Running 2-second physics stability + WASD driving test on lab_flat...');
  const stage1Stability = await runStage1StabilityAndDriveCheck(cdp);
  console.log(
    `[parity] Stability check: passed=${stage1Stability.passed}, idleFPS=${stage1Stability.idleMeasuredFps}, ` +
      `visualDriveChange=${stage1Stability.visualChangedDuringDrive}, poseMoved=${stage1Stability.poseMovedMeters ?? 'n/a'}`
  );
  return stage1Stability;
}

async function captureArena(cdp, recordCapture, full) {
  await recordCapture('04-arena-7v7-broadcast', '04-web-arena-7v7-broadcast.png', async () => {
    await enterArena(cdp, 'rmuc2027_7v7', 'wheel_leg', 3, 2800);
    if (full) await closeAllOverlaysSafe(cdp);
    const camera = await selectCameraView(cdp, 'broadcast');
    return { arenaId: 'rmuc2027_7v7', ...(full && { profileId: 'wheel_leg', robotId: 3 }), camera };
  });

  // Measure real FPS on 7V7 arena
  const fpsSample = await measureFps(cdp, 1000);
  const st7 = await getDiagState(cdp);
  const renderBackend = {
    activeRenderBackendId: st7?.activeRenderBackendId ?? null,
    backendBadge: st7?.renderStats?.backendBadge ?? null,
    gpuName: st7?.renderStats?.gpuName ?? null,
    reportedFps: st7?.renderStats?.fps ?? null,
    measuredFps: fpsSample.fps,
    drawCalls: st7?.renderStats?.drawCalls ?? null,
  };

  if (full) {
    // 4b. 7V7 Broadcast with Robot #3 HUD
    await recordCapture('04b-arena-7v7-robot3', '04b-web-arena-7v7-robot3.png', async () => {
      await sleep(250);
      return { arenaId: 'rmuc2027_7v7', robotId: 3, view: 'broadcast-hud' };
    });
  }

  await recordCapture('05-arena-7v7-tpv', '05-web-arena-7v7-tpv-robot3.png', async () => {
    const cam = await selectCameraView(cdp, 'tpv');
    return { arenaId: 'rmuc2027_7v7', robotId: 3, camera: cam };
  });

  await recordCapture('05b-arena-7v7-fpv', '05b-web-arena-7v7-fpv.png', async () => {
    const cam = await selectCameraView(cdp, 'fpv');
    return { arenaId: 'rmuc2027_7v7', robotId: 3, camera: cam };
  });

  await recordCapture('06b-aimbot-low-exp', '06b-web-aimbot-low-exp.png', async () => {
    await cdp.eval('window.__SIMMASTER_DIAG__.toggleAimbotPreview(true)');
    await sleep(full ? 600 : 650);
    await waitFrames(cdp, full ? 4 : 5);
    return { previewAimbotCamera: true };
  });
  await cdp.eval('window.__SIMMASTER_DIAG__.toggleAimbotPreview(false)').catch(() => {});
  return renderBackend;
}

async function captureMenus(cdp, recordCapture) {
  // 1. Main Menu
  await recordCapture('01-main-menu', '01-web-main-menu.png', async () => {
    await sleep(400);
    return { screen: 'menu' };
  });

  // 2. Create Room
  await recordCapture('02-create-room', '02-web-create-room.png', async () => {
    const clicked = await clickButtonByText(cdp, ['创建房间', 'Create Room']);
    if (!clicked.clicked) {
      await cdp.eval(`(() => {
        const d = window.__SIMMASTER_DIAG__;
        if (typeof d.openCreateRoom === 'function') d.openCreateRoom();
        else d.setScreen('solo-setup');
      })()`);
    }
    await sleep(550);
    const st = await getDiagState(cdp);
    return {
      method: clicked.clicked ? 'button' : 'diag-fallback',
      status: clicked.clicked || st?.screen === 'create' || st?.screen === 'create-room' ? 'captured' : 'fallback',
      screen: st?.screen,
    };
  });

  // 3. Join Match
  await recordCapture('03-join-match', '03-web-join-match.png', async () => {
    await cdp.eval('window.__SIMMASTER_DIAG__.setScreen("menu")').catch(() => {});
    await sleep(250);
    const clicked = await clickButtonByText(cdp, ['加入联机', 'Join Match', '联机对战']);
    if (!clicked.clicked) {
      await cdp.eval('window.__SIMMASTER_DIAG__.setScreen("lobby")');
    }
    await sleep(550);
    const st = await getDiagState(cdp);
    return {
      method: clicked.clicked ? 'button' : 'diag.setScreen(lobby)',
      screen: st?.screen,
    };
  });
}

export async function runScenarios(cdp, recordCapture, baseUrl, opts) {
  // Navigate & wait for initial boot
  await cdp.send('Page.navigate', { url: baseUrl });
  const diagReady = await waitForDiagReady(cdp, 25000);
  if (!diagReady) {
    throw new Error('Timed out waiting for window.__SIMMASTER_DIAG__ to initialize.');
  }
  await waitForNoBlockingSplash(cdp, 15000);
  await sleep(900);
  await waitFrames(cdp, 5);

  if (opts.mode === 'stage1') {
    const stage1Stability = await captureLab(cdp, recordCapture);
    const renderBackend = await captureArena(cdp, recordCapture, false);
    return { stage1Stability, renderBackend, refreshRestoration: null };
  }

  await captureMenus(cdp, recordCapture);
  const renderBackend = await captureArena(cdp, recordCapture, true);
  const stage1Stability = await captureLab(cdp, recordCapture);

  // Return to 7V7 Broadcast for all native-matched overlays/modals
  await enterArena(cdp, 'rmuc2027_7v7', 'wheel_leg', 3, 2400);
  await selectCameraView(cdp, 'broadcast');
  await captureOverlays(cdp, recordCapture);

  // 18. Browser Refresh State Restoration Verification
  console.log('[parity] Verifying Browser Refresh State Restoration (reload directly inside Arena)...');
  await enterArena(cdp, 'rmuc2027_7v7', 'wheel_leg', 3, 1800);
  const refreshRestoration = await runRefreshStateRestorationTest(cdp, opts.outDir);
  console.log(
    `[parity] Refresh Restoration: passed=${refreshRestoration.passed}, ` +
      `arenaRestored=${refreshRestoration.arenaRestored}, splashSkipped=${refreshRestoration.splashSkipped}` +
      (refreshRestoration.reasons.length ? ` (${refreshRestoration.reasons.join('; ')})` : '')
  );
  return { stage1Stability, renderBackend, refreshRestoration };
}
