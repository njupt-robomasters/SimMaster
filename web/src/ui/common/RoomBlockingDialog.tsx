import React, { useLayoutEffect, useRef, useState } from 'react';
import { Download, LogOut, MonitorSmartphone, Settings, WifiOff } from 'lucide-react';
import type { DesktopRoomExitPrompt } from '@/app/DesktopRoomExit';
import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { ArenaChamferFrame } from './ChamferPanel';
import { TacticalActionBtn } from './TacticalActionBtn';
import { SM_THEME } from './themePalette';
import { ToastStack } from './ToastStack';

type Reason = RoomConnectionNotice['reason'];

const reasonLabels: Record<Reason, string> = {
  handover: 'web.recovery.handover',
  signal: 'web.recovery.signal',
  host: 'web.recovery.host',
  replaced: 'web.recovery.replaced',
  kicked: 'web.recovery.kicked',
  closed: 'web.recovery.closed',
};

const exitLabels: Record<DesktopRoomExitPrompt['reason'], string> = {
  close: 'web.recovery.closeApp',
  quit: 'web.recovery.closeApp',
  restart: 'web.recovery.restartApp',
  update: 'web.recovery.updateApp',
};

function RecoveryTools({
  renderTopChrome,
}: {
  renderTopChrome?: (extraActions: React.ReactNode) => React.ReactNode;
}) {
  const { t } = useI18n();
  const [exporting, setExporting] = useState(false);
  const exportLogs = useAppStore((s) => s.commands.exportDiagnosticLogsZip);
  const openSettings = useAppStore((s) => s.openSystemPreferences);
  const buttonClass = 'inline-flex items-center gap-1.5 h-full px-3 text-[11.8px] font-semibold text-white hover:bg-[#19304A]/85 cursor-pointer disabled:opacity-60';

  async function download() {
    setExporting(true);
    try {
      await exportLogs?.();
    } catch {
      useAppStore.getState().pushToast('error', t('web.recovery.exportFailed'));
    } finally {
      setExporting(false);
    }
  }

  const actions = (
    <>
      <button type="button" className={buttonClass} onClick={() => openSettings()} data-room-settings>
        <Settings className="size-3.5 text-[#7CE6FC]" />
        {t('mainMenu.Settings')}
      </button>
      {exportLogs && (
        <button type="button" className={buttonClass} onClick={download} disabled={exporting}
          title={t('web.system.logsExport')} data-room-export>
          <Download className="size-3.5 text-[#7CE6FC]" />
          {exporting ? t('web.system.logsExporting') : t('web.recovery.export')}
        </button>
      )}
    </>
  );

  if (renderTopChrome) return <>{renderTopChrome(actions)}</>;
  return (
    <div className="fixed top-2 right-2 z-50 flex h-8 items-center rounded border border-[#2C4563] bg-[#0B121F]/90 shadow-lg">
      {actions}
    </div>
  );
}

function RecoveryActions({ reason }: { reason: Reason }) {
  const { t } = useI18n();
  const [retrying, setRetrying] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const canRetry = reason !== 'kicked' && reason !== 'closed';

  async function run(retry: boolean) {
    const { commands, pushToast } = useAppStore.getState();
    const setBusy = retry ? setRetrying : setLeaving;
    setBusy(true);
    try {
      if (retry) {
        await commands.retryRoomConnection?.();
      } else {
        await commands.leaveToMenu?.();
      }
    } catch {
      pushToast('error', retry ? t('web.recovery.retryFailed') : t('web.recovery.leaveFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {canRetry && (
        <TacticalActionBtn variant="primary" disabled={retrying || leaving}
          title={reason === 'replaced' ? t('web.recovery.reclaimHint') : undefined}
          onClick={() => run(true)} data-room-retry>
          {retrying ? t('web.recovery.retrying') : reason === 'replaced'
            ? t('web.recovery.reconnect') : t('web.recovery.retry')}
        </TacticalActionBtn>
      )}
      <TacticalActionBtn variant={canRetry ? 'ghost' : 'primary'} disabled={leaving}
        onClick={() => run(false)} data-room-menu>
        {leaving ? t('web.recovery.leaving') : t('web.recovery.menu')}
      </TacticalActionBtn>
    </>
  );
}

function ExitActions({ prompt }: { prompt: DesktopRoomExitPrompt }) {
  const { t } = useI18n();
  return (
    <>
      <TacticalActionBtn onClick={prompt.cancel} disabled={prompt.leaving} data-room-exit-cancel>
        {t('web.common.cancel')}
      </TacticalActionBtn>
      <TacticalActionBtn variant="amber" onClick={prompt.confirm} disabled={prompt.leaving} data-room-exit-confirm>
        {prompt.leaving ? t('web.recovery.leaving') : t('web.recovery.confirmExit')}
      </TacticalActionBtn>
    </>
  );
}

type RoomBlocker = { exit: DesktopRoomExitPrompt; reason?: never } | { exit?: never; reason: Reason };

/** Keep the game, including HUD portals, inert while the recovery tools remain usable. */
export function RoomBlockingDialog({ blocker, renderTopChrome, children }: {
  blocker: RoomBlocker;
  renderTopChrome?: (extraActions: React.ReactNode) => React.ReactNode;
  children?: React.ReactNode;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const { exit, reason } = blocker;
  const Icon = exit || reason === 'kicked' || reason === 'closed' ? LogOut
    : reason === 'replaced' ? MonitorSmartphone : WifiOff;
  const accent = exit ? SM_THEME.amber : SM_THEME.redBright;
  const overlayOpen = !exit && Boolean(children);

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useLayoutEffect(() => {
    if (!overlayOpen) title.current?.focus({ preventScroll: true });
  }, [reason, exit?.reason, overlayOpen]);

  return (
    <dialog
      ref={dialog}
      role="alertdialog"
      aria-labelledby="room-dialog-title"
      data-room-dialog={exit ? 'exit' : reason}
      className="fixed inset-0 m-0 max-h-none max-w-none w-full h-full overflow-auto bg-transparent text-[#F1F6FC] backdrop:bg-[#05080E]/55"
      onCancel={(event) => {
        event.preventDefault();
        exit?.cancel();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="min-h-full grid place-items-center p-4 select-none" inert={overlayOpen}>
        <ArenaChamferFrame
          cutSize={12}
          accentColor={accent}
          showBrackets
          surfaceColor="rgba(11, 18, 31, 0.92)"
          className="flex flex-col gap-4 w-[388px] max-w-[92vw] p-5"
          data-room-card
        >
          <h2 ref={title} tabIndex={-1} id="room-dialog-title" aria-live="assertive"
            className="flex items-center gap-2.5 text-[15px] font-bold tracking-wide text-balance outline-none">
            <Icon className="size-5 shrink-0" style={{ color: accent }} />
            {t(exit ? exitLabels[exit.reason] : reasonLabels[reason])}
          </h2>
          <div className="flex flex-wrap justify-end gap-2.5 border-t border-[#253852] pt-4">
            {exit ? <ExitActions prompt={exit} /> : <RecoveryActions key={reason} reason={reason} />}
          </div>
        </ArenaChamferFrame>
      </div>
      {!exit && !overlayOpen && <RecoveryTools renderTopChrome={renderTopChrome} />}
      {!exit && children}
      {!exit && <ToastStack aboveSettings={overlayOpen} />}
    </dialog>
  );
}
