import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildSensorToggleToast } from '@/app/sensorToggleFeedback';
import type { SensorSerialNodeInfo, SensorsBridgeStatus } from '@/contracts';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore } from '@/store';
import type {
  SensorPendingAction,
  SensorPendingTransitions,
  SensorPeripheralKey,
  ToastKind,
} from '@/store/types';
import { DesktopClientHoverTip } from '@/ui/common/DesktopClientHoverTip';
import { TacticalToggleSwitch } from './arenaTheme';

export interface AlgorithmPeripheralsSectionProps {
  sensorsStatus: SensorsBridgeStatus;
  pendingTransitions?: SensorPendingTransitions;
  unlocked: boolean;
  profileId?: string;
  showWslRow?: boolean;
  refreshingWslDistros?: boolean;
  onConfigure: (
    patch: Partial<SensorsBridgeStatus>,
  ) => Promise<SensorsBridgeStatus | null | void> | void;
  onRefreshWslDistros?: () => void;
  onWakeupDesktop?: () => void;
  onDownloadDesktop?: () => void;
  onCopyNotice?: (copiedText: string) => void;
  onNotifyToast?: (
    kind: ToastKind,
    message: string,
    durationMs?: number,
    dedupeKey?: string,
  ) => void;
  cameraMountCommand?: string;
  serialMountCommand?: string;
  serialDialoutHint?: string;
  serialError?: string | null;
  className?: string;
}

const CAMERA_RESOLUTION_PRESETS: ReadonlyArray<{ width: number; height: number; label: string }> = [
  { width: 1440, height: 1080, label: '1440 × 1080' },
  { width: 1280, height: 1024, label: '1280 × 1024' },
  { width: 1280, height: 720, label: '1280 × 720' },
  { width: 640, height: 480, label: '640 × 480' },
];

const WSL_DISTRO_TOOLTIP =
  '选择目标 WSL2 发行版。挂载后同一 WSL2 内核下的 Docker 容器可通过 --device 或 --network=host 访问外设。';

const DEFAULT_HIK_VID_PID = '2bdf:0001';
const DEFAULT_HIK_MODEL = 'MV-CS016-10UC';
const DEFAULT_HIK_SERIAL = 'DA0000001';
const DEFAULT_UVC_DEVICE_NAME = 'USB Camera';
const DEFAULT_UVC_VID_PID = '0c45:6366';
const DEFAULT_SERIAL_VID_PID = '0483:5740';
const DEFAULT_SERIAL_DEVICE_NAME = 'STM32 Virtual ComPort';
const DEFAULT_LIDAR_SOURCE_IP = '192.168.1.12';
const DEFAULT_EXPOSURE_MS = 2.0;
const DEFAULT_GAIN_DB = 0.0;
const DEFAULT_TARGET_FPS = 60;

