import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Eye, EyeOff, Loader2, MonitorCheck, X } from 'lucide-react';
import type { useEngineNetwork } from '@/app/runtime/useEngineNetwork';
import { useI18n } from '@/i18n';
import { copyTextToClipboard } from './clipboard';

type Engine = ReturnType<typeof useEngineNetwork>;
const button = 'inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
const secondary = `${button} bg-[#142033] hover:bg-[#1C2D45] border border-[#2F4663] text-[#D7E6F6]`;
const danger = `${button} bg-[#E63946]/15 hover:bg-[#E63946]/25 border border-[#E63946]/60 text-[#FF9DA5]`;
const iconButton = 'shrink-0 rounded-md p-2 text-[#9BB0C9] hover:bg-[#223651] hover:text-white';

const COPY_FEEDBACK_RESET_MS = 2000;

function PairingCode({ code }: { code: string }) {
  const { t } = useI18n();
  const [revealed, setRevealed] = useState(false);
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const resetTimerRef = useRef<number | null>(null);
  const toggleLabel = revealed ? t('web.engine.hideCode') : t('web.engine.showCode');
  const copyLabel = copy === 'copied' ? t('web.common.copied') : t('web.common.copy');

  useEffect(() => {
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    setCopy('idle');
  }, [code]);

  useEffect(() => () => {
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
  }, []);

  async function copyCode() {
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    try {
      await copyTextToClipboard(code);
      setCopy('copied');
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        setCopy((cur) => (cur === 'copied' ? 'idle' : cur));
      }, COPY_FEEDBACK_RESET_MS);
    } catch {
      setCopy('failed');
    }
  }

  return (
    <div className="space-y-1.5">
      <label htmlFor="sm-engine-pairing-code" className="text-[#BCD1E9]">{t('web.engine.pairingCode')}</label>
      <div className="flex items-center gap-1">
        <input
          id="sm-engine-pairing-code" data-engine-pairing-code readOnly autoComplete="off"
          value={revealed ? code : ''} placeholder="••••••••••••" onFocus={e => e.currentTarget.select()}
          className="min-w-0 flex-1 h-8 px-2 bg-[#070C15] rounded-md border border-[#2D425C] font-mono text-xs text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
        />
        <button type="button" className={iconButton} data-handoff-action="show-code"
          title={toggleLabel} aria-label={toggleLabel} aria-pressed={revealed} onClick={() => setRevealed(!revealed)}>
          {revealed ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
        </button>
        <button type="button" className={iconButton} data-handoff-action="copy-code"
          title={copyLabel} aria-label={copyLabel} onClick={() => void copyCode()}>
          {copy === 'copied' ? <Check className="size-4 text-[#36D97C]" /> : <Copy className="size-4" />}
        </button>
      </div>
      {copy === 'failed' && <p role="alert" className="text-[#FF947B]">{t('web.engine.copyFailed')}</p>}
    </div>
  );
}

function LanControls({ engine }: { engine: Engine }) {
  const { t } = useI18n();
  const { status, controller, error, action } = engine;
  if (!engine.canManageLan) return null;
  return (
    <section className="p-3.5 rounded-lg border border-[#293E59] bg-[#0B121F] text-xs space-y-3"
      data-engine-lan data-lan-enabled={status?.enabled}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold text-[13px]">{t('web.engine.lan')}</h3>
        {action === 'loading' ? <Loader2 className="size-4 animate-spin" /> : status ? (
          <button type="button" className={secondary} disabled={action !== null}
            onClick={engine.toggleLan} data-handoff-action="toggle-lan">
            {action === 'toggle' && <Loader2 className="size-3.5 animate-spin" />}
            {status.enabled ? t('web.engine.disableLan') : t('web.engine.enableLan')}
          </button>
        ) : (
          <button type="button" className={secondary} onClick={engine.retryLan}
            data-handoff-action="retry-lan">{t('web.recovery.retry')}</button>
        )}
      </div>
      {status?.enabled && controller && (
        <>
          {status.addresses.map(address => (
            <p key={address} data-engine-lan-address className="font-mono select-text break-all text-[#8CE7FB]">{address}</p>
          ))}
          {status.pairingCode && <PairingCode code={status.pairingCode} />}
        </>
      )}
      {error === 'lan' && <p role="alert" className="text-[#FF947B]">{t('web.engine.lanFailed')}</p>}
      <p className="text-[11px] text-[#9BB0C9]">{t('web.engine.trustedLan')}</p>
    </section>
  );
}

export function ConnectedEnginePanel({ engine, onClose }: { engine: Engine; onClose?: () => void }) {
  const { t } = useI18n();
  const [confirm, setConfirm] = useState(false);
  const busy = engine.action === 'toggle' || engine.action === 'shutdown';
  return (
    <div className="p-5 sm:p-6 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <MonitorCheck className="size-6 text-[#36D97C]" />
          <div>
            <h2 id="sm-desktop-handoff-title" className="text-base font-semibold">{t('web.engine.connected')}</h2>
            <p className="mt-1 text-xs text-[#9BB0C9]">
              {engine.paired ? t('web.engine.remote') : t('web.engine.local')}
              {!engine.controller && ' · ' + t('web.engine.readOnly')}
            </p>
          </div>
        </div>
        <button type="button" className={iconButton} onClick={onClose} aria-label={t('web.common.close')} data-handoff-action="close">
          <X className="size-4" />
        </button>
      </div>
      {confirm && engine.canShutdown ? (
        <div className="rounded-lg border border-[#E63946]/55 bg-[#E63946]/10 p-3 space-y-3">
          <p role="alert" className="text-xs text-[#FFB3BA]">{t('web.engine.confirmShutdown')}</p>
          {engine.error === 'shutdown' && <p role="alert" className="text-xs text-[#FF947B]">{t('web.engine.shutdownFailed')}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className={secondary} data-handoff-action="cancel-shutdown"
              disabled={busy} onClick={() => setConfirm(false)}>{t('web.common.cancel')}</button>
            <button type="button" className={danger} data-handoff-action="confirm-shutdown"
              disabled={busy} onClick={engine.shutdown}>
              {engine.action === 'shutdown' && <Loader2 className="size-3.5 animate-spin" />}
              {t('web.engine.shutdown')}
            </button>
          </div>
        </div>
      ) : (
        <>
          <LanControls engine={engine} />
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className={secondary} data-handoff-action="disconnect"
              disabled={busy} onClick={engine.disconnect}>{t('web.engine.disconnect')}</button>
            {engine.canShutdown && (
              <button type="button" className={danger} data-handoff-action="shutdown"
                disabled={engine.action !== null} onClick={() => setConfirm(true)}>{t('web.engine.shutdown')}</button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
