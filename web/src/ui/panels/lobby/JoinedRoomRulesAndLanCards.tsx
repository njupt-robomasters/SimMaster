import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, QrCode, Server, Shield, ShieldCheck } from 'lucide-react';
import type { LobbyRules } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import {
  CapabilityGateBadge,
  ChamferPanel,
  SegmentedControl,
  TacticalButton,
  TacticalToggleRow,
} from '@/ui/common';

export interface JoinedRoomRulesAndLanCardsProps {
  copiedKey: string | null;
  onCopyText: (text: string, key: string) => void;
}

/**
 * Room match rules (controls + fairness) and optional LAN web sharing QR card
 * rendered inside the joined multiplayer room grid.
 */
export function JoinedRoomRulesAndLanCards({
  copiedKey,
  onCopyText,
}: JoinedRoomRulesAndLanCardsProps) {
  const { t } = useI18n();
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const capabilities = useAppStore((s) => s.capabilities);
  const lanWebServerStatus = useAppStore((s) => s.lanWebServerStatus);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);
  const patchLobbyRules = useAppStore((s) => s.patchLobbyRules);
  const setLanWebServerStatus = useAppStore((s) => s.setLanWebServerStatus);

  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [lanToggleBusy, setLanToggleBusy] = useState(false);

  const primaryLanUrl =
    lanWebServerStatus.urls[0] ?? `http://127.0.0.1:${lanWebServerStatus.port || 18080}`;

  useEffect(() => {
    if (!lanWebServerStatus.enabled || !primaryLanUrl) {
      setQrDataUrl('');
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(primaryLanUrl, {
      margin: 1,
      width: 176,
      color: { dark: '#0b121e', light: '#f8fafc' },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [lanWebServerStatus.enabled, primaryLanUrl]);

  const handleRulePatch = (patch: Partial<LobbyRules>) => {
    const next = { ...lobbyRules, ...patch };
    patchLobbyRules(patch);
    void commands.updateLobbyRules?.(next);
  };

  const handleToggleLanWebServer = async () => {
    if (!capabilities.canHostLanWebServer) return;
    const nextEnabled = !lanWebServerStatus.enabled;
    setLanToggleBusy(true);
    try {
      if (commands.toggleLanWebServer) {
        await commands.toggleLanWebServer(nextEnabled);
      } else {
        setLanWebServerStatus({
          ...lanWebServerStatus,
          enabled: nextEnabled,
          urls: nextEnabled ? [primaryLanUrl] : [],
        });
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLanToggleBusy(false);
    }
  };

  return (
    <>
      <ChamferPanel
        accent="slate"
        cutSize={10}
        header={
          <>
            <Shield className="w-4 h-4 text-[#00B4D8]" />
            <span>{t('web.room.rulesCardControls')}</span>
          </>
        }
        bodyClassName="px-3 py-2"
      >
        <TacticalToggleRow
          title={t('web.room.ruleAllowDirect')}
          checked={lobbyRules.allowDirectControl}
          onChange={(v) => handleRulePatch({ allowDirectControl: v })}
        />
        <TacticalToggleRow
          title={t('web.room.ruleFollowHostParams')}
          checked={lobbyRules.followHostRobotParams}
          onChange={(v) => handleRulePatch({ followHostRobotParams: v })}
        />
        <TacticalToggleRow
          title={t('web.room.ruleManualSentry')}
          checked={lobbyRules.allowManualSentryControl}
          onChange={(v) => handleRulePatch({ allowManualSentryControl: v })}
        />
        <TacticalToggleRow
          title={t('web.room.ruleRobotUpright')}
          checked={lobbyRules.allowRobotUpright}
          onChange={(v) => handleRulePatch({ allowRobotUpright: v })}
        />
        <TacticalToggleRow
          title={t('web.room.ruleReturnSpawn')}
          checked={lobbyRules.allowReturnToSpawn}
          onChange={(v) => handleRulePatch({ allowReturnToSpawn: v })}
          showBottomDivider={false}
        />
      </ChamferPanel>

      <ChamferPanel
        accent="slate"
        cutSize={10}
        header={
          <>
            <ShieldCheck className="w-4 h-4 text-[#2ECC71]" />
            <span>{t('web.room.rulesCardFairness')}</span>
          </>
        }
        bodyClassName="px-3 py-2 space-y-1"
      >
        <div className="flex items-center justify-between gap-2 px-1.5 py-1.5 border-b border-[#1C2A3D]">
          <span className="text-[12px] text-[#B4C6DA]">{t('web.room.ruleMinimap')}</span>
          <SegmentedControl<number>
            size="xs"
            value={lobbyRules.minimapVisibility}
            options={[
              { value: 0, label: t('web.room.minimapOfficial') },
              { value: 1, label: t('web.room.minimapTeam') },
              { value: 2, label: t('web.room.minimapAll') },
            ]}
            onChange={(val) => handleRulePatch({ minimapVisibility: val })}
          />
        </div>
        <TacticalToggleRow
          title={t('web.room.ruleExtraCameras')}
          checked={lobbyRules.allowExtraCameras}
          onChange={(v) => handleRulePatch({ allowExtraCameras: v })}
        />
        <TacticalToggleRow
          title={t('web.room.ruleOverheadHp')}
          checked={lobbyRules.allowOverheadHealthBars}
          onChange={(v) => handleRulePatch({ allowOverheadHealthBars: v })}
        />
        <TacticalToggleRow
          title={t('web.room.ruleEnemyInfo')}
          checked={lobbyRules.showEnemyInfo}
          onChange={(v) => handleRulePatch({ showEnemyInfo: v })}
        />
        <TacticalToggleRow
          title={t('web.room.ruleDebugMode')}
          checked={lobbyRules.allowDebugMode}
          onChange={(v) => handleRulePatch({ allowDebugMode: v })}
          showBottomDivider={false}
        />
      </ChamferPanel>

      <ChamferPanel
        accent={lanWebServerStatus.enabled ? 'emerald' : 'slate'}
        cutSize={10}
        header={
          <>
            <Server className="w-4 h-4 text-[#2ECC71]" />
            <span>{t('web.room.lanWebServerTitle')}</span>
          </>
        }
        headerRight={
          <CapabilityGateBadge
            requiredCapability="canHostLanWebServer"
            labelReady={
              lanWebServerStatus.enabled ? t('web.common.enabled') : t('web.common.disabled')
            }
            compact
          />
        }
        bodyClassName="p-4 space-y-3"
      >
        <p className="text-xs text-[#9BB0C9] leading-relaxed">
          {t('web.room.lanWebServerDesc')}
        </p>

        <div className="flex items-center justify-between gap-3">
          <span className="text-[11px] sm-mono text-[#627893]">
            {t('web.room.lanWebServerDefaultOff')}
          </span>
          <TacticalButton
            variant={lanWebServerStatus.enabled ? 'danger' : 'success'}
            size="xs"
            loading={lanToggleBusy}
            disabled={!capabilities.canHostLanWebServer}
            leftIcon={<QrCode className="w-3.5 h-3.5" />}
            onClick={() => void handleToggleLanWebServer()}
          >
            {lanWebServerStatus.enabled ? t('web.common.disabled') : t('web.common.enabled')}
          </TacticalButton>
        </div>

        {lanWebServerStatus.enabled && capabilities.canHostLanWebServer ? (
          <div className="flex flex-col sm:flex-row items-center gap-3 pt-2 border-t border-[#24354B]">
            {qrDataUrl && (
              <img
                src={qrDataUrl}
                alt="LAN Web Sharing QR"
                className="w-28 h-28 bg-white p-1 shrink-0"
              />
            )}
            <div className="space-y-2 min-w-0 flex-1 w-full">
              <div className="text-[11px] text-[#7CF0A8]">
                {t('web.room.lanWebServerScanQr')}
              </div>
              {(lanWebServerStatus.urls.length ? lanWebServerStatus.urls : [primaryLanUrl]).map(
                (url) => (
                  <div key={url} className="flex items-center gap-1.5">
                    <code className="flex-1 px-2 py-1 bg-[#070B12] border border-[#334964] text-[11px] sm-mono text-[#38BDF8] truncate">
                      {url}
                    </code>
                    <button
                      type="button"
                      onClick={() => onCopyText(url, url)}
                      className="p-1.5 bg-[#131D2D] hover:bg-[#1B283C] text-[#F0F4F8] cursor-pointer"
                      title={t('web.common.copy')}
                    >
                      {copiedKey === url ? (
                        <Check className="w-3 h-3" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                    </button>
                  </div>
                ),
              )}
              <div className="text-[11px] sm-mono text-[#9BB0C9]">
                {t('web.room.lanWebServerClients', lanWebServerStatus.connectedClients)}
              </div>
            </div>
          </div>
        ) : (
          <div className="text-[11px] text-[#627893] pt-1">
            {t('web.room.lanWebServerDisabledHint')}
          </div>
        )}
      </ChamferPanel>
    </>
  );
}
