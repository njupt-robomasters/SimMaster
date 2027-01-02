import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useSerialPorts } from './useSerialPorts';
import type { SensorsBridgeStatus } from '@/contracts';
import {
  AdvancedField, AdvancedPanel, COPY_CHIP_CLASS, MountError, PendingBadge, PeripheralCard, type SensorCardProps,
} from './PeripheralCard';
import { readUsbIdentity, useAdvancedSettings, useSensorDraft, type SensorEditor } from './useSensorDraft';

const DEFAULT_SERIAL_VID_PID = '0483:5740';
const DEFAULT_SERIAL_DEVICE_NAME = 'STM32 Virtual ComPort';

function formatBytesPerSec(bytesPerSec: number): string {
  const safe = Number.isFinite(bytesPerSec) && bytesPerSec > 0 ? bytesPerSec : 0;
  if (safe >= 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(1)} MB/s`;
  if (safe >= 1024) return `${(safe / 1024).toFixed(1)} KB/s`;
  return `${Math.round(safe)} B/s`;
}

export function formatSerialBoardLabel(boardName: string, peripheralName?: string): string {
  const localizeBoardToken = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const normalized = trimmed.toLowerCase();
    if (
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
      /^(upper|gimbal|turret|lower|chassis|base|main)\b/i,
      (tok) => {
        const k = tok.toLowerCase();
        if (k === 'upper' || k === 'gimbal' || k === 'turret') return '上板';
        if (k === 'lower' || k === 'chassis' || k === 'base') return '下板';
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

export function useSerialSettings(editor: SensorEditor) {
  const { sensorsStatus, onConfigure, showNotice } = editor;
  const ports = useSerialPorts(editor);
  const advanced = useAdvancedSettings();
  const vidPid = useSensorDraft(sensorsStatus.serialVendorProduct, (v) => v ?? '');
  const name = useSensorDraft(sensorsStatus.serialDeviceName, (v) => v ?? '');
  const number = useSensorDraft(sensorsStatus.serialSerialNumber, (v) => v ?? '');
  const symlink = useSensorDraft(sensorsStatus.serialSymlink, (v) => v ?? '');

  function commit() {
    const usb = readUsbIdentity(vidPid, symlink, DEFAULT_SERIAL_VID_PID, showNotice);
    if (!usb) return;
    const nextName = name.value.trim();
    const nextSerial = number.value.trim();
    const savedVidPid = (sensorsStatus.serialVendorProduct ?? '').trim().toLowerCase();
    const savedName = (sensorsStatus.serialDeviceName ?? '').trim();
    const savedSerial = (sensorsStatus.serialSerialNumber ?? '').trim();
    const savedSymlink = (sensorsStatus.serialSymlink ?? '').trim();
    if (
      usb.vidPid.toLowerCase() === savedVidPid &&
      nextName === savedName &&
      nextSerial === savedSerial &&
      usb.symlink === savedSymlink
    ) {
      return;
    }
    onConfigure({
      serialVendorProduct: usb.vidPid,
      serialDeviceName: nextName,
      serialSerialNumber: nextSerial,
      serialSymlink: usb.symlink,
    });
  }
  return { ports, advanced, vidPid, name, number, symlink, commit };
}

type SerialEditor = Omit<ReturnType<typeof useSerialSettings>, 'ports'>;

function SerialFields({ settings, portKey }: { settings: SerialEditor; portKey?: string }) {
  const { advanced, vidPid, name, number, symlink, commit } = settings;
  return (
    <div className="space-y-1.5">
      <AdvancedField label="Linux 固定软链" draft={symlink} commit={commit} placeholder="/dev/ttyACM0"
        data-serial-symlink-input={portKey ?? true} />
      <AdvancedPanel sensor="serial" state={advanced} portKey={portKey}>
        <AdvancedField label="VID:PID" draft={vidPid} commit={commit} placeholder={DEFAULT_SERIAL_VID_PID}
          data-serial-vidpid-input={portKey} />
        <AdvancedField label="设备名称" draft={name} commit={commit} placeholder={DEFAULT_SERIAL_DEVICE_NAME}
          data-serial-name-input={portKey} />
        <AdvancedField label="序列号" draft={number} commit={commit} data-serial-sn-input={portKey} />
      </AdvancedPanel>
    </div>
  );
}

interface SerialCardProps extends SensorCardProps {
  settings: ReturnType<typeof useSerialSettings>;
  serialError?: string | null;
  serialMountCommand?: string;
}

export function SerialCard({
  sensorsStatus, toggle, settings, handleCopy, serialError, serialMountCommand,
}: SerialCardProps) {
  const { ports } = settings;
  const serialNodes = sensorsStatus.serialNodes ?? [];
  const sensorsStatusExt = sensorsStatus as SensorsBridgeStatus & { serialError?: string | null };
  const error = (serialError ?? sensorsStatusExt.serialError ??
    (!sensorsStatus.cdcSerialAttached && sensorsStatus.lastError !== sensorsStatus.lidarError
      ? sensorsStatus.lastError : '') ?? '').trim();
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

  return (
    <PeripheralCard title="USB 串口" toggle={toggle}>
      <div className="space-y-1.5" data-sensor-serial-body>
        {toggle.pending === 'mounting' ? (
          <div className="min-h-[22px] flex items-center" data-sensor-pending-row="serial">
            <PendingBadge toggle={toggle} />
          </div>
        ) : toggle.checked && serialNodes.length === 0 && (
          <div className="min-h-[22px] flex items-center text-[11px] text-[#B4C6DA]">
            {sensorsStatus.cdcSerialAttached ? '已挂载' : '等待挂载'}
          </div>
        )}
        {ports.map((entry) => {
          const { node } = entry;
          return (
            <div key={entry.key} data-serial-port-item={entry.key}
              className="space-y-1.5 border-t border-[#1E3148] pt-1.5 first:border-0 first:pt-0">
              <div className="flex items-center justify-between flex-wrap gap-x-2 gap-y-1 min-h-[20px]">
                <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                  {toggle.checked && node && (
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
                  {toggle.checked && node?.devicePath && (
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
                {toggle.checked && node && (
                  <span className="shrink-0 font-mono text-[10.5px] font-semibold text-[#7CE6FC] tabular-nums whitespace-nowrap">
                    ↑ {formatBytesPerSec(node.txBytesPerSec ?? 0)} · ↓{' '}
                    {formatBytesPerSec(node.rxBytesPerSec ?? 0)}
                  </span>
                )}
              </div>
              <SerialFields portKey={entry.key} settings={entry} />
            </div>
          );
        })}
        {toggle.checked && !toggle.pending && error && (
          <MountError sensor="serial" message={localizeRuntimeError(error, error)}
            command={resolvedSerialMountCommand} handleCopy={handleCopy} />
        )}
        {ports.length === 0 && <SerialFields settings={settings} />}
      </div>
    </PeripheralCard>
  );
}
