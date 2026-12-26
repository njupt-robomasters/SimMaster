import React from 'react';
import { AlertTriangle, Check, Copy, Network, X } from 'lucide-react';
import type { HostMigrationSnapshot, RoomDirectoryEntry, RoomMemberView } from '@/contracts';
import type { RoomTopologyModel } from './meshTopologyAdapter';

export type RoomPanelTabId = 'members' | 'settings' | 'formation';

export const ROOM_PANEL_TABS: ReadonlyArray<readonly [RoomPanelTabId, string]> = [
  ['members', '房间成员'],
  ['settings', '房间设置'],
  ['formation', '出生排布'],
];

export interface HostMigrationStatus {
  isMigrated: boolean;
  originalHostName: string | null;
  originalHostOnline: boolean;
  actingHostName: string | null;
  reason?: string;
}

/** Pure helper deriving Original-Host vs Acting-Host migration state from room members and migration snapshot. */
export function deriveHostMigrationStatus(
  members: readonly RoomMemberView[],
  currentRoom: RoomDirectoryEntry | null,
  hostMigrationSnap?: HostMigrationSnapshot | null,
): HostMigrationStatus {
  if (!currentRoom || members.length === 0) {
    return { isMigrated: false, originalHostName: currentRoom?.hostName ?? null, originalHostOnline: true, actingHostName: null };
  }
  if (
    hostMigrationSnap &&
    (hostMigrationSnap.status === 'migrated' ||
      hostMigrationSnap.status === 'degraded-partial-mesh' ||
      hostMigrationSnap.status === 'returning-to-owner') &&
    hostMigrationSnap.originalHostPublicId &&
    hostMigrationSnap.actingHostPublicId &&
    hostMigrationSnap.originalHostPublicId !== hostMigrationSnap.actingHostPublicId
  ) {
    const orig = members.find((m) => m.publicPlayerId === hostMigrationSnap.originalHostPublicId || m.isOriginalOwner);
    const acting = members.find((m) => m.peerId === hostMigrationSnap.actingHostPeerId || m.isActingHost) ?? null;
    return {
      isMigrated: true,
      originalHostName: orig?.displayName ?? currentRoom.hostName,
      originalHostOnline: Boolean(orig?.isOnline),
      actingHostName: acting?.displayName ?? hostMigrationSnap.actingHostPublicId,
      reason: '原房主离线，当前由代理房主暂管房间权限',
    };
  }
  const owner = members.find((m) => m.isOriginalOwner) ?? members.find((m) => m.isOwner);
  if (owner && owner.isOnline) {
    return { isMigrated: false, originalHostName: owner.displayName, originalHostOnline: true, actingHostName: null };
  }
  const acting = members.find((m) => m.isOnline && m.isActingHost) ?? members.find((m) => m.isOnline && m.isAdmin) ?? members.find((m) => m.isOnline) ?? null;
  return {
    isMigrated: Boolean(owner && !owner.isOnline) || (!owner && Boolean(acting)),
    originalHostName: owner?.displayName ?? currentRoom.hostName,
    originalHostOnline: false,
    actingHostName: acting?.displayName ?? null,
    reason: '原房主离线，当前由代理房主暂管房间权限',
  };
}

export interface EnclosedSegmentedOption<T extends string | number> {
  value: T;
  label: string;
  disabled?: boolean;
  title?: string;
}

export interface EnclosedSegmentedControlProps<T extends string | number> {
  value: T;
  options: ReadonlyArray<EnclosedSegmentedOption<T>>;
  onChange: (value: T) => void;
  height?: number;
  className?: string;
}

/**
 * Full-enclosed bordered pill segmented control (全包裹) for the top-left Room Panel.
 * Active option uses a crisp 4-sided cyan border + soft translucent cyan fill (zero bottom underline hairlines).
 */
