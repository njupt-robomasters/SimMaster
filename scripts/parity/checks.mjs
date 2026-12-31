import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { duringNavigation, measureFps, waitFrames } from './page.mjs';

// Like star-e2e/probes.mjs, read the session already loaded by the production App chunk.
// RuntimeDiagnostics exposes HP and frame timing but not the robot's world transform.
async function readLabSample() {
  const state = window.__SIMMASTER_DIAG__.getState();
  const app = performance.getEntriesByType('resource').find(entry =>
    entry.name.startsWith(location.origin + '/') && /\/App-[^/]+\.js$/.test(entry.name));
  const exports = app ? Object.values(await import(app.name)) : [];
  const runtime = exports.find(value => value?.session?.getLatestRenderFrame);
  const robot = runtime?.session.getLatestRenderFrame().robots.find(r => r.robotId === state.selectedRobotId);
  const q = robot?.orientation;
  return {
    screen: state.screen,
    hp: state.localRobotHp,
    localTimeScale: state.perfStats?.localRobotTimeScale ?? null,
    pose: robot ? { ...robot.position, upZ: 1 - 2 * (q.x ** 2 + q.y ** 2) } : null,
  };
}

export async function runStage1StabilityAndDriveCheck(cdp) {
  const samples = [];
  const sample = async phase => {
    const state = await cdp.eval(`(${readLabSample})()`);
    samples.push({ phase, ...state });
  };
  await sample('idle-start');
  const idleSamples = async () => {
    for (let i = 1; i <= 7; i++) {
      await sleep(250);
      await sample(`idle-${i}`);
    }
  };
  const [idleRaf] = await Promise.all([measureFps(cdp, 2000), idleSamples()]);
  await sample('idle-end');

  const beforeDrive = await cdp.screenshotBuffer();
  await cdp.dispatchKey('KeyW', 'keyDown');
  try {
    await sleep(450);
    await sample('drive-W-mid');
    await sleep(400);
  } finally {
    await cdp.dispatchKey('KeyW', 'keyUp');
  }
  await cdp.pressKey('KeyD', 350);
  await sleep(250);
  await waitFrames(cdp, 4);
  await sample('drive-end');
  const afterDrive = await cdp.screenshotBuffer();
  return evaluateStability(samples, idleRaf, !beforeDrive.equals(afterDrive));
}

export function evaluateStability(samples, idleRaf, visualChangedDuringDrive) {
  const afterDrive = samples.at(-1);
  const idleEnd = samples.find(s => s.phase === 'idle-end');
  const issues = [];
  const poses = samples.filter(s => s.pose);
  let maxAbsZ = null;
  let minUpZ = null;
  if (poses.length !== samples.length) issues.push(`Missing robot poses (${poses.length}/${samples.length})`);
  for (const { pose, phase } of poses) {
    const { x, y, z, upZ } = pose;
    if (![x, y, z, upZ].every(Number.isFinite)) {
      issues.push(`Non-finite robot pose in ${phase}: ${JSON.stringify(pose)}`);
      break;
    }
    if (Math.abs(x) > 40 || Math.abs(y) > 40 || z < -1 || z > 6) {
      issues.push(`Robot out of bounds in ${phase}: (${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)})`);
    }
    if (upZ < 0.45) issues.push(`Robot tipped over in ${phase}: upZ=${upZ.toFixed(2)}`);
    minUpZ = Math.min(minUpZ ?? upZ, upZ);
    maxAbsZ = Math.max(maxAbsZ ?? 0, Math.abs(z));
  }

  const poseStable = issues.length === 0;
  const start = idleEnd?.pose;
  const end = afterDrive.pose;
  const poseMovedMeters = [start?.x, start?.y, end?.x, end?.y].every(Number.isFinite)
    ? Number(Math.hypot(end.x - start.x, end.y - start.y).toFixed(3))
    : null;
  if (!poseMovedMeters) issues.push('No measured displacement during W/D input');
  if (!visualChangedDuringDrive) issues.push('Driving did not change the captured frame');
  if (idleRaf.frames < 10) issues.push(`Render loop stalled during idle (${idleRaf.frames} frames)`);
  if (afterDrive.screen !== 'arena') issues.push(`Unexpected screen after drive: ${afterDrive.screen}`);
  if (!(afterDrive.hp > 0)) issues.push(`Unexpected robot HP after drive: ${afterDrive.hp}`);

  return {
    passed: issues.length === 0,
    idleDurationMs: idleRaf.elapsedMs, idleMeasuredFps: idleRaf.fps, idleFrames: idleRaf.frames,
    poseTelemetryAvailable: poses.length > 0, poseStable, poseMovedMeters, maxAbsZ, minUpZ,
    visualChangedDuringDrive, finalHp: afterDrive.hp, finalLocalTimeScale: afterDrive.localTimeScale,
    issues,
  };
}

