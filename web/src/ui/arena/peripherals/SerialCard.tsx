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

export function useSerialSettings({ sensorsStatus, onConfigure, showNotice }: SensorEditor) {
  const advanced = useAdvancedSettings();
  const vidPid = useSensorDraft(sensorsStatus.serialVendorProduct, (v) => v ?? '');
  const name = useSensorDraft(sensorsStatus.serialDeviceName, (v) => v ?? '');
  const number = useSensorDraft(sensorsStatus.serialSerialNumber, (v) => v ?? '');
  const symlink = useSensorDraft(sensorsStatus.serialSymlink, (v) => v ?? '');

  function commit() {
    const usb = readUsbIdentity(vidPid, symlink, DEFAULT_SERIAL_VID_PID, showNotice);
    if (!usb) return;
    onConfigure({
      serialVendorProduct: usb.vidPid,
      serialDeviceName: name.value.trim(),
      serialSerialNumber: number.value.trim(),
      serialSymlink: usb.symlink,
    });
  }
  return { advanced, vidPid, name, number, symlink, commit };
}

interface SerialCardProps extends SensorCardProps {
  settings: ReturnType<typeof useSerialSettings>;
  serialError?: string | null;
  serialMountCommand?: string;
}

export function SerialCard({
  sensorsStatus, toggle, settings, handleCopy, serialError, serialMountCommand,
}: SerialCardProps) {
  const { advanced, vidPid, name, number, symlink, commit } = settings;
  const serialNodes = sensorsStatus.serialNodes ?? [];
  const sensorsStatusExt = sensorsStatus as SensorsBridgeStatus & {
    serialError?: string | null;
  };
  const resolvedSerialError = (
    serialError ??
    sensorsStatusExt.serialError ??
    (!sensorsStatus.cdcSerialAttached ? sensorsStatus.lastError : null) ??
    ''
  ).trim();
  const resolvedSerialMountCommand =
    serialMountCommand ||
    `usbip attach --remote=127.0.0.1 --tcp-port=${sensorsStatus.usbipPort || 3240} --busid=1-2`;

  return (
    <PeripheralCard title="USB 串口" toggle={toggle}>
      <div className="space-y-1.5" data-sensor-serial-body>
        {toggle.pending === 'mounting' ? (
          <div className="min-h-[22px] flex items-center" data-sensor-pending-row="serial">
            <PendingBadge toggle={toggle} />
          </div>
        ) : serialNodes.length > 0 ? (
          <div className="space-y-1">
            {serialNodes.map((node, idx) => (
              <div
                key={`${node.boardName}-${node.peripheralName}-${node.devicePath}-${idx}`}
                className="flex items-center justify-between gap-2 min-h-[22px]"
              >
                <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                  <span
                    className={`text-[10.5px] text-[#36D97C] whitespace-nowrap ${
                      node.opened ? 'font-semibold' : ''
                    }`}
                  >
                    {node.opened ? '已打开' : '已挂载'}
                  </span>
                  <span className="text-[11px] text-[#B4C6DA] truncate">
                    {formatSerialBoardLabel(node.boardName, node.peripheralName)}
                  </span>
                  {node.devicePath && (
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
                <span className="shrink-0 font-mono text-[10.5px] font-semibold text-[#7CE6FC] tabular-nums whitespace-nowrap">
                  ↑ {formatBytesPerSec(node.txBytesPerSec ?? 0)} · ↓{' '}
                  {formatBytesPerSec(node.rxBytesPerSec ?? 0)}
                </span>
              </div>
            ))}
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

        {toggle.pending === null && resolvedSerialError && (
          <MountError
            sensor="serial"
            message={resolvedSerialError}
            command={resolvedSerialMountCommand}
            handleCopy={handleCopy}
          />
        )}
        <AdvancedPanel sensor="serial" state={advanced}>
          <AdvancedField label="VID:PID" draft={vidPid} commit={commit} placeholder={DEFAULT_SERIAL_VID_PID} />
          <AdvancedField label="设备名称" draft={name} commit={commit} placeholder={DEFAULT_SERIAL_DEVICE_NAME} />
          <AdvancedField label="序列号" draft={number} commit={commit} />
          <AdvancedField label="Linux 固定软链" draft={symlink} commit={commit} placeholder="/dev/ttyACM0" />
        </AdvancedPanel>
      </div>
    </PeripheralCard>
  );
}
