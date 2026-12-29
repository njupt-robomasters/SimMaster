import { useAppStore } from '@/store';

/** Fixed feedback starts above the key hints. Keep the next row of actions clickable too. */
export function useBottomOverlayInset(kind: 'progress' | 'toast'): string {
  const screen = useAppStore(s => s.openOverlays.settings ? null : s.screen);
  if (screen !== 'menu' && screen !== 'solo-setup') return '';
  const inset = 'mb-12 sm:mb-16';
  // At tablet widths the centered card would cover the menu's desktop links.
  return kind === 'progress' && screen === 'menu'
    ? `${inset} sm:max-lg:left-auto sm:max-lg:right-4 sm:max-lg:translate-x-0 sm:max-lg:max-w-[calc(100vw-20rem)]`
    : inset;
}
