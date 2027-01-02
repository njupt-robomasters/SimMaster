import { useAppStore } from '@/store';

/** Selects the active robot's `local/ecu.json` `firmwareControls` metadata when enabled. */
export function useActiveFirmwareControls(enabled: boolean) {
  // A same-ID ZIP replacement changes the catalog entry, even when the selected ID stays the same.
  return useAppStore((s) => enabled
    ? s.robotCatalog.find((entry) => entry.profileId === s.selectedProfileId)?.local?.firmwareControls
    : undefined);
}
