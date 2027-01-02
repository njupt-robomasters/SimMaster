import { AlertCircle, ChevronDown, Download, Loader2, Play, RotateCw } from 'lucide-react';
import { useState } from 'react';
import { useEnginePairing } from '@/app/runtime/useEngineNetwork';
import { LOCAL_ENGINE_DEFAULT_PORT } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';

const field = 'min-w-0 w-full h-8 px-2 bg-[#070C15] rounded-md border border-[#2D425C] font-mono text-xs text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]';
const download = 'flex items-center justify-center gap-2 p-3 rounded-lg border text-[13px] font-semibold transition-colors';
const button = 'inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

interface EngineConnectionPanelProps {
  downloadUrl: string;
  onDownloadDesktop: () => void;
  onDetect: () => void;
  onContinueWeb: () => void;
}

/** The browser remains live unless the user explicitly hands the session to the desktop app. */
export function EngineConnectionPanel({
  downloadUrl, onDownloadDesktop, onDetect, onContinueWeb,
}: EngineConnectionPanelProps) {
  const { t } = useI18n();
  const switchToDesktop = useAppStore(s => s.commands.switchToDesktop);
  const startEngine = useAppStore(s => s.commands.startStandaloneEngine);
  const launchFailed = useAppStore(s => s.desktopHandoffState.reason === 'engine-launch-failed');
  const [manual, setManual] = useState(false);
  const { address, code, setAddress, setCode, phase, connect, clear, canConnect, local } = useEnginePairing();
  const busy = phase === 'connecting';
  const engineDownloadUrl = !downloadUrl || downloadUrl.includes('#')
    ? downloadUrl
    : `${downloadUrl}#:~:text=SimMaster-Engine-`;

  return (
    <div className="p-5 sm:p-6 space-y-4">
      <h2 id="sm-desktop-handoff-title" className="flex items-center gap-2 text-base font-semibold">
        <AlertCircle className="size-5 text-[#F4A261]" />
        {t('web.engine.notDetected')}
      </h2>
      {startEngine && (
        <div className="space-y-2">
          <button type="button" data-handoff-action="launch-engine" disabled={manual || busy}
            onClick={event => { void startEngine(event.isTrusted); }}
            className={`${button} w-full bg-[#00B4D8] hover:bg-[#38C8E8] text-[#051018] font-semibold`}>
            <Play className="size-3.5" />
            {t('web.engine.launch')}
          </button>
          {launchFailed && <p role="status" className="text-xs text-[#FFD0A3]">{t('web.engine.launchHelp')}</p>}
        </div>
      )}
      <div className="grid gap-2.5 min-[400px]:grid-cols-2">
        <a href={engineDownloadUrl} target="_blank" rel="noopener noreferrer"
          data-handoff-action="download-engine"
          className={`${download} border-[#00B4D8]/60 bg-[#00B4D8]/10 hover:bg-[#00B4D8]/20`}>
          <Download className="size-4 text-[#8CE7FB]" />
          {t('web.engine.download')}
        </a>
        <button type="button" onClick={onDownloadDesktop} data-handoff-action="download-desktop"
          className={`${download} border-[#365374] bg-[#172638] hover:bg-[#233951]`}>
          <Download className="size-4 text-[#8CE7FB]" />
          {t('web.engine.downloadClient')}
        </button>
      </div>

      <div className="border-y border-[#293E59] py-1">
        <button
          type="button" data-handoff-action="manual" disabled={busy}
          aria-expanded={manual} aria-controls={manual ? 'sm-engine-manual' : undefined}
          onClick={() => { clear(); setManual(!manual); }}
          className="flex w-full items-center justify-between gap-2 py-2 text-xs text-[#BCD1E9] hover:text-white disabled:opacity-60"
        >
          {t('web.engine.manual')}
          <ChevronDown className={`size-4 transition-transform ${manual ? 'rotate-180' : ''}`} />
        </button>
        {manual && (
          <form id="sm-engine-manual" data-engine-lan className="space-y-3 pt-1 pb-3"
            onSubmit={e => { e.preventDefault(); void connect(); }}>
            <label className="block space-y-1 text-xs text-[#BCD1E9]">
              <span>{t('web.engine.address')}</span>
              <input className={field} type="text" autoComplete="off" spellCheck={false} placeholder={`127.0.0.1:${LOCAL_ENGINE_DEFAULT_PORT}`}
                data-engine-address value={address} required disabled={busy}
                onChange={e => setAddress(e.currentTarget.value)} />
            </label>
            {!local && (
              <label className="block space-y-1 text-xs text-[#BCD1E9]">
                <span>{t('web.engine.pairingCode')}</span>
                <input className={field} type="password" autoComplete="off" data-engine-pairing-code
                  value={code} required disabled={busy} onChange={e => setCode(e.currentTarget.value)} />
              </label>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-[#9BB0C9]">{t(local ? 'web.engine.local' : 'web.engine.trustedLan')}</span>
              <button type="submit" data-handoff-action="connect"
                disabled={busy || !canConnect}
                className={`${button} ml-auto bg-[#009EC0] hover:bg-[#14C1E6] text-[#051018] font-semibold`}>
                {busy && <Loader2 className="size-3.5 animate-spin" />}
                {busy ? t('web.engine.connecting') : t('web.engine.connect')}
              </button>
            </div>
            {phase === 'failed' && (
              <p role="alert" className="text-xs text-[#FF947B]">
                {t(local ? 'web.engine.localFailed' : 'web.engine.pairingFailed')}
              </p>
            )}
          </form>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <button type="button" onClick={onDetect} data-handoff-action="retry-wakeup" disabled={busy}
          className="inline-flex items-center gap-1.5 py-2 text-xs text-[#8CE7FB] hover:text-white disabled:opacity-50">
          <RotateCw className="size-3.5" />
          {t('web.engine.detect')}
        </button>
        <button type="button" onClick={onContinueWeb} data-handoff-action="continue-web"
          className={`${button} ml-auto bg-[#142033] hover:bg-[#1C2D45]`}>
          {t('web.engine.continueWeb')}
        </button>
      </div>
      {switchToDesktop && (
        <button type="button" onClick={switchToDesktop} disabled={busy}
          className="block text-[11px] text-[#9BB0C9] hover:text-white disabled:opacity-50" data-handoff-action="switch-desktop">
          {t('web.engine.switchDesktop')}
        </button>
      )}
    </div>
  );
}