// Install before reload. Polling alone can miss a one-frame splash or read the old document.
function watchReload() {
  const result = { splashSeen: false, menuSeen: false };
  const observer = new MutationObserver(() => {
    if (document.querySelector('[data-splash-percent]')) result.splashSeen = true;
    if (document.querySelector('nav[aria-label="Main Menu"]')) result.menuSeen = true;
  });
  observer.observe(document, { childList: true, subtree: true });
  window.readParityReload = done => {
    if (done) observer.disconnect();
    const state = window.__SIMMASTER_DIAG__?.getState();
    return {
      ...result, screen: state?.screen ?? null, arenaId: state?.arenaId ?? null, url: location.href,
      ready: !!document.querySelector('canvas[data-arena-visual-ready="true"]') &&
        !document.querySelector('[data-splash-percent], [data-asset-switch-overlay]'),
    };
  };
}

export function evaluateRefresh(preReload, postReload, firstObservedScreen) {
  const arenaRestored = postReload?.screen === 'arena';
  const sameArenaId = Boolean(preReload.arenaId && preReload.arenaId === postReload?.arenaId);
  const splashSkipped = Boolean(postReload && !postReload.splashSeen);
  const reasons = [];
  if (!postReload?.ready) reasons.push('Reload did not reach a new, rendered document');
  if (!arenaRestored) reasons.push(`Expected arena after reload, got ${postReload?.screen ?? 'null'}`);
  if (postReload?.splashSeen) reasons.push('Blocking splash appeared during reload');
  if (postReload?.menuSeen) reasons.push('Main menu appeared during reload');
  if (!sameArenaId) reasons.push(`Arena changed: ${preReload.arenaId} -> ${postReload?.arenaId}`);
  return {
    passed: reasons.length === 0, arenaRestored, sameArenaId, splashSkipped, firstObservedScreen,
    preReload, postReload, screenshot: '18-web-refresh-restored.png', reasons,
  };
}

export async function runRefreshStateRestorationTest(cdp, outDir) {
  const pre = await cdp.eval(`(() => {
    const { screen, arenaId } = window.__SIMMASTER_DIAG__.getState();
    return { screen, arenaId, url: location.href };
  })()`);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${watchReload})()` });
  await cdp.send('Page.reload', { ignoreCache: false });
  const deadline = Date.now() + 65000;
  let firstScreen = null;
  while (Date.now() < deadline) {
    await sleep(120);
    const probe = await duringNavigation(cdp, 'window.readParityReload?.(false)');
    if (!probe) continue;
    firstScreen ??= probe.screen;
    if (probe.ready && (probe.screen === 'arena' || probe.screen === 'menu')) break;
  }
  await sleep(700);
  const post = await duringNavigation(cdp, 'window.readParityReload?.(true)');
  const result = evaluateRefresh(pre, post, firstScreen);
  await cdp.screenshot(path.join(outDir, result.screenshot));
  return result;
}
