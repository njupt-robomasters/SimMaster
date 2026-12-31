import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getDiagState, measureFps, waitFrames } from './page.mjs';

/**
 * Runs a 2-second idle physics stability observation followed by real WASD driving input,
 * checking pose bounds/uprightness (when exposed by __SIMMASTER_DIAG__), continuous RAF loop,
 * non-zero HP, and canvas responsiveness without NaN/explosions.
 */
export async function runStage1StabilityAndDriveCheck(cdp) {
  const samples = [];
  const sampleOnce = async (phase) => {
    const st = await cdp.eval(`(() => {
      const d = window.__SIMMASTER_DIAG__;
      const s = d?.getState?.() ?? {};
      const pose = typeof d?.getRobotPose === 'function' ? d.getRobotPose() : (s.robotPose ?? null);
      return {
        t: Math.round(performance.now()),
        screen: s.screen ?? null,
        hp: s.localRobotHp ?? null,
        fps: s.renderStats?.fps ?? null,
        localTimeScale: s.perfStats?.localRobotTimeScale ?? null,
        pose,
      };
    })()`).catch(() => ({ t: Date.now(), error: true }));
    samples.push({ phase, ...st });
  };

  // Start RAF counter over the 2.0s idle window
  await sampleOnce('idle-start');
  const idleRafPromise = measureFps(cdp, 2000);
  for (let i = 1; i <= 7; i++) {
    await sleep(250);
    await sampleOnce(`idle-${i}`);
  }
  const idleRaf = await idleRafPromise;
  await sampleOnce('idle-end');

  // Snapshot before driving to verify compositor visual responsiveness
  const beforeDrivePng = await cdp.screenshotBuffer();

  // Drive forward (W) for 850ms, then steer right (D) for 350ms using real CDP key events
  await cdp.dispatchKey('KeyW', 'keyDown');
  await sleep(450);
  await sampleOnce('drive-W-mid');
  await sleep(400);
  await cdp.dispatchKey('KeyW', 'keyUp');

  await cdp.dispatchKey('KeyD', 'keyDown');
  await sleep(350);
  await cdp.dispatchKey('KeyD', 'keyUp');
  await sleep(250);
  await waitFrames(cdp, 4);

  await sampleOnce('drive-end');
  const afterDrivePng = await cdp.screenshotBuffer();
  const visualChangedDuringDrive = Buffer.compare(beforeDrivePng, afterDrivePng) !== 0;

  return evaluateStability(samples, idleRaf, visualChangedDuringDrive);
}

export function evaluateStability(samples, idleRaf, visualChangedDuringDrive) {
  const afterDrive = samples.at(-1);
  const poseSamples = samples.filter((s) => s.pose && typeof s.pose.x === 'number');
  let poseStable = true;
  let poseMovedMeters = null;
  let maxAbsZ = null;
  let minUpZ = null;
  const issues = [];

  if (poseSamples.length > 0) {
    for (const s of poseSamples) {
      const { x, y, z, upZ } = s.pose;
      if (![x, y, z].every((n) => Number.isFinite(n))) {
        poseStable = false;
        issues.push(`Non-finite robot pose detected in phase ${s.phase}: ${JSON.stringify(s.pose)}`);
        break;
      }
      if (Math.abs(x) > 40 || Math.abs(y) > 40 || z < -1.0 || z > 6.0) {
        poseStable = false;
        issues.push(`Robot pose out of bounds in phase ${s.phase}: (${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)})`);
      }
      if (typeof upZ === 'number' && Number.isFinite(upZ)) {
        minUpZ = minUpZ === null ? upZ : Math.min(minUpZ, upZ);
        if (upZ < 0.45) {
          poseStable = false;
          issues.push(`Robot tipped over in phase ${s.phase}: upZ=${upZ.toFixed(2)}`);
        }
      }
      maxAbsZ = maxAbsZ === null ? Math.abs(z) : Math.max(maxAbsZ, Math.abs(z));
    }

    const firstPose = samples.find((s) => s.phase === 'idle-end')?.pose ?? samples[0].pose;
    const lastPose = afterDrive.pose;
    if (firstPose && lastPose && [firstPose.x, firstPose.y, lastPose.x, lastPose.y].every(Number.isFinite)) {
      poseMovedMeters = Number(Math.hypot(lastPose.x - firstPose.x, lastPose.y - firstPose.y).toFixed(3));
    }
  }

  if (idleRaf.frames < 10) {
    issues.push(`Render loop stalled during 2s stability window (only ${idleRaf.frames} frames)`);
  }
  if (afterDrive.screen !== 'arena') {
    issues.push(`Unexpected screen after stability check: ${afterDrive.screen}`);
  }
  if (typeof afterDrive.hp === 'number' && afterDrive.hp <= 0) {
    issues.push(`Robot HP dropped to ${afterDrive.hp} during lab_flat stability check`);
  }

  const passed = poseStable && issues.length === 0;
  return {
    passed,
    idleDurationMs: idleRaf.elapsedMs,
    idleMeasuredFps: idleRaf.fps,
    idleFrames: idleRaf.frames,
    poseTelemetryAvailable: poseSamples.length > 0,
    poseStable,
    poseMovedMeters,
    maxAbsZ,
    minUpZ,
    visualChangedDuringDrive,
    finalHp: afterDrive.hp,
    finalLocalTimeScale: afterDrive.localTimeScale,
    issues,
  };
}

