import { createElement, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { isMobileArena, phoneViewport, subscribePhoneViewport } from '@/app/PhoneViewport';
import { useI18n } from '@/i18n/I18nProvider';

export { isMobileArena };

export function useMobileArena(): boolean {
  return useSyncExternalStore(subscribePhoneViewport, isMobileArena, () => false);
}

type LockableOrientation = ScreenOrientation & { lock?(mode: 'landscape'): Promise<void> };

async function leaveFullscreen() {
  if (document.fullscreenElement !== document.documentElement) return;
  try {
    await document.exitFullscreen();
  } catch (error) {
    if (document.fullscreenElement) console.warn('Could not exit arena fullscreen', error);
  }
}

function beginSession() {
  const root = document.documentElement;
  const alreadyFullscreen = Boolean(document.fullscreenElement);
  const orientation: LockableOrientation | undefined = window.screen.orientation;
  root.dataset.mobileArena = '';
  let active = true;
  let locked = false;
  async function lockLandscape() {
    if (!orientation?.lock) return;
    try {
      await orientation.lock('landscape');
    } catch {
      // Some browsers require a fullscreen user gesture. Portrait keeps the rotation prompt.
      return;
    }
    if (active) locked = true;
    else if (!root.hasAttribute('data-mobile-arena')) orientation.unlock();
  }
  function fullscreenChanged() {
    if (document.fullscreenElement) void lockLandscape();
  }
  function preventZoom(event: Event) {
    if (event.cancelable) event.preventDefault();
  }
  void lockLandscape();
  document.addEventListener('fullscreenchange', fullscreenChanged);
  // Safari gesture events bypass touch-action. Leave single-finger drawer scrolling alone.
  document.addEventListener('gesturestart', preventZoom, { passive: false });
  document.addEventListener('gesturechange', preventZoom, { passive: false });
  return () => {
    active = false;
    delete root.dataset.mobileArena;
    document.removeEventListener('fullscreenchange', fullscreenChanged);
    document.removeEventListener('gesturestart', preventZoom);
    document.removeEventListener('gesturechange', preventZoom);
    if (locked) orientation?.unlock();
    if (!alreadyFullscreen) void leaveFullscreen();
  };
}

/** Only the persistent arena viewport owns orientation and browser gesture listeners. */
export function useMobileArenaSession(inArena: boolean) {
  const viewport = useSyncExternalStore(subscribePhoneViewport, phoneViewport, () => null);
  const handheld = inArena && viewport !== null;
  useLayoutEffect(() => {
    if (handheld) return beginSession();
  }, [handheld]);
  return { handheld, portrait: handheld && viewport === 'portrait' };
}

export function MobileRotationPrompt() {
  const english = useI18n().language === 'en-US';
  const [attempted, setAttempted] = useState(false);
  // The layout editor and system overlays live outside the viewport stacking context.
  useLayoutEffect(() => {
    const app = document.getElementById('root');
    if (!app || app.hasAttribute('inert')) return;
    app.setAttribute('inert', '');
    return () => app.removeAttribute('inert');
  }, []);
  const orientation: LockableOrientation | undefined = window.screen.orientation;
  const canRetry = !attempted && document.fullscreenEnabled && !document.fullscreenElement && orientation?.lock;
  async function fullscreen() {
    setAttempted(true);
    const root = document.documentElement;
    try {
      await root.requestFullscreen({ navigationUI: 'hide' });
    } catch {
      // Manual rotation remains available when fullscreen is denied.
      return;
    }
    if (!root.hasAttribute('data-mobile-arena')) await leaveFullscreen();
  }
  return createPortal(createElement('div', { 'data-mobile-rotation': '', role: 'status' },
    createElement('span', { 'aria-hidden': true }),
    english ? 'Rotate your phone to landscape' : '请将手机转至横屏',
    canRetry && createElement('button', { type: 'button', onClick: fullscreen },
      english ? 'Enter fullscreen' : '进入全屏'),
  ), document.body);
}
