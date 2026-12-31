import { setTimeout as sleep } from 'node:timers/promises';
import {
  clickButtonByText, closeAllOverlaysSafe, ensureHudConsoleTab, getDiagState, waitFrames,
} from './page.mjs';

export async function captureOverlays(cdp, recordCapture) {
  // 7. ESC Pause Rail
  await closeAllOverlaysSafe(cdp);
  await recordCapture('07-esc-pause', '07-web-esc-pause.png', async () => {
    const usedDiag = await cdp.eval(`(() => {
      const d = window.__SIMMASTER_DIAG__;
      if (typeof d?.openPauseRail === 'function') { d.openPauseRail(false); return true; }
      if (typeof d?.openOverlay === 'function') { d.openOverlay('settings'); return true; }
      return false;
    })()`).catch(() => false);
    if (!usedDiag) {
      await cdp.pressKey('Escape', 60);
    }
    await sleep(450);
    const st = await getDiagState(cdp);
    const opened = Boolean(st?.openOverlays?.pause || st?.openOverlays?.settings || usedDiag);
    return { method: usedDiag ? 'diag.openOverlay(settings)' : 'Escape-key', status: opened ? 'captured' : 'fallback' };
  });

  // 8. Settings Tabs 0-2 (Graphics, Audio/Controls, System)
  const settingsTabs = [
    { id: '08-settings-tab0-graphics', file: '08-web-settings-tab0-graphics.png', tabIdx: 0, labels: ['画质', '画面', 'Graphics'] },
    { id: '08b-settings-tab1-audio', file: '08b-web-settings-tab1-audio.png', tabIdx: 1, labels: ['音频', '操控', 'Audio', 'Controls', '键位'] },
    { id: '08c-settings-tab2-system', file: '08c-web-settings-tab2-system.png', tabIdx: 2, labels: ['系统', 'System'] },
  ];

  // Expand settings panel if currently on compact pause rail (only click expand btn if detail pane isn't mounted yet)
  await cdp.eval('window.__SIMMASTER_DIAG__.openOverlay?.("settings")').catch(() => {});
  await sleep(200);
  await cdp.eval(`(() => {
    if (!document.querySelector('[data-settings-detail-pane]')) {
      const btn = document.querySelector('[data-settings-expand-btn]');
      if (btn) btn.click();
    }
  })()`).catch(() => {});
  await sleep(300);

  for (const tab of settingsTabs) {
    await recordCapture(tab.id, tab.file, async () => {
      const viaDiag = await cdp.eval(`((idx) => {
        const d = window.__SIMMASTER_DIAG__;
        if (typeof d?.openSettingsTab === 'function') { d.openSettingsTab(idx); return true; }
        return false;
      })(${tab.tabIdx})`).catch(() => false);
      let clickRes = null;
      if (!viaDiag) {
        // Ensure detail pane is expanded, then click tab strictly inside [data-settings-detail-pane]
        // (so "系统" never accidentally clicks the left rail's "系统设置 ▾" collapse button!)
        await cdp.eval(`(() => {
          if (!document.querySelector('[data-settings-detail-pane]')) {
            const btn = document.querySelector('[data-settings-expand-btn]');
            if (btn) btn.click();
          }
        })()`).catch(() => {});
        await sleep(120);
        clickRes = await clickButtonByText(cdp, tab.labels, '[data-settings-detail-pane]');
        if (!clickRes.clicked) clickRes = await clickButtonByText(cdp, tab.labels, '[role="dialog"]');
      }
      await sleep(350);
      await waitFrames(cdp, 3);
      const detailVisible = await cdp.eval('Boolean(document.querySelector("[data-settings-detail-pane]"))').catch(() => false);
      return {
        tabIdx: tab.tabIdx,
        method: viaDiag ? 'diag.openSettingsTab' : clickRes?.clicked ? `click:${clickRes.matched}` : 'fallback',
        detailVisible,
        status: (viaDiag || clickRes?.clicked) && detailVisible ? 'captured' : 'fallback',
      };
    });
  }

  // 9. P-Key Player Settings
  await closeAllOverlaysSafe(cdp);
  await recordCapture('09-player-settings', '09-web-player-settings.png', async () => {
    const viaDiag = await cdp.eval(`(() => {
      const d = window.__SIMMASTER_DIAG__;
      if (typeof d?.openOverlay === 'function' && d?.getState?.()?.openOverlays && 'playerSettings' in d.getState().openOverlays) {
        d.openOverlay('playerSettings');
        return true;
      }
      return false;
    })()`).catch(() => false);
    let clicked = { clicked: false };
    if (!viaDiag) {
      await cdp.pressKey('KeyP', 60);
      await sleep(250);
      const hasPanel = await cdp.eval('Boolean(document.body?.innerText?.includes("P键关闭面板") || document.body?.innerText?.includes("性能设置"))').catch(() => false);
      if (!hasPanel) {
        clicked = await clickButtonByText(cdp, ['选手设置', 'Player Settings']);
      }
    }
    await sleep(350);
    await waitFrames(cdp, 3);
    const visible = await cdp.eval('Boolean(document.body?.innerText?.includes("性能设置") || document.body?.innerText?.includes("选手设置") && document.querySelector("[role=dialog]"))').catch(() => false);
    return {
      method: viaDiag ? 'diag.openOverlay(playerSettings)' : clicked.clicked ? 'button' : 'KeyP',
      status: viaDiag || clicked.clicked || visible ? 'captured' : 'fallback',
    };
  });

  // 11. Robot Popover (click top-right "战车与操控" pill cleanly with all overlays closed)
  await closeAllOverlaysSafe(cdp);
  await recordCapture('11-popover-robot', '11-web-popover-robot.png', async () => {
    const viaDiag = await cdp.eval(`(() => {
      const d = window.__SIMMASTER_DIAG__;
      if (typeof d?.openPopover === 'function') { d.openPopover('robot'); return true; }
      return false;
    })()`).catch(() => false);
    let clicked = viaDiag ? { clicked: true } : await clickButtonByText(cdp, ['战车与操控', 'Robot'], '[data-global-top-chrome]');
    if (!clicked.clicked) clicked = await clickButtonByText(cdp, ['战车与操控', '战车', 'Robot']);
    await sleep(350);
    await waitFrames(cdp, 3);
    const st = await getDiagState(cdp);
    const popoverVisible = await cdp.eval('Boolean(document.querySelector("[data-global-top-chrome]")?.children.length > 1)').catch(() => false);
    return {
      method: viaDiag ? 'diag.openPopover(robot)' : clicked.clicked ? `click:${clicked.matched}` : 'not-found',
      settingsOpen: Boolean(st?.openOverlays?.settings),
      popoverVisible,
      status: (viaDiag || clicked.clicked) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
    };
  });

  // 12. Graphics Popover (click top-right "画质 XX FPS" pill strictly inside GlobalTopChromeView while settings is closed!)
  await closeAllOverlaysSafe(cdp);
  await recordCapture('12-popover-graphics', '12-web-popover-graphics.png', async () => {
    const viaDiag = await cdp.eval(`(() => {
      const d = window.__SIMMASTER_DIAG__;
      if (typeof d?.openPopover === 'function') { d.openPopover('graphics'); return true; }
      return false;
    })()`).catch(() => false);
    let clicked = viaDiag ? { clicked: true } : await clickButtonByText(cdp, ['画质', 'Graphics'], '[data-global-top-chrome]');
    if (!clicked.clicked) clicked = await clickButtonByText(cdp, ['快捷画质', '画质', 'Graphics']);
    await sleep(350);
    await waitFrames(cdp, 3);
    const st = await getDiagState(cdp);
    const popoverVisible = await cdp.eval(`(() => {
      const chrome = document.querySelector('[data-global-top-chrome]');
      if (!chrome) return false;
      const txt = chrome.innerText || '';
      return chrome.children.length > 1 && (txt.includes('渲染后端') || txt.includes('画质预设') || txt.includes('海康') || txt.includes('曝光'));
    })()`).catch(() => false);
    return {
      method: viaDiag ? 'diag.openPopover(graphics)' : clicked.clicked ? `click:${clicked.matched}` : 'not-found',
      settingsOpen: Boolean(st?.openOverlays?.settings),
      popoverVisible,
      status: (viaDiag || popoverVisible) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
    };
  });

  // 13. Console Props Tab (click "场地道具" inside HudConsole while settings is closed!)
  await closeAllOverlaysSafe(cdp);
  await recordCapture('13-console-props', '13-web-console-props.png', async () => {
    const viaDiag = await cdp.eval(`(() => {
      const d = window.__SIMMASTER_DIAG__;
      if (typeof d?.openConsoleTab === 'function') { d.openConsoleTab('props'); return true; }
      return false;
    })()`).catch(() => false);
    const clicked = viaDiag ? { clicked: true } : await ensureHudConsoleTab(cdp, '场地道具');
    await sleep(350);
    await waitFrames(cdp, 3);
    const st = await getDiagState(cdp);
    const propsVisible = await cdp.eval(`(() => {
      const txt = document.querySelector('[data-hud-console]')?.innerText || '';
      return txt.includes('前哨站') && txt.includes('能量机关') && txt.includes('科技核心');
    })()`).catch(() => false);
    return {
      method: viaDiag ? 'diag.openConsoleTab(props)' : clicked.clicked ? `click:${clicked.matched}` : 'not-found',
      settingsOpen: Boolean(st?.openOverlays?.settings),
      propsVisible,
      status: (viaDiag || propsVisible) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
    };
  });
  // Switch HudConsole back to default "裁判操作" tab so subsequent HUD shots & Settlement match native
  await ensureHudConsoleTab(cdp, '裁判操作');

  // 14. O-Key Supply Modal (dispatch real KeyO while settings is closed and canvas focused -> real 17mm 9-button modal!)
  await closeAllOverlaysSafe(cdp);
  await recordCapture('14-supply-ammo', '14-web-supply-ammo.png', async () => {
    const viaDiag = await cdp.eval(`(() => {
      const d = window.__SIMMASTER_DIAG__;
      if (typeof d?.openSupplyModal === 'function') { d.openSupplyModal('ammo'); return true; }
      return false;
    })()`).catch(() => false);
    if (!viaDiag) {
      await cdp.eval(`(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        const c = document.querySelector('canvas');
        if (c && typeof c.focus === 'function') {
          c.tabIndex = -1;
          c.focus();
        }
      })()`).catch(() => {});
      await sleep(100);
      await cdp.pressKey('KeyO', 70);
    }
    await sleep(400);
    await waitFrames(cdp, 4);
    const st = await getDiagState(cdp);
    const opened = await cdp.eval(`(() => {
      if (document.querySelector('[data-hud-modal="supply-ammo"]')) return true;
      const txt = document.body?.innerText || '';
      return txt.includes('补给兑换') && (txt.includes('17 mm') || txt.includes('42 mm'));
    })()`).catch(() => false);
    return {
      method: viaDiag ? 'diag.openSupplyModal(ammo)' : 'KeyO',
      settingsOpen: Boolean(st?.openOverlays?.settings),
      opened,
      status: opened && !st?.openOverlays?.settings ? 'captured' : 'fallback',
    };
  });

  // 16. Oscilloscope (close settings FIRST, then open oscilloscope cleanly over live 7V7 arena!)
  await closeAllOverlaysSafe(cdp);
  await recordCapture('16-oscilloscope', '16-web-oscilloscope.png', async () => {
    await cdp.eval('window.__SIMMASTER_DIAG__.openOverlay("oscilloscope")');
    await sleep(550);
    await waitFrames(cdp, 4);
    const st = await getDiagState(cdp);
    return {
      overlay: 'oscilloscope',
      settingsOpen: Boolean(st?.openOverlays?.settings),
      status: Boolean(st?.openOverlays?.oscilloscope) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
    };
  });

  // 17. VT13 Remote Overlay (close settings FIRST, then open vt13 cleanly over live 7V7 arena!)
  await closeAllOverlaysSafe(cdp);
  await recordCapture('17-vt13', '17-web-vt13.png', async () => {
    await cdp.eval('window.__SIMMASTER_DIAG__.openOverlay("vt13")');
    await sleep(450);
    await waitFrames(cdp, 4);
    const st = await getDiagState(cdp);
    return {
      overlay: 'vt13',
      settingsOpen: Boolean(st?.openOverlays?.settings),
      status: Boolean(st?.openOverlays?.vt13) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
    };
  });

  // 15. Settlement Overlay (close settings FIRST, then click "立即判罚" (defaults to 判红胜 -> 红方胜利 burst!) or "触发结算")
  await closeAllOverlaysSafe(cdp);
  await ensureHudConsoleTab(cdp, '裁判操作');
  await sleep(150);
  await recordCapture('15-settlement', '15-web-settlement.png', async () => {
    const viaDiag = await cdp.eval(`(() => {
      const d = window.__SIMMASTER_DIAG__;
      if (typeof d?.showSettlement === 'function') { d.showSettlement('red'); return true; }
      if (typeof d?.triggerSettlement === 'function') { d.triggerSettlement('red'); return true; }
      return false;
    })()`).catch(() => false);
    let clicked = { clicked: false };
    if (!viaDiag) {
      // Click "判定胜负" -> "判红胜" (native JudgeResultMenu), or fallback to "立即判罚" / "触发结算"
      const verdictBtn = await clickButtonByText(cdp, ['判定胜负'], '[data-hud-console]');
      if (verdictBtn.clicked) {
        await sleep(200);
        clicked = await clickButtonByText(cdp, ['判红胜'], '[data-hud-console]');
      }
      if (!clicked.clicked) {
        clicked = await clickButtonByText(cdp, ['立即判罚', '触发结算', '结束比赛', 'Settlement'], '[data-hud-console]');
      }
      if (!clicked.clicked) {
        clicked = await clickButtonByText(cdp, ['判红胜', '立即判罚', '触发结算', '结束比赛', 'Settlement']);
      }
    }
    await sleep(900);
    await waitFrames(cdp, 4);
    const st = await getDiagState(cdp);
    const visible = await cdp.eval(`(() => {
      if (document.querySelector('[data-settlement-overlay]')) return true;
      const txt = document.body?.innerText || '';
      return txt.includes('红方胜利') || txt.includes('蓝方胜利') || txt.includes('平局') || txt.includes('主裁判终止比赛');
    })()`).catch(() => false);
    return {
      method: viaDiag ? 'diag.showSettlement' : clicked.clicked ? `click:${clicked.matched}` : 'not-found',
      settingsOpen: Boolean(st?.openOverlays?.settings),
      visible,
      status: (viaDiag || visible) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
    };
  });
  await closeAllOverlaysSafe(cdp);
}