/**
 * Verifies Browser Refresh State Restoration:
 * Reloads the page while in Arena and asserts that Stage 0 Splash is skipped
 * and the Arena restores directly (without falling back to Main Menu).
 */
export async function runRefreshStateRestorationTest(cdp, outDir) {
  const preState = await getDiagState(cdp);
  const preUrl = await cdp.eval('window.location.href').catch(() => '');

  let splashObservedDuringReload = false;
  let firstObservedScreen = null;
  const observations = [];

  await cdp.send('Page.reload', { ignoreCache: false });

  // Poll rapidly right after reload to catch any transient splash or menu fallback
  const deadline = Date.now() + 8000;
  let restoredReady = false;
  while (Date.now() < deadline) {
    await sleep(120);
    const probe = await cdp.eval(`(() => {
      const splashEl = document.querySelector('[data-splash-overlay], [data-asset-loading-blocking="true"]');
      const txt = document.body?.innerText || '';
      const hasSplashText = txt.includes('正在加载核心资产') || txt.includes('Loading Stage 0');
      const d = window.__SIMMASTER_DIAG__;
      const st = d?.getState?.() ?? null;
      const canvas = document.querySelector('canvas');
      return {
        hasDiag: Boolean(st),
        screen: st?.screen ?? null,
        arenaId: st?.arenaId ?? null,
        splashVisible: Boolean(splashEl || hasSplashText),
        canvasReady: Boolean(canvas && canvas.width > 0 && canvas.height > 0),
      };
    })()`).catch(() => null);

    if (!probe) continue;
    if (probe.splashVisible) splashObservedDuringReload = true;
    if (probe.screen && !firstObservedScreen) firstObservedScreen = probe.screen;
    if (observations.length < 10) observations.push({ tMs: Date.now() - (deadline - 8000), ...probe });

    if (probe.hasDiag && !probe.splashVisible) {
      if (probe.screen === 'arena' && probe.canvasReady) {
        restoredReady = true;
        break;
      }
      // If it settled cleanly onto menu for > 1.5s, stop waiting early
      if (probe.screen === 'menu' && observations.filter((o) => o.screen === 'menu').length >= 10) {
        break;
      }
    }
  }

  await sleep(700);
  await waitFrames(cdp, 4);
  const postState = await getDiagState(cdp);
  const postUrl = await cdp.eval('window.location.href').catch(() => '');
  const shotFile = '18-web-refresh-restored.png';
  await cdp.screenshot(path.join(outDir, shotFile));

  const arenaRestored = postState?.screen === 'arena';
  const sameArenaId = Boolean(preState?.arenaId && postState?.arenaId === preState.arenaId);
  const splashSkipped = !splashObservedDuringReload;
  const passed = arenaRestored && splashSkipped && restoredReady;

  const reasons = [];
  if (!arenaRestored) reasons.push(`Expected screen="arena" after reload, got "${postState?.screen ?? 'null'}"`);
  if (!splashSkipped) reasons.push('Blocking Stage 0 splash appeared during browser refresh');
  if (!sameArenaId) reasons.push(`Arena changed across reload: pre="${preState?.arenaId}" -> post="${postState?.arenaId}"`);

  return {
    passed,
    arenaRestored,
    sameArenaId,
    splashSkipped,
    firstObservedScreen,
    preReload: { screen: preState?.screen ?? null, arenaId: preState?.arenaId ?? null, url: preUrl },
    postReload: { screen: postState?.screen ?? null, arenaId: postState?.arenaId ?? null, url: postUrl },
    screenshot: shotFile,
    reasons,
  };
}
