import { useEffect, useState } from 'react';
import { NATIVE_KEY_BINDINGS, type NativeKeyBindingsConfig } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import type { RobotCatalogEntry } from '@/store/types';

type QuickKeybindAction = keyof Omit<NativeKeyBindingsConfig, 'openOscilloscope'>;

const KEYBIND_ACTION_KEYS: Record<keyof NativeKeyBindingsConfig, string> = {
  moveForward: 'keyBindings.Forward',
  moveBackward: 'keyBindings.Backward',
  moveLeft: 'keyBindings.StrafeLeft',
  moveRight: 'keyBindings.StrafeRight',
  spinTop: 'keyBindings.SpinCcw',
  spinTopCcw: 'keyBindings.SpinCcw',
  spinTopCw: 'keyBindings.SpinCw',
  jump: 'keyBindings.Jump',
  crouchFold: 'keyBindings.Fold',
  fold: 'keyBindings.Fold',
  unfold: 'keyBindings.Unfold',
  legLow: 'keyBindings.LegLow',
  legMiddle: 'keyBindings.LegMiddle',
  legHigh: 'keyBindings.LegHigh',
  superCap: 'globalTopChrome.SuperCap',
  powerRuneInteract: 'keyBindings.PowerRune',
  quickBuyAmmo: 'keyBindings.QuickBuyAmmo',
  quickBuyHp: 'keyBindings.QuickBuyHp',
  quickRespawn: 'keyBindings.QuickRespawn',
  uprightRobot: 'globalTopChrome.RightRobot',
  toggleCursor: 'keyBindings.ToggleCursor',
  openSettings: 'keyBindings.OpenSettings',
  openVt13: 'keyBindings.OpenVt13',
  playerSettings: 'keyBindings.PlayerSettings',
  confirmAction: 'keyBindings.Confirm',
  cancelAction: 'keyBindings.Cancel',
  openOscilloscope: 'globalTopChrome.Oscilloscope',
};

function formatKeyShort(code: string | undefined): string {
  if (!code) return '—';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code === 'ShiftLeft' || code === 'ShiftRight') return 'Shift';
  if (code === 'ControlLeft' || code === 'ControlRight') return 'Ctrl';
  if (code === 'AltLeft' || code === 'AltRight') return 'Alt';
  return code;
}

export function useKeyCapture() {
  const { t } = useI18n();
  const keyBindings = useAppStore((s) => s.keyBindings);
  const setKeyBinding = useAppStore((s) => s.setKeyBinding);
  const resetKeyBindings = useAppStore((s) => s.resetKeyBindings);
  const pushToast = useAppStore((s) => s.pushToast);

  const [capturingKey, setCapturingKey] = useState<QuickKeybindAction | null>(null);

  useEffect(() => {
    if (!capturingKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (e.key === 'Escape' || e.code === 'Escape') {
        setCapturingKey(null);
        return;
      }
      const { swappedWith } = setKeyBinding(capturingKey, e.code);
      if (swappedWith) {
        const labelKey = KEYBIND_ACTION_KEYS[swappedWith];
        pushToast('info', t('keyBindings.Swapped', t(labelKey)), 2400, 'settings:keybind');
      }
      setCapturingKey(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [capturingKey, setKeyBinding, pushToast, t]);

  const resolveKeyCode = (action: QuickKeybindAction): string | undefined => {
    if (action === 'spinTopCcw') {
      return keyBindings.spinTopCcw ?? keyBindings.spinTop ?? NATIVE_KEY_BINDINGS.spinTopCcw;
    }
    return keyBindings[action] ?? NATIVE_KEY_BINDINGS[action];
  };

  function reset() {
    setCapturingKey(null);
    resetKeyBindings();
  }

  return { capturingKey, setCapturingKey, resolveKeyCode, reset };
}

const ACTION_LAYOUT = {
  movement: { className: 'flex items-center justify-between gap-2', width: 58 },
  fold: { className: 'flex items-center justify-center gap-2', width: 38 },
  legs: { className: 'flex items-center justify-center gap-1.5', width: 34 },
};

interface QuickKeyBindingsProps {
  capture: ReturnType<typeof useKeyCapture>;
  activeRobot?: RobotCatalogEntry;
}

export function QuickKeyBindings({ capture, activeRobot }: QuickKeyBindingsProps) {
  const { t } = useI18n();
  const { capturingKey, setCapturingKey, resolveKeyCode, reset } = capture;
  const hasJumpCap = Boolean(activeRobot?.canJump);
  const hasFoldCap = Boolean(activeRobot?.hasFold);
  const hasLegsCap = Boolean(activeRobot?.hasLegs);

  const renderKeyCap = (
    action: QuickKeybindAction,
    accent: 'primary' | 'cyan' | 'gold' = 'primary',
    minWidth = 34
  ) => {
    const listening = capturingKey === action;
    const color = accent === 'cyan' ? '#7CE6FC' : accent === 'gold' ? '#F4C461' : '#EFF5FC';
    return (
      <button
        type="button"
        data-keybind-cap={action}
        onClick={() => setCapturingKey(listening ? null : action)}
        className={`h-[24px] px-1.5 rounded-[3px] border text-[10.5px] font-bold font-mono cursor-pointer transition-colors ${
          listening
            ? 'bg-[#F4A261]/24 border-[#F4A261] text-[#FFE8C8] animate-pulse'
            : 'bg-[#172436] border-[#446284] hover:border-[#00B4D8]'
        }`}
        style={{ minWidth, color: listening ? undefined : color }}
        title={t('keyBindings.Remap')}
      >
        {listening ? t('settings.PressKey') : formatKeyShort(resolveKeyCode(action))}
      </button>
    );
  };

  function labeledKey(action: QuickKeybindAction, layout: keyof typeof ACTION_LAYOUT, accent: 'cyan' | 'gold' = 'gold') {
    const { width, className } = ACTION_LAYOUT[layout];
    return (
      <div className={className}>
        <span className="text-[11px] text-[#B4C6DA]">{t(KEYBIND_ACTION_KEYS[action])}</span>
        {renderKeyCap(action, accent, width)}
      </div>
    );
  }

  return (
    <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('globalTopChrome.KeyBindings')}</span>
        <button type="button" onClick={reset} className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer">{t('settings.Defaults')}</button>
      </div>
      <div className="grid grid-cols-2 gap-2 items-center">
        <div className="flex flex-col items-center gap-1">
          {renderKeyCap('moveForward', 'primary', 32)}
          <div className="flex items-center gap-1">
            {renderKeyCap('moveLeft', 'primary', 32)}
            {renderKeyCap('moveBackward', 'primary', 32)}
            {renderKeyCap('moveRight', 'primary', 32)}
          </div>
          <span className="text-[10px] text-[#95ABC6]">{t('globalTopChrome.Movement')}</span>
        </div>
        <div className="space-y-1.5">
          {labeledKey('spinTopCcw', 'movement', 'cyan')}
          {labeledKey('spinTopCw', 'movement', 'cyan')}
          {hasJumpCap && labeledKey('jump', 'movement')}
        </div>
      </div>
      {hasFoldCap && (
        <div className="grid grid-cols-2 gap-2 pt-1 border-t border-[#1C2F47]">
          {labeledKey('fold', 'fold')}
          {labeledKey('unfold', 'fold')}
        </div>
      )}
      {hasLegsCap && (
        <div className="grid grid-cols-3 gap-1.5 pt-1 border-t border-[#1C2F47]">
          {labeledKey('legLow', 'legs')}
          {labeledKey('legMiddle', 'legs')}
          {labeledKey('legHigh', 'legs')}
        </div>
      )}
    </div>
  );
}