const VID_PID_RE = /^[0-9a-fA-F]{4}:[0-9a-fA-F]{4}$/;
const LINUX_SYMLINK_RE = /^\/dev\/[A-Za-z0-9._-]+$/;
const IPV4_RE =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function formatBytesPerSec(bytesPerSec: number): string {
  const safe = Number.isFinite(bytesPerSec) && bytesPerSec > 0 ? bytesPerSec : 0;
  if (safe >= 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(1)} MB/s`;
  if (safe >= 1024) return `${(safe / 1024).toFixed(1)} KB/s`;
  return `${Math.round(safe)} B/s`;
}

function formatNumberDraft(value: number, maxDecimals: number): string {
  if (!Number.isFinite(value)) return '0';
  return Number(value.toFixed(maxDecimals)).toString();
}

/**
 * Resolves the clean integer configured target FPS (`10..240`), preferring authoritative
 * `cameraLiveSettings.frameRate` so measured fractional capture FPS (e.g. `6.07`) never
 * pollutes the `目标帧率 (FPS)` input field.
 */
export function resolveTargetCameraFps(sensorsStatus: SensorsBridgeStatus): number {
  const liveRate = sensorsStatus.cameraLiveSettings?.frameRate;
  const raw =
    liveRate !== undefined && Number.isFinite(liveRate) && liveRate > 0
      ? liveRate
      : sensorsStatus.cameraFps;
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TARGET_FPS;
  return Math.max(10, Math.min(240, Math.round(raw)));
}

export function formatSerialBoardLabel(boardName: string, peripheralName?: string): string {
  const localizeBoardToken = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const normalized = trimmed.toLowerCase();
    if (
      normalized === 'up' ||
      normalized === 'upper' ||
      normalized === 'upper board' ||
      normalized === 'gimbal' ||
      normalized === 'gimbal board' ||
      normalized === 'turret' ||
      normalized === 'turret board'
    ) {
      return '上板';
    }
    if (
      normalized === 'down' ||
      normalized === 'lower' ||
      normalized === 'lower board' ||
      normalized === 'chassis' ||
      normalized === 'chassis board' ||
      normalized === 'base' ||
      normalized === 'base board'
    ) {
      return '下板';
    }
    if (normalized === 'main' || normalized === 'main board') {
      return '主控板';
    }
    return trimmed.replace(
      /^(up|upper|gimbal|turret|down|lower|chassis|base|main)\b/i,
      (tok) => {
        const k = tok.toLowerCase();
        if (k === 'up' || k === 'upper' || k === 'gimbal' || k === 'turret') return '上板';
        if (k === 'down' || k === 'lower' || k === 'chassis' || k === 'base') return '下板';
        return '主控板';
      },
    );
  };

  const localizedBoard = localizeBoardToken(boardName || '');
  const localizedPeripheral = (peripheralName || '').trim()
    ? localizeBoardToken(peripheralName || '')
    : '';
  if (localizedBoard && localizedPeripheral) {
    return `${localizedBoard} ${localizedPeripheral}`;
  }
  return localizedBoard || localizedPeripheral;
}

function isWindowsHost(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
  return /win/i.test(platform);
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

const INPUT_CLASS =
  'w-full min-w-0 h-[24px] px-2 rounded-[3px] bg-[#142338] border border-[#385371] text-[11px] text-[#DCE8F5] placeholder:text-[#6E86A3] focus:outline-none focus:border-[#00D4FF] disabled:opacity-50 disabled:cursor-not-allowed';

const READONLY_INPUT_CLASS =
  'w-full min-w-0 h-[24px] px-2 rounded-[3px] bg-[#101B29] border border-[#26384E] text-[11px] font-mono text-[#9BB4CE] focus:outline-none cursor-default';

const SELECT_CLASS =
  'w-full min-w-0 h-[24px] px-1.5 rounded-[3px] bg-[#142338] border border-[#385371] text-[11px] text-[#DCE8F5] focus:outline-none focus:border-[#00D4FF] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed';

const COPY_CHIP_CLASS =
  'h-[20px] px-1.5 inline-flex items-center rounded-[3px] bg-[#16273B] border border-[#2C4766] hover:bg-[#1E3650] hover:border-[#4E83B5] text-[10.5px] font-mono text-[#9ED7F5] hover:text-[#D8F2FF] cursor-pointer truncate max-w-full transition-colors';

const ADV_TOGGLE_CLASS =
  'inline-flex items-center py-0.5 text-[10.5px] text-[#8CBCE0] hover:text-[#BEE7FF] cursor-pointer transition-colors';

const CARD_CLASS =
  'bg-[#070C15]/85 border border-[#2C425E] rounded-[4px] px-2.5 py-2 space-y-2';

const ADV_PANEL_CLASS =
  'bg-[#050910]/70 border border-[#24374F] rounded-[3px] p-2 space-y-1.5';

interface SerialPortDraft {
  vendorProduct: string;
  deviceName: string;
  serialNumber: string;
  symlink: string;
}

const SERIAL_DRAFT_FIELDS = ['vendorProduct', 'deviceName', 'serialNumber', 'symlink'] as const;

interface ResolvedSerialPortEntry {
  key: string;
  boardName: string;
  peripheralName: string;
  node?: SensorSerialNodeInfo;
  serverDraft: SerialPortDraft;
}

/**
 * 1:1 native SimMaster `SensorPanel` ("算法外设"):
 * - WSL distro row (Windows / when distros are present)
 * - Card 1: USB 串口 (CDC-ACM)
 * - Card 2: 工业相机 (UVC / 海康 USB3 Vision)
 * - Card 3: MID-360 雷达
 * Each card collapses cleanly when OFF, holds per-card pending transition state (`挂载中…` / `卸载中…`)
 * to eliminate switch flicker during async WSL2 operations, and pure-web sessions gate the entire
 * section behind `DesktopClientHoverTip` with all switches disabled.
 */
export function AlgorithmPeripheralsSection({
  sensorsStatus,
  pendingTransitions,
  unlocked,
  showWslRow,
  refreshingWslDistros = false,
  onConfigure,
  onRefreshWslDistros,
  onWakeupDesktop,
  onDownloadDesktop,
  onCopyNotice,
  onNotifyToast,
  cameraMountCommand,
  serialMountCommand,
  serialError,
  className = '',
}: AlgorithmPeripheralsSectionProps) {
  const { t } = useI18n();
  const [cameraAdvOpen, setCameraAdvOpen] = useState(false);
  const [serialAdvOpen, setSerialAdvOpen] = useState(false);
  const [serialAdvOpenMap, setSerialAdvOpenMap] = useState<Record<string, boolean>>({});
  const [lidarAdvOpen, setLidarAdvOpen] = useState(false);
  const [customSizeExplicit, setCustomSizeExplicit] = useState(false);

  const [localPending, setLocalPending] = useState<SensorPendingTransitions>({});
  const pendingSeqRef = useRef<Record<SensorPeripheralKey, number>>({
    serial: 0,
    camera: 0,
    mid360: 0,
  });
  const mountedRef = useRef(true);

  const [noticeText, setNoticeText] = useState<string | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resolvedTargetFps = resolveTargetCameraFps(sensorsStatus);

  // Camera numeric & identity drafts
  const [customWidthDraft, setCustomWidthDraft] = useState(String(sensorsStatus.cameraWidth));
  const [customHeightDraft, setCustomHeightDraft] = useState(String(sensorsStatus.cameraHeight));
  const [targetFpsDraft, setTargetFpsDraft] = useState(String(resolvedTargetFps));
  const [exposureMsDraft, setExposureMsDraft] = useState(
    formatNumberDraft(sensorsStatus.cameraExposureMs ?? DEFAULT_EXPOSURE_MS, 3),
  );
  const [gainDbDraft, setGainDbDraft] = useState(
    formatNumberDraft(sensorsStatus.cameraGainDb ?? DEFAULT_GAIN_DB, 2),
  );

  const [hikModelDraft, setHikModelDraft] = useState(
    sensorsStatus.cameraModelName ?? DEFAULT_HIK_MODEL,
  );
  const [hikSerialDraft, setHikSerialDraft] = useState(
    sensorsStatus.cameraSerialNumber ?? DEFAULT_HIK_SERIAL,
  );
  const [hikCustomNameDraft, setHikCustomNameDraft] = useState(
    sensorsStatus.cameraCustomName ?? '',
  );

  const [uvcDeviceNameDraft, setUvcDeviceNameDraft] = useState(
    sensorsStatus.cameraDeviceName ?? DEFAULT_UVC_DEVICE_NAME,
  );
  const [uvcVidPidDraft, setUvcVidPidDraft] = useState(
    sensorsStatus.cameraVendorProduct ?? DEFAULT_UVC_VID_PID,
  );
  const [uvcSerialDraft, setUvcSerialDraft] = useState(sensorsStatus.cameraSerialNumber ?? '');
  const [uvcSymlinkDraft, setUvcSymlinkDraft] = useState(sensorsStatus.cameraSymlink ?? '');

  // Serial advanced identity drafts (legacy fallback + per-CDC port map)
  const [serialVidPidDraft, setSerialVidPidDraft] = useState(
    sensorsStatus.serialVendorProduct ?? '',
  );
  const [serialDeviceNameDraft, setSerialDeviceNameDraft] = useState(
    sensorsStatus.serialDeviceName ?? '',
  );
  const [serialNumberDraft, setSerialNumberDraft] = useState(
    sensorsStatus.serialSerialNumber ?? '',
  );
  const [serialSymlinkDraft, setSerialSymlinkDraft] = useState(sensorsStatus.serialSymlink ?? '');

  const serialPortEntries = useMemo<ResolvedSerialPortEntry[]>(() => {
    const nodes = sensorsStatus.serialNodes ?? [];
    const ports = sensorsStatus.serialPorts ?? [];
    const configs = sensorsStatus.serialConfigs ?? {};
    const portByKey = new Map(ports.map((port) => [port.key, port]));

    if (nodes.length > 0) {
      return nodes.map((node) => {
        const key = node.key?.trim() || `${node.boardName}:${node.peripheralName}`;
        const portMeta = portByKey.get(key);
        const savedCfg = configs[key];
        return {
          key,
          boardName: node.boardName,
          peripheralName: node.peripheralName,
          node,
          serverDraft: {
            vendorProduct:
              node.vendorProduct ??
              portMeta?.vendorProduct ??
              savedCfg?.vendorProduct ??
              sensorsStatus.serialVendorProduct ??
              '',
            deviceName:
              node.deviceName ??
              portMeta?.deviceName ??
              savedCfg?.deviceName ??
              sensorsStatus.serialDeviceName ??
              '',
            serialNumber:
              node.serialNumber ??
              portMeta?.serialNumber ??
              savedCfg?.serialNumber ??
              sensorsStatus.serialSerialNumber ??
              '',
            symlink:
              node.symlink ??
              portMeta?.symlink ??
              savedCfg?.symlink ??
              (nodes.length === 1 ? (sensorsStatus.serialSymlink ?? '') : ''),
          },
        };
      });
    }

    if (ports.length > 0) {
      return ports.map((port) => {
        const savedCfg = configs[port.key];
        return {
          key: port.key,
          boardName: port.boardName,
          peripheralName: port.peripheralName,
          serverDraft: {
            vendorProduct:
              port.vendorProduct ??
              savedCfg?.vendorProduct ??
              sensorsStatus.serialVendorProduct ??
              '',
            deviceName:
              port.deviceName ??
              savedCfg?.deviceName ??
              sensorsStatus.serialDeviceName ??
              '',
            serialNumber:
              port.serialNumber ??
              savedCfg?.serialNumber ??
              sensorsStatus.serialSerialNumber ??
              '',
            symlink:
              port.symlink ??
              savedCfg?.symlink ??
              (ports.length === 1 ? (sensorsStatus.serialSymlink ?? '') : ''),
          },
        };
      });
    }

    return [];
  }, [
    sensorsStatus.serialNodes,
    sensorsStatus.serialPorts,
    sensorsStatus.serialConfigs,
    sensorsStatus.serialVendorProduct,
    sensorsStatus.serialDeviceName,
    sensorsStatus.serialSerialNumber,
    sensorsStatus.serialSymlink,
  ]);

  const [serialPortDrafts, setSerialPortDrafts] = useState<Record<string, SerialPortDraft>>(() => {
    const initial: Record<string, SerialPortDraft> = {};
    for (const entry of serialPortEntries) {
      initial[entry.key] = entry.serverDraft;
    }
    return initial;
  });
  const prevServerSerialDraftsRef = useRef<Record<string, SerialPortDraft>>({});

  // Lidar advanced drafts
  const [lidarTargetHostDraft, setLidarTargetHostDraft] = useState(
    sensorsStatus.mid360TargetHost ?? '',
  );
  const [lidarNoiseDraft, setLidarNoiseDraft] = useState(
    formatNumberDraft(sensorsStatus.lidarNoiseMm ?? 0, 1),
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sync drafts when props update externally
  useEffect(() => {
    setCustomWidthDraft(String(sensorsStatus.cameraWidth));
  }, [sensorsStatus.cameraWidth]);

  useEffect(() => {
    setCustomHeightDraft(String(sensorsStatus.cameraHeight));
  }, [sensorsStatus.cameraHeight]);

  useEffect(() => {
    setTargetFpsDraft(String(resolvedTargetFps));
  }, [resolvedTargetFps]);

  useEffect(() => {
    setExposureMsDraft(formatNumberDraft(sensorsStatus.cameraExposureMs ?? DEFAULT_EXPOSURE_MS, 3));
  }, [sensorsStatus.cameraExposureMs]);

  useEffect(() => {
    setGainDbDraft(formatNumberDraft(sensorsStatus.cameraGainDb ?? DEFAULT_GAIN_DB, 2));
  }, [sensorsStatus.cameraGainDb]);

  useEffect(() => {
    setHikModelDraft(sensorsStatus.cameraModelName ?? DEFAULT_HIK_MODEL);
  }, [sensorsStatus.cameraModelName]);

  useEffect(() => {
    setHikSerialDraft(sensorsStatus.cameraSerialNumber ?? DEFAULT_HIK_SERIAL);
    setUvcSerialDraft(sensorsStatus.cameraSerialNumber ?? '');
  }, [sensorsStatus.cameraSerialNumber]);

  useEffect(() => {
    setHikCustomNameDraft(sensorsStatus.cameraCustomName ?? '');
  }, [sensorsStatus.cameraCustomName]);

  useEffect(() => {
    setUvcDeviceNameDraft(sensorsStatus.cameraDeviceName ?? DEFAULT_UVC_DEVICE_NAME);
  }, [sensorsStatus.cameraDeviceName]);

  useEffect(() => {
    setUvcVidPidDraft(sensorsStatus.cameraVendorProduct ?? DEFAULT_UVC_VID_PID);
  }, [sensorsStatus.cameraVendorProduct]);

  useEffect(() => {
    setUvcSymlinkDraft(sensorsStatus.cameraSymlink ?? '');
  }, [sensorsStatus.cameraSymlink]);

  useEffect(() => {
    setSerialVidPidDraft(sensorsStatus.serialVendorProduct ?? '');
  }, [sensorsStatus.serialVendorProduct]);

  useEffect(() => {
    setSerialDeviceNameDraft(sensorsStatus.serialDeviceName ?? '');
  }, [sensorsStatus.serialDeviceName]);

  useEffect(() => {
    setSerialNumberDraft(sensorsStatus.serialSerialNumber ?? '');
  }, [sensorsStatus.serialSerialNumber]);

  useEffect(() => {
    setSerialSymlinkDraft(sensorsStatus.serialSymlink ?? '');
  }, [sensorsStatus.serialSymlink]);

  // Sync per-CDC drafts per field only when that exact server field changed, so live TX/RX ticks
  // and async replies from a previous field blur never clobber in-progress edits in sibling fields.
  useEffect(() => {
    const prevServer = prevServerSerialDraftsRef.current;
    const nextServer: Record<string, SerialPortDraft> = {};
    for (const entry of serialPortEntries) {
      nextServer[entry.key] = entry.serverDraft;
    }
    prevServerSerialDraftsRef.current = nextServer;
    setSerialPortDrafts((prev) => {
      let mutated = false;
      const next = { ...prev };
      for (const entry of serialPortEntries) {
        const oldSrv = prevServer[entry.key];
        const newSrv = entry.serverDraft;
        const cur = prev[entry.key];
        if (!cur || !oldSrv) {
          next[entry.key] = newSrv;
          mutated = true;
          continue;
        }
        const updated = { ...cur };
        let fieldChanged = false;
        for (const field of SERIAL_DRAFT_FIELDS) {
          if (oldSrv[field] !== newSrv[field]) {
            updated[field] = newSrv[field];
            fieldChanged = true;
          }
        }
        if (fieldChanged) {
          next[entry.key] = updated;
          mutated = true;
        }
      }
      return mutated ? next : prev;
    });
  }, [serialPortEntries]);

  useEffect(() => {
    setLidarTargetHostDraft(sensorsStatus.mid360TargetHost ?? '');
  }, [sensorsStatus.mid360TargetHost]);

  useEffect(() => {
    setLidarNoiseDraft(formatNumberDraft(sensorsStatus.lidarNoiseMm ?? 0, 1));
  }, [sensorsStatus.lidarNoiseMm]);

  const showNotice = useCallback((message: string) => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
    }
    setNoticeText(message);
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      setNoticeText(null);
    }, 2500);
  }, []);

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
    },
    [],
  );

  const emitToast = useCallback(
    (kind: ToastKind, message: string, durationMs?: number, dedupeKey?: string) => {
      if (onNotifyToast) {
        onNotifyToast(kind, message, durationMs, dedupeKey);
        return;
      }
      useAppStore.getState().pushToast(kind, message, durationMs, dedupeKey);
    },
    [onNotifyToast],
  );

  const serialPending: SensorPendingAction | null =
    localPending.serial ?? pendingTransitions?.serial ?? null;
  const cameraPending: SensorPendingAction | null =
    localPending.camera ?? pendingTransitions?.camera ?? null;
  const lidarPending: SensorPendingAction | null =
    localPending.mid360 ?? pendingTransitions?.mid360 ?? null;

  const clearLocalPending = useCallback((key: SensorPeripheralKey, seq: number) => {
    if (!mountedRef.current || pendingSeqRef.current[key] !== seq) return;
    setLocalPending((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const handlePeripheralToggle = useCallback(
    (
      key: SensorPeripheralKey,
      patch: Partial<SensorsBridgeStatus>,
      nextChecked: boolean,
    ) => {
      if (!unlocked) return;
      const activePending =
        key === 'serial' ? serialPending : key === 'camera' ? cameraPending : lidarPending;
      if (activePending !== null) return;

      const action: SensorPendingAction = nextChecked ? 'mounting' : 'unmounting';
      let result: Promise<SensorsBridgeStatus | null | void> | void;
      try {
        result = onConfigure(patch);
      } catch (err) {
        const toast = buildSensorToggleToast(key, nextChecked, null, err, t);
        emitToast(toast.kind, toast.message, toast.durationMs, toast.dedupeKey);
        return;
      }

      if (!isPromiseLike<SensorsBridgeStatus | null | void>(result)) {
        return;
      }

      const seq = ++pendingSeqRef.current[key];
      setLocalPending((prev) => ({ ...prev, [key]: action }));

      void Promise.resolve(result).then(
        (settled) => {
          clearLocalPending(key, seq);
          if (pendingSeqRef.current[key] !== seq) return;
          const settledStatus =
            settled && typeof settled === 'object'
              ? (settled as SensorsBridgeStatus)
              : useAppStore.getState().sensorsStatus;
          const toast = buildSensorToggleToast(key, nextChecked, settledStatus, null, t);
          emitToast(toast.kind, toast.message, toast.durationMs, toast.dedupeKey);
        },
        (err: unknown) => {
          clearLocalPending(key, seq);
          if (pendingSeqRef.current[key] !== seq) return;
          const toast = buildSensorToggleToast(key, nextChecked, null, err, t);
          emitToast(toast.kind, toast.message, toast.durationMs, toast.dedupeKey);
        },
      );
    },
    [
      unlocked,
      serialPending,
      cameraPending,
      lidarPending,
      onConfigure,
      clearLocalPending,
      emitToast,
      t,
    ],
  );

  const handleCopy = useCallback(
    async (value: string) => {
      const trimmed = value.trim();
      if (!trimmed) return;
      try {
        await navigator.clipboard.writeText(trimmed);
        onCopyNotice?.(trimmed);
      } catch {
        showNotice('复制失败，请重试');
      }
    },
    [onCopyNotice, showNotice],
  );

  const handleCommitOnEnter = (commit: () => void) => (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
    }
  };

  // Camera commit handlers
  const commitCustomResolution = () => {
    const w = Number.parseInt(customWidthDraft.trim(), 10);
    const h = Number.parseInt(customHeightDraft.trim(), 10);
    if (
      Number.isFinite(w) &&
      Number.isFinite(h) &&
      w >= 64 &&
      w <= 1440 &&
      h >= 64 &&
      h <= 1080 &&
      w % 2 === 0 &&
      h % 2 === 0
    ) {
      onConfigure({ cameraWidth: w, cameraHeight: h });
      return;
    }
    showNotice('分辨率范围 64–1440 × 64–1080（偶数）');
    setCustomWidthDraft(String(sensorsStatus.cameraWidth));
    setCustomHeightDraft(String(sensorsStatus.cameraHeight));
  };

  const commitTargetFps = () => {
    const v = Number(targetFpsDraft.trim());
    if (Number.isFinite(v) && v >= 10 && v <= 240) {
      const rounded = Math.round(v);
      setTargetFpsDraft(String(rounded));
      onConfigure({ cameraFps: rounded });
      return;
    }
    showNotice('帧率 10–240，曝光 0.01–1000 ms，增益 0–48 dB');
    setTargetFpsDraft(String(resolvedTargetFps));
  };

  const commitExposureMs = () => {
    const v = Number(exposureMsDraft.trim());
    if (Number.isFinite(v) && v >= 0.01 && v <= 1000) {
      onConfigure({ cameraExposureMs: v });
      return;
    }
    showNotice('帧率 10–240，曝光 0.01–1000 ms，增益 0–48 dB');
    setExposureMsDraft(formatNumberDraft(sensorsStatus.cameraExposureMs ?? DEFAULT_EXPOSURE_MS, 3));
  };

  const commitGainDb = () => {
    const v = Number(gainDbDraft.trim());
    if (Number.isFinite(v) && v >= 0 && v <= 48) {
      onConfigure({ cameraGainDb: v });
      return;
    }
    showNotice('帧率 10–240，曝光 0.01–1000 ms，增益 0–48 dB');
    setGainDbDraft(formatNumberDraft(sensorsStatus.cameraGainDb ?? DEFAULT_GAIN_DB, 2));
  };

  const commitHikAdvanced = () => {
    onConfigure({
      cameraModelName: hikModelDraft.trim() || DEFAULT_HIK_MODEL,
      cameraSerialNumber: hikSerialDraft.trim() || DEFAULT_HIK_SERIAL,
      cameraCustomName: hikCustomNameDraft.trim(),
    });
  };

  const commitUvcAdvanced = () => {
    const vidPid = uvcVidPidDraft.trim();
    if (vidPid && !VID_PID_RE.test(vidPid)) {
      showNotice('VID:PID 格式需为 4 位十六进制，如 0c45:6366');
      setUvcVidPidDraft(sensorsStatus.cameraVendorProduct ?? DEFAULT_UVC_VID_PID);
      return;
    }
    const symlink = uvcSymlinkDraft.trim();
    if (symlink && !LINUX_SYMLINK_RE.test(symlink)) {
      showNotice('软链路径仅支持 /dev/ 下的字母、数字、点、横线或下划线');
      setUvcSymlinkDraft(sensorsStatus.cameraSymlink ?? '');
      return;
    }
    onConfigure({
      cameraDeviceName: uvcDeviceNameDraft.trim() || DEFAULT_UVC_DEVICE_NAME,
      cameraVendorProduct: vidPid.toLowerCase() || DEFAULT_UVC_VID_PID,
      cameraSerialNumber: uvcSerialDraft.trim(),
      cameraSymlink: symlink,
    });
  };

  const updateSerialPortDraft = (
    portKey: string,
    fallback: SerialPortDraft,
    field: keyof SerialPortDraft,
    value: string,
  ) => {
    setSerialPortDrafts((prev) => ({
      ...prev,
      [portKey]: {
        ...(prev[portKey] ?? fallback),
        [field]: value,
      },
    }));
  };

  const commitSerialPortAdvanced = (portKey: string, serverFallback: SerialPortDraft) => {
    const draft = serialPortDrafts[portKey] ?? serverFallback;
    const patch: Partial<SerialPortDraft> = {};

    const vidPid = draft.vendorProduct.trim();
    if (vidPid.toLowerCase() !== serverFallback.vendorProduct.trim().toLowerCase()) {
      if (vidPid && !VID_PID_RE.test(vidPid)) {
        showNotice('VID:PID 格式需为 4 位十六进制，如 0483:5740');
        setSerialPortDrafts((prev) => ({
          ...prev,
          [portKey]: { ...(prev[portKey] ?? serverFallback), vendorProduct: serverFallback.vendorProduct },
        }));
        return;
      }
      patch.vendorProduct = vidPid.toLowerCase();
    }

    const deviceName = draft.deviceName.trim();
    if (deviceName !== serverFallback.deviceName.trim()) {
      patch.deviceName = deviceName;
    }

    const serialNumber = draft.serialNumber.trim();
    if (serialNumber !== serverFallback.serialNumber.trim()) {
      patch.serialNumber = serialNumber;
    }

    const symlink = draft.symlink.trim();
    if (symlink !== serverFallback.symlink.trim()) {
      if (symlink && !LINUX_SYMLINK_RE.test(symlink)) {
        showNotice('软链路径仅支持 /dev/ 下的字母、数字、点、横线或下划线');
        setSerialPortDrafts((prev) => ({
          ...prev,
          [portKey]: { ...(prev[portKey] ?? serverFallback), symlink: serverFallback.symlink },
        }));
        return;
      }
      if (symlink) {
        const duplicate = serialPortEntries.some((entry) => {
          if (entry.key === portKey) return false;
          const otherLink = (serialPortDrafts[entry.key]?.symlink ?? entry.serverDraft.symlink).trim();
          return otherLink === symlink;
        });
        if (duplicate) {
          showNotice('多个 USB 串口不能使用相同的 Linux 固定软链');
          setSerialPortDrafts((prev) => ({
            ...prev,
            [portKey]: { ...(prev[portKey] ?? serverFallback), symlink: serverFallback.symlink },
          }));
          return;
        }
      }
      patch.symlink = symlink;
    }

    if (Object.keys(patch).length === 0) return;
    onConfigure({
      serialConfigs: {
        [portKey]: patch,
      },
    });
  };

  const commitSerialAdvanced = () => {
    const vidPid = serialVidPidDraft.trim();
    if (vidPid && !VID_PID_RE.test(vidPid)) {
      showNotice('VID:PID 格式需为 4 位十六进制，如 0483:5740');
      setSerialVidPidDraft(sensorsStatus.serialVendorProduct ?? '');
      return;
    }
    const symlink = serialSymlinkDraft.trim();
    if (symlink && !LINUX_SYMLINK_RE.test(symlink)) {
      showNotice('软链路径仅支持 /dev/ 下的字母、数字、点、横线或下划线');
      setSerialSymlinkDraft(sensorsStatus.serialSymlink ?? '');
      return;
    }
    onConfigure({
      serialVendorProduct: vidPid.toLowerCase(),
      serialDeviceName: serialDeviceNameDraft.trim(),
      serialSerialNumber: serialNumberDraft.trim(),
      serialSymlink: symlink,
    });
  };

  const commitLidarTargetHost = () => {
    const host = lidarTargetHostDraft.trim();
    if (host && !IPV4_RE.test(host)) {
      showNotice('请输入可达的 IPv4 地址，留空自动探测');
      setLidarTargetHostDraft(sensorsStatus.mid360TargetHost ?? '');
      return;
    }
    onConfigure({ mid360TargetHost: host });
  };

  const commitLidarNoise = () => {
    const v = Number(lidarNoiseDraft.trim());
    if (Number.isFinite(v) && v >= 0 && v <= 50) {
      onConfigure({ lidarNoiseMm: v });
      return;
    }
    showNotice('测距噪声范围 0–50 mm');
    setLidarNoiseDraft(formatNumberDraft(sensorsStatus.lidarNoiseMm ?? 0, 1));
  };

  const renderPendingBadge = (key: SensorPeripheralKey, action: SensorPendingAction) => (
    <span
      className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#F4C461] whitespace-nowrap"
      data-sensor-pending-badge={key}
      data-sensor-pending-action={action}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-[#F4C461] animate-pulse shrink-0" />
      <span>{action === 'mounting' ? t('web.sensors.mounting') : t('web.sensors.unmounting')}</span>
    </span>
  );

  // Derived states (pending transition holds the target visual toggle state and ignores stale intermediate pushes)
  const resolvedShowWslRow =
    showWslRow ?? (isWindowsHost() || sensorsStatus.availableWslDistros.length > 0);
  const wslDistros = sensorsStatus.availableWslDistros;

  const serialOn =
    unlocked &&
    (serialPending === 'mounting'
      ? true
      : serialPending === 'unmounting'
        ? false
        : Boolean(sensorsStatus.cdcSerialEnabled ?? sensorsStatus.cdcSerialAttached));
  const cameraOn =
    unlocked &&
    (cameraPending === 'mounting'
      ? true
      : cameraPending === 'unmounting'
        ? false
        : Boolean(sensorsStatus.enabled));
  const lidarOn =
    unlocked &&
    (lidarPending === 'mounting'
      ? true
      : lidarPending === 'unmounting'
        ? false
        : Boolean(sensorsStatus.mid360UdpEnabled));

  const isHikMode = sensorsStatus.cameraMode === 'hikvision-u3v';
  const matchedPreset = CAMERA_RESOLUTION_PRESETS.find(
    (p) => p.width === sensorsStatus.cameraWidth && p.height === sensorsStatus.cameraHeight,
  );
  const isCustomSize = customSizeExplicit || !matchedPreset;
  const resolutionSelectValue = isCustomSize
    ? 'custom'
    : `${matchedPreset.width}x${matchedPreset.height}`;

  const isCapturing = sensorsStatus.cameraLiveSettings?.streaming === true;
  const isCameraMounted =
    (sensorsStatus.cameraNodes?.length ?? 0) > 0 ||
    (sensorsStatus.cameraNodes === undefined &&
      sensorsStatus.usbipListening &&
      !sensorsStatus.lastError);
  const cameraStateText = isCapturing ? '正在采集' : isCameraMounted ? '已挂载' : '等待挂载';
  const cameraStateColor = isCapturing || isCameraMounted ? '#36D97C' : '#B4C6DA';

  const cameraNodeChips: string[] =
    sensorsStatus.cameraNodes && sensorsStatus.cameraNodes.length > 0
      ? sensorsStatus.cameraNodes
      : isHikMode
        ? [DEFAULT_HIK_VID_PID]
        : sensorsStatus.cameraSymlink?.trim()
          ? [sensorsStatus.cameraSymlink.trim()]
          : [];

  const measuredFps = isCapturing && Number.isFinite(sensorsStatus.cameraMeasuredFps)
    ? Math.max(0, sensorsStatus.cameraMeasuredFps ?? 0) : 0;
  const delays = [
    ['图像', isCapturing ? sensorsStatus.cameraLatencyMs : null],
    ['IMU', serialOn ? sensorsStatus.imuLatencyMs : null],
    ['Δt', isCapturing && serialOn ? sensorsStatus.imageImuDeltaMs : null],
  ] as const;
  const resolvedMountCommand =
    cameraMountCommand ||
    `usbip attach --remote=127.0.0.1 --tcp-port=${sensorsStatus.usbipPort || 3240} --busid=1-1`;

  const serialNodes = sensorsStatus.serialNodes ?? [];
  const sensorsStatusExt = sensorsStatus as SensorsBridgeStatus & {
    serialError?: string | null;
  };
  const resolvedSerialError = (() => {
    const raw = (
      serialError ??
      sensorsStatusExt.serialError ??
      (!sensorsStatus.cdcSerialAttached ? sensorsStatus.lastError : null) ??
      ''
    ).trim();
    return raw ? localizeRuntimeError(raw, raw) : '';
  })();
  const serialBusIds = Array.from(
    new Set(
      serialNodes
        .map((n) => n.busId?.trim())
        .filter((b): b is string => Boolean(b)),
    ),
  );
  const resolvedSerialMountCommand =
    serialMountCommand ||
    (serialBusIds.length > 0 ? serialBusIds : ['1-2'])
      .map(
        (busId) =>
          `usbip attach --remote=127.0.0.1 --tcp-port=${sensorsStatus.usbipPort || 3240} --busid=${busId}`,
      )
      .join(' && ');

  const lidarIp = sensorsStatus.lidarSourceIp?.trim() || DEFAULT_LIDAR_SOURCE_IP;
  const lidarPointHz = Math.round(
    sensorsStatus.lidarPointHz ??
      (sensorsStatus.mid360PointsPerSec > 0
        ? Math.min(10, Math.max(1, Math.round(sensorsStatus.mid360PointsPerSec / 20000)))
        : 0),
  );
  const lidarImuHz = Math.round(sensorsStatus.lidarImuHz ?? 0);

  const sectionContent = (
    <section
      className={`w-full space-y-2 ${className}`}
      data-sim-sensors-section
      data-sensors-unlocked={unlocked ? 'true' : 'false'}
    >
      {/* Section Header */}
      <div className="text-[11.5px] font-semibold text-[#EEF4FC]">算法外设</div>

      {delays.some(([, value]) => Number.isFinite(value)) && (
        <div className="flex flex-wrap justify-between gap-1 text-[10.5px] tabular-nums text-[#B4C6DA]"
          title="采样至发送完成的平均延迟（近 1 秒），Δt = 图像 − IMU" data-sensor-latency>
          {delays.map(([label, value]) => typeof value === 'number' && Number.isFinite(value) && (
            <span key={label}>{label} <span className="text-[#7CE6FC]">{value.toFixed(1)} ms</span></span>
          ))}
        </div>
      )}

      {/* WSL Distro Row */}
      {resolvedShowWslRow && (
        <div
          className="grid grid-cols-[auto_1fr_auto] gap-2 items-center"
          title={WSL_DISTRO_TOOLTIP}
          data-wsl-distro-row
        >
          <span className="text-[11px] text-[#B4C6DA] whitespace-nowrap">WSL 发行版</span>
          <select
            aria-label="WSL 发行版"
            title={WSL_DISTRO_TOOLTIP}
            value={sensorsStatus.selectedWslDistro}
            disabled={!unlocked || refreshingWslDistros || wslDistros.length === 0}
            onChange={(e) => onConfigure({ selectedWslDistro: e.target.value })}
            className={SELECT_CLASS}
          >
            {wslDistros.length === 0 ? (
              <option value="">{refreshingWslDistros ? '探测中...' : '未检测到可用 WSL'}</option>
            ) : (
              wslDistros.map((distro) => (
                <option key={distro} value={distro}>
                  {distro}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            disabled={!unlocked || refreshingWslDistros}
            onClick={() => onRefreshWslDistros?.()}
            className="h-[24px] px-2.5 rounded-[3px] bg-[#142338] border border-[#385371] text-[11px] text-[#7CE6FC] hover:bg-[#1B2F4B] hover:border-[#4E83B5] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap transition-colors"
            data-wsl-refresh-btn
          >
            刷新
          </button>
        </div>
      )}

      {/* Card 1: USB 串口 */}
      <div className={CARD_CLASS} data-sensor-card="serial">
        <TacticalToggleSwitch
          compact
          title="USB 串口"
          checked={serialOn}
          disabled={!unlocked || serialPending !== null}
          onChange={(cdcSerialEnabled) =>
            handlePeripheralToggle('serial', { cdcSerialEnabled }, cdcSerialEnabled)
          }
        />

        {serialPending === 'unmounting' && (
          <div className="min-h-[20px] flex items-center" data-sensor-pending-row="serial">
            {renderPendingBadge('serial', 'unmounting')}
          </div>
        )}

        {serialOn && (
          <div className="space-y-1.5" data-sensor-serial-body>
            {serialPending === 'mounting' ? (
              <div className="min-h-[22px] flex items-center" data-sensor-pending-row="serial">
                {renderPendingBadge('serial', 'mounting')}
              </div>
            ) : serialPortEntries.length > 0 ? (
              <div className="space-y-1.5">
                {serialNodes.length === 0 && (
                  <div className="min-h-[22px] flex items-center">
                    <span
                      className="text-[11px]"
                      style={{ color: sensorsStatus.cdcSerialAttached ? '#36D97C' : '#B4C6DA' }}
                    >
                      {sensorsStatus.cdcSerialAttached ? '已挂载' : '等待挂载'}
                    </span>
                  </div>
                )}
                {serialPortEntries.map((entry, idx) => {
                  const isOpen = Boolean(serialAdvOpenMap[entry.key]);
                  const draft = serialPortDrafts[entry.key] ?? entry.serverDraft;
                  const node = entry.node;
                  const isMulti = serialPortEntries.length > 1;
                  return (
                    <div
                      key={`${entry.key}-${node?.devicePath ?? idx}`}
                      className={
                        isMulti && idx > 0
                          ? 'pt-1.5 border-t border-[#1E3148] space-y-1'
                          : 'space-y-1'
                      }
                      data-serial-port-item={entry.key}
                    >
                      <div className="flex items-center justify-between gap-2 min-h-[22px]">
                        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                          {node && (
                            <span
                              className={`text-[10.5px] text-[#36D97C] whitespace-nowrap ${
                                node.opened ? 'font-semibold' : ''
                              }`}
                            >
                              {node.opened ? '已打开' : '已挂载'}
                            </span>
                          )}
                          <span className="text-[11px] text-[#B4C6DA] truncate">
                            {formatSerialBoardLabel(entry.boardName, entry.peripheralName)}
                          </span>
                          {node?.devicePath && (
                            <button
                              type="button"
                              title="点击复制地址或设备路径"
                              onClick={() => void handleCopy(node.devicePath)}
                              className={COPY_CHIP_CLASS}
                            >
                              {node.devicePath}
                            </button>
                          )}
                        </div>
                        {node && (
                          <span className="shrink-0 font-mono text-[10.5px] font-semibold text-[#7CE6FC] tabular-nums whitespace-nowrap">
                            ↑ {formatBytesPerSec(node.txBytesPerSec ?? 0)} · ↓{' '}
                            {formatBytesPerSec(node.rxBytesPerSec ?? 0)}
                          </span>
                        )}
                      </div>

                      <div>
                        <button
                          type="button"
                          onClick={() =>
                            setSerialAdvOpenMap((prev) => ({
                              ...prev,
                              [entry.key]: !prev[entry.key],
                            }))
                          }
                          className={ADV_TOGGLE_CLASS}
                          data-serial-advanced-toggle={entry.key}
                        >
                          {isOpen ? '高级设置 ▴' : '高级设置 ▾'}
                        </button>

                        {isOpen && (
                          <div
                            className={`mt-1 ${ADV_PANEL_CLASS}`}
                            data-serial-advanced-panel={entry.key}
                          >
                            <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                              <span className="text-[10.5px] text-[#B4C6DA]">VID:PID</span>
                              <input
                                type="text"
                                placeholder={DEFAULT_SERIAL_VID_PID}
                                value={draft.vendorProduct}
                                onChange={(e) =>
                                  updateSerialPortDraft(
                                    entry.key,
                                    entry.serverDraft,
                                    'vendorProduct',
                                    e.target.value,
                                  )
                                }
                                onBlur={() =>
                                  commitSerialPortAdvanced(entry.key, entry.serverDraft)
                                }
                                onKeyDown={handleCommitOnEnter(() =>
                                  commitSerialPortAdvanced(entry.key, entry.serverDraft),
                                )}
                                className={INPUT_CLASS}
                                data-serial-vidpid-input={entry.key}
                              />
                            </div>
                            <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                              <span className="text-[10.5px] text-[#B4C6DA]">设备名称</span>
                              <input
                                type="text"
                                placeholder={DEFAULT_SERIAL_DEVICE_NAME}
                                value={draft.deviceName}
                                onChange={(e) =>
                                  updateSerialPortDraft(
                                    entry.key,
                                    entry.serverDraft,
                                    'deviceName',
                                    e.target.value,
                                  )
                                }
                                onBlur={() =>
                                  commitSerialPortAdvanced(entry.key, entry.serverDraft)
                                }
                                onKeyDown={handleCommitOnEnter(() =>
                                  commitSerialPortAdvanced(entry.key, entry.serverDraft),
                                )}
                                className={INPUT_CLASS}
                                data-serial-name-input={entry.key}
                              />
                            </div>
                            <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                              <span className="text-[10.5px] text-[#B4C6DA]">序列号</span>
                              <input
                                type="text"
                                value={draft.serialNumber}
                                onChange={(e) =>
                                  updateSerialPortDraft(
                                    entry.key,
                                    entry.serverDraft,
                                    'serialNumber',
                                    e.target.value,
                                  )
                                }
                                onBlur={() =>
                                  commitSerialPortAdvanced(entry.key, entry.serverDraft)
                                }
                                onKeyDown={handleCommitOnEnter(() =>
                                  commitSerialPortAdvanced(entry.key, entry.serverDraft),
                                )}
                                className={INPUT_CLASS}
                                data-serial-sn-input={entry.key}
                              />
                            </div>
                            <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                              <span className="text-[10.5px] text-[#B4C6DA]">Linux 固定软链</span>
                              <input
                                type="text"
                                placeholder={`/dev/ttyACM${idx}`}
                                value={draft.symlink}
                                onChange={(e) =>
                                  updateSerialPortDraft(
                                    entry.key,
                                    entry.serverDraft,
                                    'symlink',
                                    e.target.value,
                                  )
                                }
                                onBlur={() =>
                                  commitSerialPortAdvanced(entry.key, entry.serverDraft)
                                }
                                onKeyDown={handleCommitOnEnter(() =>
                                  commitSerialPortAdvanced(entry.key, entry.serverDraft),
                                )}
                                className={INPUT_CLASS}
                                data-serial-symlink-input={entry.key}
                              />
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="min-h-[22px] flex items-center">
                <span
                  className="text-[11px]"
                  style={{ color: sensorsStatus.cdcSerialAttached ? '#36D97C' : '#B4C6DA' }}
                >
                  {sensorsStatus.cdcSerialAttached ? '已挂载' : '等待挂载'}
                </span>
              </div>
            )}

            {/* Conditional Serial Mount Error Row */}
            {serialPending === null && resolvedSerialError && (
              <div className="space-y-1" data-serial-error-row>
                <div className="text-[10.5px] text-[#F4C461] leading-snug break-words">
                  {resolvedSerialError}
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopy(resolvedSerialMountCommand)}
                  className="h-[23px] px-2.5 rounded-[3px] bg-[#142338] border border-[#385371] text-[10.5px] text-[#7CE6FC] hover:bg-[#1B2F4B] hover:border-[#4E83B5] cursor-pointer transition-colors"
                  data-copy-serial-mount-btn
                >
                  复制挂载命令
                </button>
              </div>
            )}

            {/* Fallback Collapsible Serial Advanced Settings when no CDC ports are active yet */}
            {serialPortEntries.length === 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setSerialAdvOpen((prev) => !prev)}
                  className={ADV_TOGGLE_CLASS}
                  data-serial-advanced-toggle
                >
                  {serialAdvOpen ? '高级设置 ▴' : '高级设置 ▾'}
                </button>

                {serialAdvOpen && (
                  <div className={`mt-1 ${ADV_PANEL_CLASS}`} data-serial-advanced-panel>
                    <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                      <span className="text-[10.5px] text-[#B4C6DA]">VID:PID</span>
                      <input
                        type="text"
                        placeholder={DEFAULT_SERIAL_VID_PID}
                        value={serialVidPidDraft}
                        onChange={(e) => setSerialVidPidDraft(e.target.value)}
                        onBlur={commitSerialAdvanced}
                        onKeyDown={handleCommitOnEnter(commitSerialAdvanced)}
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                      <span className="text-[10.5px] text-[#B4C6DA]">设备名称</span>
                      <input
                        type="text"
                        placeholder={DEFAULT_SERIAL_DEVICE_NAME}
                        value={serialDeviceNameDraft}
                        onChange={(e) => setSerialDeviceNameDraft(e.target.value)}
                        onBlur={commitSerialAdvanced}
                        onKeyDown={handleCommitOnEnter(commitSerialAdvanced)}
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                      <span className="text-[10.5px] text-[#B4C6DA]">序列号</span>
                      <input
                        type="text"
                        value={serialNumberDraft}
                        onChange={(e) => setSerialNumberDraft(e.target.value)}
                        onBlur={commitSerialAdvanced}
                        onKeyDown={handleCommitOnEnter(commitSerialAdvanced)}
                        className={INPUT_CLASS}
                      />
                    </div>
                    <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                      <span className="text-[10.5px] text-[#B4C6DA]">Linux 固定软链</span>
                      <input
                        type="text"
                        placeholder="/dev/ttyACM0"
                        value={serialSymlinkDraft}
                        onChange={(e) => setSerialSymlinkDraft(e.target.value)}
                        onBlur={commitSerialAdvanced}
                        onKeyDown={handleCommitOnEnter(commitSerialAdvanced)}
                        className={INPUT_CLASS}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Card 2: 工业相机 */}
      <div className={CARD_CLASS} data-sensor-card="camera">
        <TacticalToggleSwitch
          compact
          title="工业相机"
          checked={cameraOn}
          disabled={!unlocked || cameraPending !== null}
          onChange={(enabled) => handlePeripheralToggle('camera', { enabled }, enabled)}
        />

        {cameraPending === 'unmounting' && (
          <div className="min-h-[20px] flex items-center" data-sensor-pending-row="camera">
            {renderPendingBadge('camera', 'unmounting')}
          </div>
        )}

        {cameraOn && (
          <div className="space-y-2" data-sensor-camera-body>
            {/* Status Row */}
            <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 min-h-[22px]">
              {cameraPending === 'mounting' ? (
                renderPendingBadge('camera', 'mounting')
              ) : (
                <span
                  className="text-[11px] font-medium whitespace-nowrap"
                  style={{ color: cameraStateColor }}
                >
                  {cameraStateText}
                </span>
              )}
              <div className="flex flex-wrap items-center gap-1 min-w-0">
                {cameraPending !== 'mounting' &&
                  cameraNodeChips.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      title="点击复制地址或设备路径"
                      onClick={() => void handleCopy(chip)}
                      className={COPY_CHIP_CLASS}
                    >
                      {chip}
                    </button>
                  ))}
              </div>
              <span
                className="shrink-0 font-mono text-[11px] font-semibold text-[#7CE6FC] tabular-nums whitespace-nowrap"
                data-camera-measured-fps
              >
                {measuredFps.toFixed(1)} FPS
              </span>
            </div>

            {/* Protocol & Resolution Row */}
            <div className="grid grid-cols-[1.25fr_1fr] gap-1.5">
              <select
                aria-label="相机协议"
                value={sensorsStatus.cameraMode}
                onChange={(e) =>
                  onConfigure({
                    cameraMode: e.target.value as 'uvc-mjpeg' | 'hikvision-u3v',
                  })
                }
                className={SELECT_CLASS}
                data-camera-protocol-select
              >
                <option value="hikvision-u3v">海康 USB3 Vision</option>
                <option value="uvc-mjpeg">标准 USB 相机</option>
              </select>

              <select
                aria-label="相机分辨率"
                value={resolutionSelectValue}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'custom') {
                    setCustomSizeExplicit(true);
                    return;
                  }
                  const preset = CAMERA_RESOLUTION_PRESETS.find(
                    (p) => `${p.width}x${p.height}` === val,
                  );
                  if (preset) {
                    setCustomSizeExplicit(false);
                    onConfigure({ cameraWidth: preset.width, cameraHeight: preset.height });
                  }
                }}
                className={SELECT_CLASS}
                data-camera-resolution-select
              >
                {CAMERA_RESOLUTION_PRESETS.map((p) => (
                  <option key={`${p.width}x${p.height}`} value={`${p.width}x${p.height}`}>
                    {p.label}
                  </option>
                ))}
                <option value="custom">自定义</option>
              </select>
            </div>

            {/* Custom Size Row */}
            {isCustomSize && (
              <div
                className="grid grid-cols-[auto_1fr_auto_auto_1fr] items-center gap-1.5"
                data-camera-custom-size-row
              >
                <span className="text-[11px] text-[#B4C6DA]">宽</span>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="自定义宽度"
                  value={customWidthDraft}
                  onChange={(e) => setCustomWidthDraft(e.target.value)}
                  onBlur={commitCustomResolution}
                  onKeyDown={handleCommitOnEnter(commitCustomResolution)}
                  className={INPUT_CLASS}
                />
                <span className="text-[11px] text-[#7A94B0] px-0.5">×</span>
                <span className="text-[11px] text-[#B4C6DA]">高</span>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="自定义高度"
                  value={customHeightDraft}
                  onChange={(e) => setCustomHeightDraft(e.target.value)}
                  onBlur={commitCustomResolution}
                  onKeyDown={handleCommitOnEnter(commitCustomResolution)}
                  className={INPUT_CLASS}
                />
              </div>
            )}

            {/* Primary Tuning Row */}
            <div className="grid grid-cols-3 gap-1.5">
              <label className="space-y-1 min-w-0">
                <span className="block text-[10.5px] text-[#B4C6DA] truncate">目标帧率 (FPS)</span>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="目标帧率 (FPS)"
                  data-camera-target-fps-input
                  value={targetFpsDraft}
                  onChange={(e) => setTargetFpsDraft(e.target.value)}
                  onBlur={commitTargetFps}
                  onKeyDown={handleCommitOnEnter(commitTargetFps)}
                  className={INPUT_CLASS}
                />
              </label>

              <label className="space-y-1 min-w-0">
                <span className="block text-[10.5px] text-[#B4C6DA] truncate">曝光 (ms)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={exposureMsDraft}
                  onChange={(e) => setExposureMsDraft(e.target.value)}
                  onBlur={commitExposureMs}
                  onKeyDown={handleCommitOnEnter(commitExposureMs)}
                  className={INPUT_CLASS}
                />
              </label>

              <label className="space-y-1 min-w-0">
                <span className="block text-[10.5px] text-[#B4C6DA] truncate">增益 (dB)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={gainDbDraft}
                  onChange={(e) => setGainDbDraft(e.target.value)}
                  onBlur={commitGainDb}
                  onKeyDown={handleCommitOnEnter(commitGainDb)}
                  className={INPUT_CLASS}
                />
              </label>
            </div>

            {/* Conditional Error Row */}
            {cameraPending === null && sensorsStatus.lastError && (
              <div className="space-y-1" data-camera-error-row>
                <div className="text-[10.5px] text-[#F4C461] leading-snug break-words">
                  {sensorsStatus.lastError}
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopy(resolvedMountCommand)}
                  className="h-[23px] px-2.5 rounded-[3px] bg-[#142338] border border-[#385371] text-[10.5px] text-[#7CE6FC] hover:bg-[#1B2F4B] hover:border-[#4E83B5] cursor-pointer transition-colors"
                  data-copy-camera-mount-btn
                >
                  复制挂载命令
                </button>
              </div>
            )}

            {/* Collapsible Camera Advanced Settings */}
            <div>
              <button
                type="button"
                onClick={() => setCameraAdvOpen((prev) => !prev)}
                className={ADV_TOGGLE_CLASS}
                data-camera-advanced-toggle
              >
                {cameraAdvOpen ? '高级设置 ▴' : '高级设置 ▾'}
              </button>

              {cameraAdvOpen && (
                <div className={`mt-1 ${ADV_PANEL_CLASS}`} data-camera-advanced-panel>
                  {isHikMode ? (
                    <>
                      <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                        <span className="text-[10.5px] text-[#B4C6DA]">VID:PID</span>
                        <input
                          type="text"
                          readOnly
                          value={DEFAULT_HIK_VID_PID}
                          className={READONLY_INPUT_CLASS}
                        />
                      </div>
                      <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                        <span className="text-[10.5px] text-[#B4C6DA]">型号</span>
                        <input
                          type="text"
                          value={hikModelDraft}
                          onChange={(e) => setHikModelDraft(e.target.value)}
                          onBlur={commitHikAdvanced}
                          onKeyDown={handleCommitOnEnter(commitHikAdvanced)}
                          className={INPUT_CLASS}
                        />
                      </div>
                      <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                        <span className="text-[10.5px] text-[#B4C6DA]">序列号</span>
                        <input
                          type="text"
                          value={hikSerialDraft}
                          onChange={(e) => setHikSerialDraft(e.target.value)}
                          onBlur={commitHikAdvanced}
                          onKeyDown={handleCommitOnEnter(commitHikAdvanced)}
                          className={INPUT_CLASS}
                        />
                      </div>
                      <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                        <span className="text-[10.5px] text-[#B4C6DA]">自定义名称</span>
                        <input
                          type="text"
                          placeholder="留空默认显示型号"
                          value={hikCustomNameDraft}
                          onChange={(e) => setHikCustomNameDraft(e.target.value)}
                          onBlur={commitHikAdvanced}
                          onKeyDown={handleCommitOnEnter(commitHikAdvanced)}
                          className={INPUT_CLASS}
                        />
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                        <span className="text-[10.5px] text-[#B4C6DA]">设备名称</span>
                        <input
                          type="text"
                          value={uvcDeviceNameDraft}
                          onChange={(e) => setUvcDeviceNameDraft(e.target.value)}
                          onBlur={commitUvcAdvanced}
                          onKeyDown={handleCommitOnEnter(commitUvcAdvanced)}
                          className={INPUT_CLASS}
                        />
                      </div>
                      <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                        <span className="text-[10.5px] text-[#B4C6DA]">VID:PID</span>
                        <input
                          type="text"
                          value={uvcVidPidDraft}
                          onChange={(e) => setUvcVidPidDraft(e.target.value)}
                          onBlur={commitUvcAdvanced}
                          onKeyDown={handleCommitOnEnter(commitUvcAdvanced)}
                          className={INPUT_CLASS}
                        />
                      </div>
                      <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                        <span className="text-[10.5px] text-[#B4C6DA]">序列号</span>
                        <input
                          type="text"
                          value={uvcSerialDraft}
                          onChange={(e) => setUvcSerialDraft(e.target.value)}
                          onBlur={commitUvcAdvanced}
                          onKeyDown={handleCommitOnEnter(commitUvcAdvanced)}
                          className={INPUT_CLASS}
                        />
                      </div>
                      <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                        <span className="text-[10.5px] text-[#B4C6DA]">Linux 固定软链</span>
                        <input
                          type="text"
                          placeholder="/dev/video0"
                          value={uvcSymlinkDraft}
                          onChange={(e) => setUvcSymlinkDraft(e.target.value)}
                          onBlur={commitUvcAdvanced}
                          onKeyDown={handleCommitOnEnter(commitUvcAdvanced)}
                          className={INPUT_CLASS}
                        />
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Card 3: MID-360 雷达 */}
      <div className={CARD_CLASS} data-sensor-card="lidar">
        <TacticalToggleSwitch
          compact
          title="MID-360 雷达"
          checked={lidarOn}
          disabled={!unlocked || lidarPending !== null}
          onChange={(mid360UdpEnabled) =>
            handlePeripheralToggle('mid360', { mid360UdpEnabled }, mid360UdpEnabled)
          }
        />

        {lidarPending === 'unmounting' && (
          <div className="min-h-[20px] flex items-center" data-sensor-pending-row="mid360">
            {renderPendingBadge('mid360', 'unmounting')}
          </div>
        )}

        {lidarOn && (
          <div className="space-y-2" data-sensor-lidar-body>
            {/* Status Row */}
            <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 min-h-[22px]">
              {lidarPending === 'mounting' ? (
                renderPendingBadge('mid360', 'mounting')
              ) : (
                <span className="text-[11px] text-[#36D97C] whitespace-nowrap">已开启</span>
              )}
              <div className="min-w-0 flex items-center">
                {lidarPending !== 'mounting' && (
                  <button
                    type="button"
                    title="点击复制地址或设备路径"
                    onClick={() => void handleCopy(lidarIp)}
                    className={COPY_CHIP_CLASS}
                    data-lidar-ip-chip
                  >
                    {lidarIp}
                  </button>
                )}
              </div>
              <span className="shrink-0 font-mono text-[10.5px] font-semibold text-[#7CE6FC] tabular-nums whitespace-nowrap">
                点云 {lidarPointHz} Hz · 惯导 {lidarImuHz} Hz
              </span>
            </div>

            {/* Collapsible Lidar Advanced Settings */}
            <div>
              <button
                type="button"
                onClick={() => setLidarAdvOpen((prev) => !prev)}
                className={ADV_TOGGLE_CLASS}
                data-lidar-advanced-toggle
              >
                {lidarAdvOpen ? '高级设置 ▴' : '高级设置 ▾'}
              </button>

              {lidarAdvOpen && (
                <div className={`mt-1 ${ADV_PANEL_CLASS}`} data-lidar-advanced-panel>
                  <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                    <span className="text-[10.5px] text-[#B4C6DA]">主机 IP</span>
                    <input
                      type="text"
                      placeholder="自动探测"
                      value={lidarTargetHostDraft}
                      onChange={(e) => setLidarTargetHostDraft(e.target.value)}
                      onBlur={commitLidarTargetHost}
                      onKeyDown={handleCommitOnEnter(commitLidarTargetHost)}
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                    <span className="text-[10.5px] text-[#B4C6DA]">雷达 IP</span>
                    <input type="text" readOnly value={lidarIp} className={READONLY_INPUT_CLASS} />
                  </div>
                  <div className="grid grid-cols-[96px_1fr] items-center gap-1.5">
                    <span className="text-[10.5px] text-[#B4C6DA]">测距噪声 (mm)</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={lidarNoiseDraft}
                      onChange={(e) => setLidarNoiseDraft(e.target.value)}
                      onBlur={commitLidarNoise}
                      onKeyDown={handleCommitOnEnter(commitLidarNoise)}
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Transient feedback / validation notice */}
      {noticeText && (
        <div
          className="text-[10.5px] text-[#F4C461] leading-snug break-words"
          data-sensor-notice
        >
          {noticeText}
        </div>
      )}
    </section>
  );

  if (!unlocked) {
    return (
      <DesktopClientHoverTip
        disabled
        placement="left"
        onWakeup={onWakeupDesktop}
        onDownload={onDownloadDesktop}
        className="block w-full"
      >
        {sectionContent}
      </DesktopClientHoverTip>
    );
  }

  return sectionContent;
}