export function EnclosedSegmentedControl<T extends string | number>({
  value,
  options,
  onChange,
  height = 26,
  className = '',
}: EnclosedSegmentedControlProps<T>) {
  return (
    <div
      role="tablist"
      data-enclosed-segmented="true"
      className={`flex w-full items-center gap-1 p-1 rounded-md border border-[#2C415C] bg-[#08101C]/95 ${className}`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            role="tab"
            aria-selected={active}
            data-segmented-active={active ? 'true' : 'false'}
            disabled={opt.disabled}
            title={opt.title}
            onClick={() => {
              if (!opt.disabled) onChange(opt.value);
            }}
            className={`flex-1 inline-flex items-center justify-center px-2 rounded-[4px] border text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
              active
                ? 'border-[#38BDF8] bg-[rgba(0,180,216,0.22)] text-white shadow-[inset_0_1px_0_rgba(124,230,252,0.18)]'
                : 'border-[#1E3148] bg-[#101C2D]/80 text-[#9EB5CE] hover:border-[#3A5678] hover:text-white'
            }`}
            style={{ height }}
          >
            <span className="truncate">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface RoomPopoverHeaderProps {
  activeTab: RoomPanelTabId;
  onTabChange: (tab: RoomPanelTabId) => void;
  roomCode?: string;
  copiedKey: string | null;
  onCopyCode: () => void;
  onClose: () => void;
}

export function RoomPopoverHeader({
  activeTab, onTabChange, roomCode, copiedKey, onCopyCode, onClose,
}: RoomPopoverHeaderProps) {
  return (
    <div className="mb-2.5 shrink-0 space-y-2" data-room-header-row>
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex-1 grid grid-cols-3 gap-1 p-1 rounded-md border border-[#2C415C] bg-[#08101C]/95">
          {ROOM_PANEL_TABS.map(([tabId, label]) => (
            <button
              key={tabId} type="button" onClick={() => onTabChange(tabId)} data-room-tab={tabId} data-tab-active={activeTab === tabId ? 'true' : 'false'}
              className={`h-[26px] w-full text-[11.2px] rounded-[4px] border font-bold whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                activeTab === tabId
                  ? 'border-[#38BDF8] bg-[rgba(0,180,216,0.22)] text-white shadow-[inset_0_1px_0_rgba(124,230,252,0.2)]'
                  : 'border-[#1E3148] bg-[#101C2D]/85 text-[#B4C6DC] hover:border-[#3A5678] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <button type="button" onClick={onClose} aria-label="关闭房间面板"
          className="inline-flex items-center justify-center w-[28px] h-[28px] rounded-md border border-[#2C415C] bg-[#0B1422]/90 text-[#95ABC6] hover:border-[#38BDF8] hover:text-white cursor-pointer shrink-0 transition-colors">
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {roomCode && (
        <div
          data-room-code-bar
          className="px-2.5 py-1.5 rounded-md bg-[#0A1A2B]/95 border border-[#00B4D8]/65 flex items-center justify-between gap-2"
        >
          <div className="flex items-baseline gap-2 min-w-0 leading-none">
            <span className="text-[10.8px] leading-none font-semibold text-[#8FB5D4] shrink-0">房间号</span>
            <span
              data-room-code-value
              className="font-mono text-[12px] leading-none font-bold tracking-[0.14em] text-[#7CE6FC]"
            >
              {roomCode}
            </span>
          </div>
          <button
            type="button"
            onClick={onCopyCode}
            data-room-header-code-btn
            title="复制 6 位房间号"
            className="inline-flex items-center gap-1 h-[22px] px-2 rounded-[4px] bg-[#0E263D] border border-[#00B4D8]/80 text-[10.2px] leading-none font-semibold text-[#7CE6FC] hover:border-[#38C8E8] hover:text-white whitespace-nowrap cursor-pointer transition-colors shrink-0"
          >
            {copiedKey === 'code' ? <Check className="w-3 h-3 text-[#36D97C]" /> : <Copy className="w-3 h-3" />}
            <span>{copiedKey === 'code' ? '已复制' : '复制'}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function RoomMigrationBanner({ migration }: { migration: HostMigrationStatus }) {
  if (!migration.isMigrated) return null;
  return (
    <div className="mb-2 px-2.5 py-1.5 rounded-md bg-[#3B2613]/90 border border-[#F4A261]/70 flex items-start gap-2 text-[10.6px] text-[#FFE0B5] shrink-0">
      <AlertTriangle className="w-3.5 h-3.5 text-[#F4A261] shrink-0 mt-0.5" />
      <div className="space-y-0.5 min-w-0">
        <div className="font-semibold">代理房主已接管：{migration.actingHostName ?? '选举中'}</div>
        <div className="text-[10px] text-[#F4C461]/90">原房主 {migration.originalHostName ?? '未知'} 离线，重连后自动恢复。</div>
      </div>
    </div>
  );
}

export function formatMeshStatusOneLine(summary: RoomTopologyModel['summary']): string {
  const transitCount = summary.multiHopCount + summary.relayCount;
  const base =
    transitCount > 0
      ? `${summary.directCount} 直连 · ${transitCount} 中转`
      : summary.unreachableCount > 0
        ? '部分受限'
        : '全直连组网';
  return summary.avgRttMs !== null ? `${base} · 均 ${summary.avgRttMs}ms` : base;
}

export function RoomMeshStatusCard({
  summary,
  topologyOpen,
  onToggleTopology,
}: {
  summary: RoomTopologyModel['summary'];
  topologyOpen: boolean;
  onToggleTopology: () => void;
}) {
  const statusText = formatMeshStatusOneLine(summary);
  const transitCount = summary.multiHopCount + summary.relayCount;
  const statusColor =
    summary.unreachableCount > 0
      ? '#FCA5A5'
      : transitCount > 0
        ? '#F4C461'
        : '#7CE6FC';

  return (
    <div
      className="px-2.5 py-1.5 rounded-md bg-[#0B1422]/90 border border-[#2C415C] flex items-center justify-between gap-2 flex-nowrap"
      data-mesh-status-card
    >
      <div className="flex items-center gap-1.5 min-w-0 flex-nowrap">
        <Network className="w-3.5 h-3.5 text-[#00D4FF] shrink-0" />
        <span className="text-[11px] font-bold text-[#EEF5FC] shrink-0 whitespace-nowrap">组网拓扑</span>
        <span className="text-[#4B6684] shrink-0">·</span>
        <span
          data-mesh-status-line
          className="text-[10.5px] font-mono font-semibold truncate"
          style={{ color: statusColor }}
        >
          {statusText}
        </span>
      </div>
      <button
        type="button"
        onClick={onToggleTopology}
        data-toggle-topology-btn
        className={`px-2 py-1 rounded-[4px] text-[10.5px] font-bold border transition-colors cursor-pointer shrink-0 whitespace-nowrap ${
          topologyOpen
            ? 'border-[#38BDF8] bg-[rgba(0,180,216,0.22)] text-white'
            : 'border-[#00B4D8]/75 bg-[#0E2236] text-[#7CE6FC] hover:border-[#38C8E8] hover:text-white'
        }`}
      >
        {topologyOpen ? '收起拓扑图' : '拓扑图'}
      </button>
    </div>
  );
}
