import { useEffect, useMemo, useState } from 'react';
import {
  CheckSquare,
  Cog,
  Cpu,
  Crosshair,
  RotateCcw,
  Shield,
} from 'lucide-react';
import type { RenderRobotState } from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useI18n } from '@/i18n';
import { CollisionDebugSwitch } from '@/ui/viewport/CollisionDebugOverlay';
import type {
  RobotMarkerCategory,
  RobotMarkerItem,
  RobotMarkerPose6Dof,
} from '@/sim/diagnostics/oscilloscopeTypes';
import {
  getManifestSync,
  useManifestMarkers,
  resolveMarkerWorldPose,
  ROBOT_ORIGIN_MARKER_ID,
  selectMarkers,
  toggleMarker,
  toggleRobotOrigin,
  useSelected3dMarkers,
  useShowRobotOrigin,
} from './markerSelectionStore';

export interface Oscilloscope3dMarkerTabProps {
  profileId: string;
  robotId: number;
  /** Optional live robot pose override for deterministic testing. */
  liveRobotOverride?: RenderRobotState | null;
}

const MARKER_GROUP_SECTIONS: ReadonlyArray<{
  key: RobotMarkerCategory;
  titleKey: string;
  icon: 'referee' | 'actuators' | 'electronics';
}> = [
  { key: 'referee', titleKey: 'web.markers.groupReferee', icon: 'referee' },
  { key: 'actuators', titleKey: 'web.markers.groupActuators', icon: 'actuators' },
  { key: 'electronics', titleKey: 'web.markers.groupElectronics', icon: 'electronics' },
];

function yawFromQuat(q: { x: number; y: number; z: number; w: number }): number {
  const sinyCosp = 2 * (q.w * q.z + q.x * q.y);
  const cosyCosp = 1 - 2 * (q.y * q.y + q.z * q.z);
  return Math.atan2(sinyCosp, cosyCosp);
}

function fmtMeters(v: number): string {
  const safe = Math.abs(v) < 0.0005 ? 0 : v;
  const s = safe.toFixed(3);
  return safe >= 0 ? `+${s}` : s;
}

function fmtDegrees(v: number): string {
  const safe = Math.abs(v) < 0.05 ? 0 : v;
  const s = safe.toFixed(1);
  return `${safe >= 0 ? '+' : ''}${s}°`;
}

function renderCategoryIcon(icon: 'referee' | 'actuators' | 'electronics') {
  if (icon === 'referee') return <Shield className="w-3.5 h-3.5 text-[#FB7185] shrink-0" />;
  if (icon === 'actuators') return <Cog className="w-3.5 h-3.5 text-[#60A5FA] shrink-0" />;
  return <Cpu className="w-3.5 h-3.5 text-[#00E5FF] shrink-0" />;
}

function readLiveRobotState(robotId: number, profileId: string): RenderRobotState | null {
  try {
    const frame = simMasterRuntime?.session?.getLatestRenderFrame?.();
    if (!frame || !frame.robots || frame.robots.length === 0) return null;
    const byId = robotId > 0 ? frame.robots.find((r) => r.robotId === robotId) : undefined;
    const match =
      byId ?? frame.robots.find((r) => r.profileId === profileId) ?? frame.robots[0];
    return match ?? null;
  } catch {
    return null;
  }
}

/**
 * Tab 2 (`3D 位置指示`) of `OscilloscopeOverlay`:
 * - Dedicated top-bar `机器人原点 (base_link)` RGB coordinate triad toggle.
 * - 3 manifest-driven categories (`裁判系统` / `电机与机构` / `电控与传感`).
 * - Unchecked rows stay ultra-clean (Chinese name + link/joint English name only);
 *   checked rows expand smoothly with live 6-DOF pose (`X/Y/Z` m, `Roll/Pitch/Yaw` °)
 *   and project full 3D wireframe geometry in `Robot3dMarkerOverlay`.
 */
