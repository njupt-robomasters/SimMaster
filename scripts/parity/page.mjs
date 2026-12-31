import { setTimeout as sleep } from 'node:timers/promises';

export async function waitForDiagReady(cdp, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const ok = await cdp.eval('Boolean(window.__SIMMASTER_DIAG__ && typeof window.__SIMMASTER_DIAG__.getState === "function")');
      if (ok) return true;
    } catch {
      // Page may still be navigating/compiling
    }
    await sleep(150);
  }
  return false;
}

export async function waitForNoBlockingSplash(cdp, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const busy = await cdp.eval(`(() => {
      const splash = document.querySelector('[data-splash-overlay], [data-asset-loading-blocking="true"]');
      if (splash) return true;
      const texts = document.body ? document.body.innerText : '';
      if (texts.includes('正在加载核心资产') || texts.includes('Loading Stage 0')) return true;
      return false;
    })()`).catch(() => false);
    if (!busy) return true;
    await sleep(200);
  }
  return false;
}

export async function waitFrames(cdp, count = 6) {
  await cdp.eval(`new Promise((resolve) => {
    let n = 0;
    const step = () => {
      if (++n >= ${count}) resolve(n);
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  })`).catch(() => {});
}

export async function measureFps(cdp, durationMs = 1000) {
  const res = await cdp.eval(`new Promise((resolve) => {
    let frames = 0;
    const t0 = performance.now();
    const tick = (now) => {
      frames += 1;
      if (now - t0 >= ${durationMs}) {
        const sec = Math.max(0.001, (now - t0) / 1000);
        resolve({ frames, elapsedMs: Math.round(now - t0), fps: Number((frames / sec).toFixed(1)) });
      } else {
        requestAnimationFrame(tick);
      }
    };
    requestAnimationFrame(tick);
  })`).catch(() => ({ frames: 0, elapsedMs: durationMs, fps: 0 }));
  return res;
}

export async function getDiagState(cdp) {
  return cdp.eval(`(() => {
    const d = window.__SIMMASTER_DIAG__;
    if (!d || typeof d.getState !== 'function') return null;
    const st = d.getState();
    const pose = typeof d.getRobotPose === 'function' ? d.getRobotPose() : (st.robotPose ?? null);
    return { ...st, robotPose: pose };
  })()`).catch(() => null);
}

export async function enterArena(cdp, arenaId, profileId = 'wheel_leg', robotId = 3, settleMs = 2400) {
  await cdp.eval(`window.__SIMMASTER_DIAG__.enterArena(${JSON.stringify(arenaId)}, ${JSON.stringify(profileId)}, ${Number(robotId)})`);
  await waitForNoBlockingSplash(cdp, 12000);
  // Wait for screen === 'arena' and canvas size > 0
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const ready = await cdp.eval(`(() => {
      const st = window.__SIMMASTER_DIAG__?.getState?.();
      const canvas = document.querySelector('canvas');
      return Boolean(st && st.screen === 'arena' && canvas && canvas.width > 0 && canvas.height > 0);
    })()`).catch(() => false);
    if (ready) break;
    await sleep(150);
  }
  await sleep(settleMs);
  await waitFrames(cdp, 6);
}

/**
 * Selects a logical camera view (`'broadcast' | 'tpv' | 'fpv'`) in a way that works
 * across BOTH legacy web camera numbering (1=TPV, 2=FPV, 3=Orbit)
 * AND unified Native parity numbering (1=FPV, 2=TPV, 3=Broadcast).
 */
export async function selectCameraView(cdp, logicalView) {
  const modeByView = { fpv: 1, tpv: 2, broadcast: 3 };
  const viaDiagOrDom = await cdp.eval(`((view, modeNum) => {
    const d = window.__SIMMASTER_DIAG__;
    if (d && typeof d.setCameraView === 'function') {
      d.setCameraView(view);
      return { method: 'diag.setCameraView', view };
    }
    const labelMap = {
      broadcast: ['导播视角', '导播斜侧', '导播', 'Broadcast', '环绕', 'Orbit'],
      tpv: ['第三人称', 'TPV', '3rd'],
      fpv: ['第一人称', 'FPV', '1st'],
    };
    const needles = labelMap[view] || [];
    const buttons = Array.from(document.querySelectorAll('button'));
    for (const btn of buttons) {
      const rect = btn.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const txt = (btn.textContent || '').trim();
      if (needles.some((k) => txt.includes(k))) {
        btn.click();
        return { method: 'dom.button', label: txt };
      }
    }
    if (d && typeof d.setCameraMode === 'function' && modeNum) {
      d.setCameraMode(modeNum);
      return { method: 'diag.setCameraMode', mode: modeNum };
    }
    // Check if bottom strip uses Native numbering (1=FPV, 2=TPV) vs legacy (1=TPV, 2=FPV)
    const bodyText = document.body?.innerText || '';
    const isNativeNumbering = bodyText.includes('1 第一人称') || bodyText.includes('2 第三人称');
    if (view === 'broadcast') return { method: 'key-fallback', key: 'Digit3' };
    if (view === 'tpv') return { method: 'key-fallback', key: isNativeNumbering ? 'Digit2' : 'Digit1' };
    if (view === 'fpv') return { method: 'key-fallback', key: isNativeNumbering ? 'Digit1' : 'Digit2' };
    return { method: 'noop' };
  })(${JSON.stringify(logicalView)}, ${JSON.stringify(modeByView[logicalView] || 0)})`).catch(() => ({ method: 'error' }));

  if (viaDiagOrDom?.method === 'key-fallback' && viaDiagOrDom.key) {
    await cdp.pressKey(viaDiagOrDom.key, 60);
  }
  await sleep(450);
  await waitFrames(cdp, 5);
  return viaDiagOrDom;
}

