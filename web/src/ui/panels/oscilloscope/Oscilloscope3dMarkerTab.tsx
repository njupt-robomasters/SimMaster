import React, { useMemo } from 'react';
import { CheckSquare, Crosshair, RotateCcw } from 'lucide-react';
import type { RobotMarkerCategory, RobotMarkerItem } from './oscilloscopeTypes';
import {
  clearMarkers,
  resolveManifestMarkers,
  selectMarkers,
  toggleMarker,
  useSelected3dMarkers,
} from './markerSelectionStore';

export interface Oscilloscope3dMarkerTabProps {
  profileId: string;
  robotId: number;
}

const MARKER_GROUP_SECTIONS: ReadonlyArray<{
  key: string;
  title: string;
  categories: readonly RobotMarkerCategory[];
}> = [
  { key: 'sensors', title: '传感器与定位挂点', categories: ['sensor'] },
  { key: 'gimbal_weapon', title: '云台与发射机构', categories: ['gimbal', 'weapon'] },
  { key: 'chassis_motors', title: '底盘轮毂电机', categories: ['motor'] },
];

function fmtSigned(v: number): string {
  const s = v.toFixed(3);
  return v >= 0 ? `+${s}` : s;
}

/**
 * Tab 2 (`3D 位置指示`) of `OscilloscopeOverlay`:
 * Manifest-driven interactive component checklist synced to `markerSelectionStore`
 * so checked sensors, gimbal joints, muzzle, IMU, and wheel motors project live
 * 3D->2D reticles over the 3D arena viewport via `Robot3dMarkerOverlay`.
 */
export function Oscilloscope3dMarkerTab({
  profileId,
  robotId,
}: Oscilloscope3dMarkerTabProps) {
  const selectedIds = useSelected3dMarkers();
  const markers = useMemo(() => resolveManifestMarkers(profileId), [profileId]);
  const selectedCount = useMemo(
    () => markers.filter((m) => selectedIds.has(m.id)).length,
    [markers, selectedIds],
  );

  const handleSelectAll = () => {
    selectMarkers(markers.map((m) => m.id));
  };

  return (
    <div className="flex flex-col h-[376px] gap-2" data-scope-3d-marker-tab>
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-[4px] bg-[#091625] border border-[#243C54]">
        <div className="flex items-center gap-2 min-w-0">
          <Crosshair className="w-3.5 h-3.5 text-[#00D4FF] shrink-0" />
          <span className="text-[11.8px] font-semibold text-[#EEF5FD] truncate">
            3D 组件坐标指示（#{robotId} · {profileId}）
          </span>
          <span className="px-1.5 py-0.5 rounded bg-[#10263A] font-mono text-[10px] text-[#7CE6FC]">
            已选 {selectedCount} / {markers.length}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleSelectAll}
            data-marker-action="select-all"
            className="h-[24px] px-2.5 rounded-[3px] bg-[#12374C] hover:bg-[#194A66] border border-[#00D4FF]/55 text-[11px] font-medium text-[#BFF3FF] inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            <CheckSquare className="w-3 h-3" />
            <span>全选</span>
          </button>
          <button
            type="button"
            onClick={clearMarkers}
            data-marker-action="clear-all"
            className="h-[24px] px-2.5 rounded-[3px] bg-[#16273A] hover:bg-[#1F354D] border border-[#304D6B] text-[11px] font-medium text-[#C5D8EC] inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            <RotateCcw className="w-3 h-3" />
            <span>清空</span>
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-3 gap-2 overflow-y-auto pr-0.5">
        {MARKER_GROUP_SECTIONS.map((section) => {
          const groupItems: RobotMarkerItem[] = markers.filter((m) =>
            section.categories.includes(m.category),
          );
          return (
            <div
              key={section.key}
              className="rounded-[4px] bg-[#091625] border border-[#243C54] p-2 flex flex-col min-h-0"
            >
              <div className="flex items-center justify-between pb-1.5 mb-1.5 border-b border-[#1D334A]">
                <span className="text-[11.2px] font-semibold text-[#DCEBF8]">{section.title}</span>
                <span className="font-mono text-[10px] text-[#6E8CA8]">{groupItems.length} 项</span>
              </div>

              <div className="flex-1 overflow-y-auto space-y-1.5 pr-0.5">
                {groupItems.map((item) => {
                  const checked = selectedIds.has(item.id);
                  return (
                    <label
                      key={item.id}
                      data-marker-item={item.id}
                      className={`block px-2 py-1.5 rounded-[4px] border cursor-pointer transition-colors ${
                        checked
                          ? 'bg-[#103047]/90 border-[#00D4FF]/70'
                          : 'bg-[#0E1E30]/75 border-[#21374F] hover:border-[#355A7D]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleMarker(item.id)}
                            className="accent-[#00D4FF] cursor-pointer"
                          />
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: item.color }}
                          />
                          <span className="text-[11.2px] font-semibold text-[#EEF5FD] truncate">
                            {item.label}
                          </span>
                        </div>
                        <span className="font-mono text-[9.5px] text-[#78A6C8] shrink-0">
                          {item.link}
                        </span>
                      </div>

                      <div className="mt-1 pl-5 flex items-center justify-between gap-1 font-mono text-[10px]">
                        <span className="text-[#8DA7C2] truncate">{item.subtitle}</span>
                        <span className="text-[#7CE6FC] shrink-0 sm-tabular">
                          ({fmtSigned(item.localXyz[0])}, {fmtSigned(item.localXyz[1])},{' '}
                          {fmtSigned(item.localXyz[2])}) m
                        </span>
                      </div>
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
