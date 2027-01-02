import { useEffect, useMemo, useState } from 'react';
import type { SensorSerialNodeInfo, SensorSerialPortInfo, SensorsBridgeStatus } from '@/contracts';
import { readUsbIdentity, type SensorDraft, type SensorEditor } from './useSensorDraft';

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

function resolvePorts(status: SensorsBridgeStatus): ResolvedSerialPortEntry[] {
  const ports = new Map<string, SensorSerialPortInfo>();
  const nodes = new Map<string, SensorSerialNodeInfo>();
  for (const port of status.serialPorts ?? []) ports.set(port.key, port);
  for (const node of status.serialNodes ?? []) {
    const key = node.key?.trim() || node.boardName + ':' + node.peripheralName;
    nodes.set(key, node);
    if (!ports.has(key)) ports.set(key, { ...node, key });
  }
  return Array.from(ports.values(), (port) => {
    const { key, boardName, peripheralName } = port;
    const node = nodes.get(key);
    const saved = status.serialConfigs?.[key];
    return {
      key, boardName, peripheralName, node,
      serverDraft: {
        vendorProduct: node?.vendorProduct ?? port.vendorProduct ?? saved?.vendorProduct ?? status.serialVendorProduct ?? '',
        deviceName: node?.deviceName ?? port.deviceName ?? saved?.deviceName ?? status.serialDeviceName ?? '',
        serialNumber: node?.serialNumber ?? port.serialNumber ?? saved?.serialNumber ?? status.serialSerialNumber ?? '',
        symlink: node?.symlink ?? port.symlink ?? saved?.symlink ?? (ports.size === 1 ? status.serialSymlink ?? '' : ''),
      },
    };
  });
}

type Field = keyof SerialPortDraft;
type Drafts = Record<string, Partial<SerialPortDraft>>;

export function useSerialPorts({ sensorsStatus, onConfigure, showNotice, t }: SensorEditor) {
  const {
    serialPorts,
    serialNodes,
    serialConfigs,
    serialVendorProduct,
    serialDeviceName,
    serialSerialNumber,
    serialSymlink,
  } = sensorsStatus;
  const entries = useMemo(
    () =>
      resolvePorts({
        ...sensorsStatus,
        serialPorts,
        serialNodes,
        serialConfigs,
        serialVendorProduct,
        serialDeviceName,
        serialSerialNumber,
        serialSymlink,
      }),
    [
      serialPorts,
      serialNodes,
      serialConfigs,
      serialVendorProduct,
      serialDeviceName,
      serialSerialNumber,
      serialSymlink,
    ],
  );
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Drafts>({});

  // Discard only fields acknowledged by the engine. Sibling edits can outlive several telemetry pushes.
  useEffect(() => {
    if (!Object.keys(drafts).length) return;
    const next: Drafts = {};
    let changed = false;
    for (const entry of entries) {
      const current = drafts[entry.key];
      if (!current) continue;
      const remaining = { ...current };
      for (const field of SERIAL_DRAFT_FIELDS) {
        if (current[field] === entry.serverDraft[field]) {
          delete remaining[field];
          changed = true;
        }
      }
      if (Object.keys(remaining).length) next[entry.key] = remaining;
    }
    if (changed || Object.keys(next).length !== Object.keys(drafts).length) setDrafts(next);
  }, [entries, drafts]);

  return entries.map((entry) => {
    const { key, serverDraft } = entry;
    function fieldDraft(field: Field): SensorDraft {
      const value = drafts[key]?.[field] ?? serverDraft[field];
      const setValue: SensorDraft['setValue'] = (input) => {
        setDrafts((prev) => {
          const current = prev[key]?.[field] ?? serverDraft[field];
          const text = typeof input === 'function' ? input(current) : input;
          return { ...prev, [key]: { ...prev[key], [field]: text } };
        });
      };
      return { value, setValue, reset: () => setValue(serverDraft[field]) };
    }
    const vidPid = fieldDraft('vendorProduct');
    const name = fieldDraft('deviceName');
    const number = fieldDraft('serialNumber');
    const symlink = fieldDraft('symlink');
    function commit() {
      const usb = readUsbIdentity(vidPid, symlink, '0483:5740', showNotice, t);
      if (!usb) return;
      const link = usb.symlink;
      if (link && entries.some((other) => other.key !== key &&
          (drafts[other.key]?.symlink ?? other.serverDraft.symlink).trim() === link)) {
        showNotice(t('web.sensors.duplicateSerialSymlink'));
        symlink.reset();
        return;
      }
      const patch: Partial<SerialPortDraft> = {};
      if (usb.vidPid !== serverDraft.vendorProduct.toLowerCase()) patch.vendorProduct = usb.vidPid;
      if (name.value.trim() !== serverDraft.deviceName) patch.deviceName = name.value.trim();
      if (number.value.trim() !== serverDraft.serialNumber) patch.serialNumber = number.value.trim();
      if (link !== serverDraft.symlink) patch.symlink = link;
      if (Object.keys(patch).length) onConfigure({ serialConfigs: { [key]: patch } });
    }
    const advanced = {
      open: Boolean(expanded[key]),
      toggle: () => setExpanded((prev) => ({ ...prev, [key]: !prev[key] })),
    };
    return { ...entry, advanced, vidPid, name, number, symlink, commit };
  });
}