export async function clickButtonByText(cdp, needles, scopeSelector = null) {
  return cdp.eval(`((needles, scopeSel) => {
    const root = scopeSel ? document.querySelector(scopeSel) : document;
    if (!root) return { clicked: false, reason: 'scope-not-found' };
    const candidates = Array.from(root.querySelectorAll('button, [role="tab"], [role="button"]'));
    for (const needle of needles) {
      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const txt = (el.textContent || '').trim();
        const aria = (el.getAttribute('aria-label') || '').trim();
        const title = (el.getAttribute('title') || '').trim();
        if (txt.includes(needle) || aria.includes(needle) || title.includes(needle)) {
          el.click();
          return { clicked: true, matched: needle, text: txt || aria || title };
        }
      }
    }
    return { clicked: false };
  })(${JSON.stringify(needles)}, ${JSON.stringify(scopeSelector)})`).catch(() => ({ clicked: false }));
}

export async function closeAllOverlaysSafe(cdp) {
  await cdp.eval(`(() => {
    const d = window.__SIMMASTER_DIAG__;
    if (d) {
      if (typeof d.closeAllOverlays === 'function') {
        try { d.closeAllOverlays(); } catch {}
      }
      for (const id of ['settings', 'playerSettings', 'oscilloscope', 'vt13', 'touchEditor', 'identityModal', 'takeoverPrompt', 'pause']) {
        try { d.closeOverlay?.(id); } catch {}
      }
      try { d.openPopover?.(null); } catch {}
      try { d.openSupplyModal?.('none'); } catch {}
      try { d.closeSettlement?.(); } catch {}
    }

    // Close any open top-right GlobalTopChrome popover without pressing Escape (which toggles Pause Rail!)
    try {
      const chrome = document.querySelector('[data-global-top-chrome]');
      if (chrome && chrome.children.length > 1) {
        const evt = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 4, clientY: 4 });
        document.body.dispatchEvent(evt);
      }
    } catch {}

    // Close any open HUD Supply / Remote / Respawn modal via its own button (never Escape!)
    const hudModal = document.querySelector('[data-hud-modal]');
    if (hudModal) {
      const btns = Array.from(hudModal.querySelectorAll('button'));
      const closeBtn = btns.find((b) => {
        const t = (b.textContent || '').trim();
        return t.includes('关闭面板') || t === '取消' || t.includes('关闭');
      });
      if (closeBtn) closeBtn.click();
    }

    // Close Settlement overlay if open
    const settlement = document.querySelector('[data-settlement-overlay]');
    if (settlement) {
      const btns = Array.from(settlement.querySelectorAll('button'));
      const backBtn = btns.find((b) => (b.textContent || '').includes('返回赛场'));
      if (backBtn) backBtn.click();
    }

    // Blur focused inputs/buttons so subsequent canvas hotkeys (e.g. KeyO) reach InputAdapter cleanly
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  })()`).catch(() => {});
  await sleep(180);

  // Double-check settings overlay did not re-open
  await cdp.eval(`(() => {
    const d = window.__SIMMASTER_DIAG__;
    const open = d?.getState?.()?.openOverlays;
    if (open) {
      for (const [key, isOpen] of Object.entries(open)) {
        if (isOpen) {
          try { d.closeOverlay?.(key); } catch {}
        }
      }
    }
  })()`).catch(() => {});
  await waitFrames(cdp, 3);
}

export async function ensureHudConsoleTab(cdp, tabLabel) {
  await cdp.eval(`((label) => {
    const collapsed = document.querySelector('[data-hud-console-collapsed] button');
    if (collapsed) collapsed.click();
  })(${JSON.stringify(tabLabel)})`).catch(() => {});
  await sleep(120);
  return clickButtonByText(cdp, [tabLabel], '[data-hud-console]');
}
