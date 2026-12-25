import React, { useState } from 'react';
import { ArrowLeft, Bot, Cpu, Map, Play, Shield } from 'lucide-react';
import type { ControlSource, TeamSide } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { CapabilityGateBadge, ChamferPanel, SegmentedControl, TacticalButton } from '@/ui/common';

export function SoloSetupPanel() {
  const { t } = useI18n();
  const arenaCatalog = useAppStore((s) => s.arenaCatalog);
  const venueCatalog = useAppStore((s) => s.venueCatalog);
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const arenaId = useAppStore((s) => s.arenaId);
  const venueId = useAppStore((s) => s.venueId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const controlSource = useAppStore((s) => s.controlSource);
  const capabilities = useAppStore((s) => s.capabilities);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const setScreen = useAppStore((s) => s.setScreen);
  const setArenaId = useAppStore((s) => s.setArenaId);
  const setVenueId = useAppStore((s) => s.setVenueId);
  const setSelectedProfileId = useAppStore((s) => s.setSelectedProfileId);
  const setSelectedTeam = useAppStore((s) => s.setSelectedTeam);
  const setSelectedRobotId = useAppStore((s) => s.setSelectedRobotId);
  const setControlSource = useAppStore((s) => s.setControlSource);

  const [launching, setLaunching] = useState(false);

  const activeArena = arenaCatalog.find((a) => a.id === arenaId) ?? arenaCatalog[0];
  const seats =
    selectedTeam === 'red'
      ? activeArena?.redSeatIds ?? []
      : selectedTeam === 'blue'
        ? activeArena?.blueSeatIds ?? []
        : [];

  const handleLaunch = async () => {
    setLaunching(true);
    try {
      await commands.startSoloSession?.({
        arenaId,
        venueId,
        profileId: selectedProfileId,
        robotId: selectedRobotId,
        team: selectedTeam,
        controlSource,
      });
      setScreen('arena');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="w-full h-full flex flex-col bg-[#070b12] sm-tactical-grid text-slate-100 overflow-y-auto">
      {/* Header */}
      <header className="flex items-center justify-between gap-4 px-6 py-4 border-b border-slate-800/80 bg-slate-950/60 backdrop-blur-sm">
        <div className="flex items-center gap-3">
          <TacticalButton
            variant="ghost"
            size="sm"
            leftIcon={<ArrowLeft className="w-4 h-4" />}
            onClick={() => setScreen('menu')}
          >
            {t('web.common.back')}
          </TacticalButton>
          <h1 className="text-lg font-bold tracking-wider">{t('web.solo.title')}</h1>
        </div>
        <TacticalButton
          variant="primary"
          size="md"
          loading={launching}
          leftIcon={<Play className="w-4 h-4 fill-current" />}
          onClick={() => void handleLaunch()}
        >
          {t('web.solo.launch')}
        </TacticalButton>
      </header>

      <main className="max-w-6xl w-full mx-auto p-6 grid grid-cols-1 lg:grid-cols-3 gap-5 flex-1">
        {/* Arena Selection */}
        <ChamferPanel
          accent="sky"
          className="lg:col-span-2"
          header={
            <>
              <Map className="w-4 h-4 text-sky-400" />
              <span>{t('web.solo.arena')}</span>
            </>
          }
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {arenaCatalog.map((arena) => {
              const selected = arena.id === arenaId;
              return (
                <button
                  key={arena.id}
                  type="button"
                  onClick={() => setArenaId(arena.id)}
                  className={`flex items-center gap-3 p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                    selected
                      ? 'bg-sky-500/15 border-sky-400/70 shadow-[0_0_16px_rgba(56,189,248,0.16)]'
                      : 'bg-slate-900/70 border-slate-700/60 hover:border-slate-500'
                  }`}
                >
                  <div className="w-24 h-14 rounded overflow-hidden bg-slate-950 border border-slate-700/60 shrink-0 flex items-center justify-center">
                    <img
                      src={arena.minimapPath}
                      alt={t(arena.labelKey)}
                      className="w-full h-full object-cover"
                      onError={(e) => {
                        (e.currentTarget as HTMLImageElement).style.display = 'none';
                      }}
                    />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-white truncate">{t(arena.labelKey)}</span>
                      <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-sky-300">
                        {arena.format}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-slate-400 mt-1">{arena.id}</div>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="mt-5 space-y-2">
            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider">
              {t('web.solo.venue')}
            </label>
            <SegmentedControl
              value={venueId}
              options={venueCatalog.map((v) => ({
                value: v.id,
                label: t(v.labelKey),
              }))}
              onChange={(v) => setVenueId(v)}
            />
          </div>
        </ChamferPanel>

        {/* Team, Seat & Control Source */}
        <ChamferPanel
          accent="slate"
          header={
            <>
              <Shield className="w-4 h-4 text-amber-400" />
              <span>{t('web.solo.teamAndSeat')}</span>
            </>
          }
          bodyClassName="p-4 space-y-5"
        >
          <div className="space-y-2">
            <SegmentedControl<TeamSide>
              fullWidth
              value={selectedTeam}
              options={[
                { value: 'red', label: t('web.solo.teamRed') },
                { value: 'blue', label: t('web.solo.teamBlue') },
                { value: 'spectator', label: t('web.solo.teamSpectator') },
              ]}
              onChange={(team) => setSelectedTeam(team)}
            />

            {seats.length > 0 && (
              <div className="grid grid-cols-3 gap-2 pt-2">
                {seats.map((seatId) => {
                  const active = seatId === selectedRobotId;
                  const teamColor =
                    selectedTeam === 'red'
                      ? active
                        ? 'bg-red-500/25 border-red-400 text-red-100'
                        : 'bg-slate-900/70 border-slate-700 text-slate-300 hover:border-red-500/50'
                      : active
                        ? 'bg-blue-500/25 border-blue-400 text-blue-100'
                        : 'bg-slate-900/70 border-slate-700 text-slate-300 hover:border-blue-500/50';
                  return (
                    <button
                      key={seatId}
                      type="button"
                      onClick={() => setSelectedRobotId(seatId)}
                      className={`py-2 px-2 rounded border font-mono text-xs transition-all cursor-pointer ${teamColor}`}
                    >
                      #{seatId}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Control Source gated by EngineCapabilities.canRunRenodeMcu */}
          <div className="space-y-2.5 pt-2 border-t border-slate-800/80">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-300 uppercase tracking-wider">
                <Cpu className="w-3.5 h-3.5 text-sky-400" />
                <span>{t('web.solo.controlSource')}</span>
              </div>
            </div>

            <SegmentedControl<ControlSource>
              fullWidth
              value={controlSource}
              options={[
                { value: 'direct', label: t('web.solo.directControl') },
                {
                  value: 'mcu',
                  label: t('web.solo.mcuSimulation'),
                  disabled: !capabilities.canRunRenodeMcu,
                  title: !capabilities.canRunRenodeMcu ? t('web.solo.mcuHint') : undefined,
                },
              ]}
              onChange={(src) => setControlSource(src)}
            />

            <CapabilityGateBadge
              requiredCapability="canRunRenodeMcu"
              labelReady={t('web.solo.mcuSimulation')}
              compact
            />
            {!capabilities.canRunRenodeMcu && (
              <p className="text-[11px] text-slate-400 leading-relaxed">{t('web.solo.mcuHint')}</p>
            )}
          </div>
        </ChamferPanel>

        {/* Robot Vehicle Selector */}
        <ChamferPanel
          accent="slate"
          className="lg:col-span-3"
          header={
            <>
              <Bot className="w-4 h-4 text-emerald-400" />
              <span>{t('web.solo.robot')}</span>
            </>
          }
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {robotCatalog.map((robot) => {
              const active = robot.profileId === selectedProfileId;
              const name = robot.displayNameOverride ?? t(robot.displayNameKey);
              const summary = robot.chassisSummaryOverride ?? t(robot.chassisSummaryKey);
              return (
                <button
                  key={robot.profileId}
                  type="button"
                  onClick={() => setSelectedProfileId(robot.profileId)}
                  className={`p-4 rounded-lg border text-left transition-all cursor-pointer space-y-2 ${
                    active
                      ? 'bg-emerald-500/12 border-emerald-400/70 shadow-[0_0_16px_rgba(52,211,153,0.14)]'
                      : 'bg-slate-900/70 border-slate-700/60 hover:border-slate-500'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-sm text-white">{name}</span>
                    {robot.isCustomImported && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-amber-500/20 text-amber-300 border border-amber-400/30">
                        {t('web.solo.customBadge')}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-400">{summary}</div>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {robot.roles.map((role) => (
                      <span
                        key={role}
                        className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-slate-300"
                      >
                        {role}
                      </span>
                    ))}
                    {robot.canJump && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-sky-500/15 text-sky-300">
                        JUMP
                      </span>
                    )}
                    {robot.canStrafe && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-indigo-500/15 text-indigo-300">
                        STRAFE
                      </span>
                    )}
                    {typeof robot.boardCount === 'number' && (
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-amber-500/15 text-amber-300">
                        {robot.boardCount} MCU
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </ChamferPanel>
      </main>
    </div>
  );
}