export function Oscilloscope3dMarkerTab({
  profileId,
  robotId,
  liveRobotOverride,
}: Oscilloscope3dMarkerTabProps) {
  const { t } = useI18n();
  const selectedIds = useSelected3dMarkers();
  const showRobotOrigin = useShowRobotOrigin();
  const manifest = getManifestSync(profileId);
  const markers = useManifestMarkers(profileId);

  const selectedCount = useMemo(
    () => markers.filter((m) => selectedIds.has(m.id)).length,
    [markers, selectedIds],
  );

  // Sample live robot pose at ~15 Hz ONLY while at least one component is checked
  const [liveRobot, setLiveRobot] = useState<RenderRobotState | null>(() =>
    liveRobotOverride !== undefined ? liveRobotOverride : readLiveRobotState(robotId, profileId),
  );

  useEffect(() => {
    if (liveRobotOverride !== undefined) {
      setLiveRobot(liveRobotOverride);
      return;
    }
    if (selectedCount === 0) return;
    setLiveRobot(readLiveRobotState(robotId, profileId));
    const timer = window.setInterval(() => {
      setLiveRobot(readLiveRobotState(robotId, profileId));
    }, 66);
    return () => window.clearInterval(timer);
  }, [liveRobotOverride, selectedCount, robotId, profileId]);

  const computePose = (item: RobotMarkerItem): RobotMarkerPose6Dof => {
    const activeRobot = liveRobotOverride !== undefined ? liveRobotOverride : liveRobot;
    if (!activeRobot) {
      return resolveMarkerWorldPose(item, manifest, {
        position: [0, 0, 0],
        yawRad: 0,
      }).pose6Dof;
    }
    return resolveMarkerWorldPose(item, manifest, {
      position: activeRobot.position,
      yawRad: yawFromQuat(activeRobot.orientation),
      orientation: activeRobot.orientation,
      gimbalYawRad: activeRobot.gimbalYawRad,
      gimbalPitchRad: activeRobot.gimbalPitchRad,
      joints: activeRobot.joints,
    }).pose6Dof;
  };

  const handleSelectAll = () => {
    const ids = markers.map((m) => m.id);
    if (showRobotOrigin) ids.push(ROBOT_ORIGIN_MARKER_ID);
    selectMarkers(ids);
  };

  const handleClearAll = () => {
    selectMarkers(showRobotOrigin ? [ROBOT_ORIGIN_MARKER_ID] : []);
  };

  return (
    <div className="flex flex-col h-full min-h-0 gap-2" data-scope-3d-marker-tab>
      {/* Top Toolbar: Summary + Dedicated Robot Origin Toggle + Select/Clear */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-[5px] bg-[#091625] border border-[#243C54]">
        <div className="flex items-center gap-2 min-w-0">
          <Crosshair className="w-3.5 h-3.5 text-[#00D4FF] shrink-0" />
          <span className="text-[11.8px] font-semibold text-[#EEF5FD] truncate">
            {t('web.markers.toolbarTitle')}
          </span>
          <span className="px-1.5 py-0.5 rounded bg-[#10263A] font-mono text-[10px] text-[#7CE6FC] tabular-nums sm-tabular">
            {t('web.markers.selectedCount', selectedCount, markers.length)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <CollisionDebugSwitch />
          {/* Dedicated Robot Center Origin Switch (`base_link` RGB Triad) */}
          <button
            type="button"
            role="switch"
            aria-checked={showRobotOrigin}
            onClick={toggleRobotOrigin}
            data-marker-origin-toggle
            className={`h-[26px] px-2.5 rounded-[4px] border inline-flex items-center gap-2 text-[11px] cursor-pointer transition-colors ${
              showRobotOrigin
                ? 'bg-[#10344C] border-[#00D4FF]/80 text-[#EBF9FF]'
                : 'bg-[#0E1E30] border-[#29435E] text-[#A8C1DA] hover:border-[#3D648A] hover:text-[#E2F1FF]'
            }`}
          >
            <span className="inline-flex items-center gap-0.5 shrink-0" aria-hidden>
              <span className="w-1.5 h-1.5 rounded-full bg-[#FF4D5E]" />
              <span className="w-1.5 h-1.5 rounded-full bg-[#34D399]" />
              <span className="w-1.5 h-1.5 rounded-full bg-[#38BDF8]" />
            </span>
            <span className="font-medium">{t('web.markers.robotOrigin')}</span>
            <span className="font-mono text-[10px] text-[#7FA6C7]">base_link</span>
            <span
              className={`relative w-7 h-3.5 rounded-full transition-colors ${
                showRobotOrigin ? 'bg-[#00D4FF]/85' : 'bg-[#223950]'
              }`}
            >
              <span
                className={`absolute top-0.5 w-2.5 h-2.5 rounded-full bg-white shadow transition-transform ${
                  showRobotOrigin ? 'left-[15px]' : 'left-0.5'
                }`}
              />
            </span>
          </button>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleSelectAll}
              data-marker-action="select-all"
              className="h-[26px] px-2.5 rounded-[4px] bg-[#12374C] hover:bg-[#194A66] border border-[#00D4FF]/55 text-[11px] font-medium text-[#BFF3FF] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <CheckSquare className="w-3 h-3" />
              <span>{t('web.markers.selectAll')}</span>
            </button>
            <button
              type="button"
              onClick={handleClearAll}
              data-marker-action="clear-all"
              className="h-[26px] px-2.5 rounded-[4px] bg-[#16273A] hover:bg-[#1F354D] border border-[#304D6B] text-[11px] font-medium text-[#C5D8EC] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{t('web.common.clear')}</span>
            </button>
          </div>
        </div>
      </div>

      {/* 3 Clean Categories: 裁判系统 / 电机与机构 / 电控与传感 */}
      <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-3 gap-2 overflow-y-auto pr-0.5">
        {MARKER_GROUP_SECTIONS.map((section) => {
          const groupItems = markers.filter((m) => m.category === section.key);
          const groupChecked = groupItems.filter((m) => selectedIds.has(m.id)).length;
          return (
            <div
              key={section.key}
              data-marker-category={section.key}
              className="rounded-[5px] bg-[#091625] border border-[#243C54] p-2 flex flex-col min-h-0"
            >
              <div className="flex items-center justify-between pb-1.5 mb-1.5 border-b border-[#1D334A]">
                <div className="flex items-center gap-1.5 min-w-0">
                  {renderCategoryIcon(section.icon)}
                  <span className="text-[11.5px] font-semibold text-[#E2EFFC] truncate">
                    {t(section.titleKey)}
                  </span>
                </div>
                <span className="font-mono text-[10px] text-[#7595B3] tabular-nums sm-tabular">
                  {groupChecked}/{groupItems.length}
                </span>
              </div>

              <div className="flex-1 overflow-y-auto space-y-1.5 pr-0.5">
                {groupItems.map((item) => {
                  const checked = selectedIds.has(item.id);
                  const pose = checked ? computePose(item) : null;
                  return (
                    <label
                      key={item.id}
                      data-marker-item={item.id}
                      data-marker-checked={checked ? 'true' : 'false'}
                      className={`block px-2 py-1.5 rounded-[4px] border cursor-pointer transition-all ${
                        checked
                          ? 'bg-[#0F2D43]/95 border-[#00D4FF]/70 shadow-[0_2px_10px_rgba(0,212,255,0.12)]'
                          : 'bg-[#0D1D2E]/80 border-[#1F344B] hover:border-[#34597B] hover:bg-[#102438]/85'
                      }`}
                    >
                      {/* Compact single row: ONLY Chinese Name + link/joint English name */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleMarker(item.id)}
                            className="accent-[#00D4FF] cursor-pointer shrink-0"
                          />
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: item.color }}
                          />
                          <span
                            className={`text-[11.3px] truncate ${
                              checked
                                ? 'font-semibold text-[#F1F9FF]'
                                : 'font-medium text-[#D6E6F6]'
                            }`}
                          >
                            {item.label}
                          </span>
                        </div>
                        <span
                          className={`font-mono text-[9.8px] shrink-0 ${
                            checked ? 'text-[#7FE7FF]' : 'text-[#6F95B5]'
                          }`}
                        >
                          {item.link}
                        </span>
                      </div>

                      {/* Expanded live 6-DOF pose (ONLY when checked): 2 compact 3-column rows */}
                      {checked && pose && (
                        <div
                          data-marker-pose-6dof={item.id}
                          className="mt-1.5 pt-1.5 border-t border-[#1D405C]/80 space-y-1"
                        >
                          <div className="grid grid-cols-3 gap-1">
                            <div className="px-1.5 py-0.5 rounded-[3px] bg-[#071422]/90 border border-[#19334B] flex items-center justify-between gap-1">
                              <span className="text-[9.5px] font-semibold text-[#FF6B7A]">X</span>
                              <span className="font-mono text-[10px] text-[#E6F4FF] tabular-nums sm-tabular">
                                {fmtMeters(pose.xyz[0])}m
                              </span>
                            </div>
                            <div className="px-1.5 py-0.5 rounded-[3px] bg-[#071422]/90 border border-[#19334B] flex items-center justify-between gap-1">
                              <span className="text-[9.5px] font-semibold text-[#4ADE80]">Y</span>
                              <span className="font-mono text-[10px] text-[#E6F4FF] tabular-nums sm-tabular">
                                {fmtMeters(pose.xyz[1])}m
                              </span>
                            </div>
                            <div className="px-1.5 py-0.5 rounded-[3px] bg-[#071422]/90 border border-[#19334B] flex items-center justify-between gap-1">
                              <span className="text-[9.5px] font-semibold text-[#38BDF8]">Z</span>
                              <span className="font-mono text-[10px] text-[#E6F4FF] tabular-nums sm-tabular">
                                {fmtMeters(pose.xyz[2])}m
                              </span>
                            </div>
                          </div>

                          <div className="grid grid-cols-3 gap-1">
                            <div className="px-1.5 py-0.5 rounded-[3px] bg-[#071422]/90 border border-[#19334B] flex items-center justify-between gap-1">
                              <span className="text-[9.2px] text-[#83A4C2]">Roll</span>
                              <span className="font-mono text-[10px] text-[#B8DEFA] tabular-nums sm-tabular">
                                {fmtDegrees(pose.rpyDeg[0])}
                              </span>
                            </div>
                            <div className="px-1.5 py-0.5 rounded-[3px] bg-[#071422]/90 border border-[#19334B] flex items-center justify-between gap-1">
                              <span className="text-[9.2px] text-[#83A4C2]">Pitch</span>
                              <span className="font-mono text-[10px] text-[#B8DEFA] tabular-nums sm-tabular">
                                {fmtDegrees(pose.rpyDeg[1])}
                              </span>
                            </div>
                            <div className="px-1.5 py-0.5 rounded-[3px] bg-[#071422]/90 border border-[#19334B] flex items-center justify-between gap-1">
                              <span className="text-[9.2px] text-[#83A4C2]">Yaw</span>
                              <span className="font-mono text-[10px] text-[#B8DEFA] tabular-nums sm-tabular">
                                {fmtDegrees(pose.rpyDeg[2])}
                              </span>
                            </div>
                          </div>
                        </div>
                      )}
                    </label>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
