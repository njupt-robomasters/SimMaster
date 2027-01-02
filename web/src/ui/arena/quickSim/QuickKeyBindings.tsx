import { useEffect, useState } from 'react';
import {
  NATIVE_KEY_BINDINGS,
  resolveRobotActionKeyCode,
  resolveRobotActionLabel,
  type NativeKeyBindingsConfig,
  type RobotControllerActionSpec,
} from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import type { RobotCatalogEntry } from '@/store/types';

type UniversalKeybindAction =
  | 'moveForward'
  | 'moveBackward'
  | 'moveLeft'
  | 'moveRight'
  | 'spinTopCcw'
  | 'spinTopCw';

type CaptureTarget =
  | { scope: 'universal'; action: UniversalKeybindAction }
  | { scope: 'robot'; profileId: string; actionId: string };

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

export function useKeyCapture(activeRobot?: RobotCatalogEntry) {
  const { t, language } = useI18n();
  const keyBindings = useAppStore((s) => s.keyBindings);
  const setKeyBinding = useAppStore((s) => s.setKeyBinding);
  const resetKeyBindings = useAppStore((s) => s.resetKeyBindings);
  const robotActionKeyBindings = useAppStore((s) => s.robotActionKeyBindings);
  const setRobotActionKeyBinding = useAppStore((s) => s.setRobotActionKeyBinding);
  const resetRobotActionKeyBindings = useAppStore((s) => s.resetRobotActionKeyBindings);
  const pushToast = useAppStore((s) => s.pushToast);

  const [capturingTarget, setCapturingTarget] = useState<CaptureTarget | null>(null);

  // Stop listening if the active vehicle changes while capturing a robot-specific action.
  const activeProfileId = activeRobot?.profileId;
  useEffect(() => {
    setCapturingTarget((prev) =>
      prev?.scope === 'robot' && prev.profileId !== activeProfileId ? null : prev,
    );
  }, [activeProfileId]);

  useEffect(() => {
    if (!capturingTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (e.key === 'Escape' || e.code === 'Escape') {
        setCapturingTarget(null);
        return;
      }
      if (capturingTarget.scope === 'universal') {
        const { swappedWith } = setKeyBinding(capturingTarget.action, e.code);
        if (swappedWith) {
          const labelKey = KEYBIND_ACTION_KEYS[swappedWith];
          pushToast('info', t('keyBindings.Swapped', t(labelKey)), 2400, 'settings:keybind');
        }
      } else {
        const { swappedWith } = setRobotActionKeyBinding(
          capturingTarget.profileId,
          capturingTarget.actionId,
          e.code,
        );
        if (swappedWith) {
          const swappedAction = activeRobot?.controllerActions?.find((a) => a.id === swappedWith);
          const swappedLabel = swappedAction
            ? resolveRobotActionLabel(swappedAction.label, language)
            : swappedWith;
          pushToast('info', t('keyBindings.Swapped', swappedLabel), 2400, 'settings:keybind');
        }
      }
      setCapturingTarget(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    capturingTarget,
    setKeyBinding,
    setRobotActionKeyBinding,
    activeRobot,
    language,
    pushToast,
    t,
  ]);

  const resolveKeyCode = (action: UniversalKeybindAction): string | undefined => {
    if (action === 'spinTopCcw') {
      return keyBindings.spinTopCcw ?? keyBindings.spinTop ?? NATIVE_KEY_BINDINGS.spinTopCcw;
    }
    return keyBindings[action] ?? NATIVE_KEY_BINDINGS[action];
  };

  const resolveActionKeyCode = (
    profileId: string,
    action: RobotControllerActionSpec,
  ): string => resolveRobotActionKeyCode(action, robotActionKeyBindings[profileId]);

  function reset() {
    setCapturingTarget(null);
    resetKeyBindings();
    if (activeProfileId) resetRobotActionKeyBindings(activeProfileId);
  }

  return {
    capturingKey: capturingTarget,
    setCapturingKey: setCapturingTarget,
    resolveKeyCode,
    resolveActionKeyCode,
    reset,
  };
}

interface QuickKeyBindingsProps {
  capture: ReturnType<typeof useKeyCapture>;
  activeRobot?: RobotCatalogEntry;
}

export function QuickKeyBindings({ capture, activeRobot }: QuickKeyBindingsProps) {
  const { t, language } = useI18n();
  const { capturingKey, setCapturingKey, resolveKeyCode, resolveActionKeyCode, reset } = capture;
  const controllerActions = activeRobot?.controllerActions ?? [];

  const renderUniversalKeyCap = (
    action: UniversalKeybindAction,
    accent: 'primary' | 'cyan' = 'primary',
    minWidth = 34,
  ) => {
    const listening = capturingKey?.scope === 'universal' && capturingKey.action === action;
    const color = accent === 'cyan' ? '#7CE6FC' : '#EFF5FC';
    return (
      <button
        type="button"
        data-keybind-cap={action}
        onClick={() =>
          setCapturingKey(listening ? null : { scope: 'universal', action })
        }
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

  const renderRobotActionKeyCap = (profileId: string, action: RobotControllerActionSpec) => {
    const listening =
      capturingKey?.scope === 'robot' &&
      capturingKey.profileId === profileId &&
      capturingKey.actionId === action.id;
    const label = resolveRobotActionLabel(action.label, language);
    const code = resolveActionKeyCode(profileId, action);
    return (
      <div key={action.id} className="flex items-center justify-between gap-1.5 min-w-0">
        <span className="text-[11px] text-[#B4C6DA] truncate">{label}</span>
        <button
          type="button"
          data-keybind-cap={`action:${action.id}`}
          data-robot-action-keybind={action.id}
          onClick={() =>
            setCapturingKey(listening ? null : { scope: 'robot', profileId, actionId: action.id })
          }
          className={`h-[24px] px-1.5 rounded-[3px] border text-[10.5px] font-bold font-mono cursor-pointer transition-colors shrink-0 ${
            listening
              ? 'bg-[#F4A261]/24 border-[#F4A261] text-[#FFE8C8] animate-pulse'
              : 'bg-[#172436] border-[#446284] hover:border-[#00B4D8]'
          }`}
          style={{ minWidth: 38, color: listening ? undefined : '#F4C461' }}
          title={t('keyBindings.Remap')}
        >
          {listening ? t('settings.PressKey') : formatKeyShort(code)}
        </button>
      </div>
    );
  };

  return (
    <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('globalTopChrome.KeyBindings')}</span>
        <button type="button" onClick={reset} className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer">
          {t('settings.Defaults')}
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2 items-center">
        <div className="flex flex-col items-center gap-1">
          {renderUniversalKeyCap('moveForward', 'primary', 32)}
          <div className="flex items-center gap-1">
            {renderUniversalKeyCap('moveLeft', 'primary', 32)}
            {renderUniversalKeyCap('moveBackward', 'primary', 32)}
            {renderUniversalKeyCap('moveRight', 'primary', 32)}
          </div>
          <span className="text-[10px] text-[#95ABC6]">{t('globalTopChrome.Movement')}</span>
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[#B4C6DA]">{t(KEYBIND_ACTION_KEYS.spinTopCcw)}</span>
            {renderUniversalKeyCap('spinTopCcw', 'cyan', 58)}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[#B4C6DA]">{t(KEYBIND_ACTION_KEYS.spinTopCw)}</span>
            {renderUniversalKeyCap('spinTopCw', 'cyan', 58)}
          </div>
        </div>
      </div>
      {activeRobot && controllerActions.length > 0 && (
        <div
          data-robot-action-keybinds={activeRobot.profileId}
          className={`grid gap-x-2.5 gap-y-1.5 pt-1.5 border-t border-[#1C2F47] ${
            controllerActions.length === 1 ? 'grid-cols-1' : 'grid-cols-2'
          }`}
        >
          {controllerActions.map((action) => renderRobotActionKeyCap(activeRobot.profileId, action))}
        </div>
      )}
    </div>
  );
}
