import { useEffect, useState } from 'react';
import type { SensorsBridgeStatus } from '@/contracts';

export type ConfigureSensors = (
  patch: Partial<SensorsBridgeStatus>,
) => Promise<SensorsBridgeStatus | null | void> | void;

export interface SensorEditor {
  sensorsStatus: SensorsBridgeStatus;
  onConfigure: ConfigureSensors;
  showNotice: (message: string) => void;
}

export function formatNumberDraft(value: number, maxDecimals: number): string {
  if (!Number.isFinite(value)) return '0';
  return Number(value.toFixed(maxDecimals)).toString();
}

/** Only an update to this field may replace uncommitted text during telemetry pushes. */
export function useSensorDraft<T>(source: T, format: (source: T) => string = String) {
  const text = format(source);
  const [value, setValue] = useState(text);
  useEffect(() => { setValue(text); }, [source, text]);
  return { value, setValue, reset: () => setValue(text) };
}

export type SensorDraft = ReturnType<typeof useSensorDraft>;

export function useAdvancedSettings(error?: string) {
  const [open, setOpen] = useState(false);
  useEffect(() => { if (error) setOpen(true); }, [error]);
  return { open, toggle: () => setOpen((prev) => !prev) };
}

const VID_PID_RE = /^[0-9a-fA-F]{4}:[0-9a-fA-F]{4}$/;
const LINUX_SYMLINK_RE = /^\/dev\/[A-Za-z0-9._-]+$/;

export function readUsbIdentity(
  vidPidDraft: SensorDraft,
  symlinkDraft: SensorDraft,
  example: string,
  showNotice: SensorEditor['showNotice'],
) {
  const vidPid = vidPidDraft.value.trim();
  if (vidPid && (!VID_PID_RE.test(vidPid) || vidPid.split(':').includes('0000'))) {
    showNotice(`VID:PID 格式需为 4 位十六进制，如 ${example}`);
    vidPidDraft.reset();
    return null;
  }
  const symlink = symlinkDraft.value.trim();
  if (symlink && (!LINUX_SYMLINK_RE.test(symlink) || symlink === '/dev/.' || symlink.includes('..') || symlink.length > 128)) {
    showNotice('软链路径仅支持 /dev/ 下的字母、数字、点、横线或下划线');
    symlinkDraft.reset();
    return null;
  }
  return { vidPid: vidPid.toLowerCase(), symlink };
}
