import { useCallback, useMemo, useRef, useState } from 'react';
import { patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import type { ResolvedScopeChannel, SelectedScopeChannel } from './oscilloscopeTypes';
import {
  allocateChannelColor,
  DEFAULT_SCOPE_SIGNAL_IDS,
  getRefereeSignalById,
  nextPaletteColor,
} from './refereeSignalCatalog';

const movedElectricalChannels = new Map([
  ['ref.0x0202.chassis_power', 'motor.chassis_power'],
  ['ref.0x0202.chassis_voltage', 'battery.bus_voltage_v'],
  ['ref.0x0202.chassis_current', 'battery.bus_current_a'],
]);

function buildInitialSelectedChannels(): SelectedScopeChannel[] {
  const savedChannels = readUserPreferences().oscilloscope?.selectedChannels;
  if (savedChannels !== undefined) {
    const valid: SelectedScopeChannel[] = [];
    for (const ch of savedChannels) {
      // Only migrate the channel preference. Old numeric samples have different units.
      const signalId = movedElectricalChannels.get(ch.signalId) ?? ch.signalId.replace(/_rpm$/, '_rad_s');
      if (!getRefereeSignalById(signalId) || valid.some((c) => c.signalId === signalId)) continue;
      valid.push({
        signalId,
        visible: Boolean(ch.visible),
        color: ch.color || allocateChannelColor(valid.map((c) => c.color)),
      });
    }
    return valid;
  }
  const list: SelectedScopeChannel[] = [];
  for (const id of DEFAULT_SCOPE_SIGNAL_IDS) {
    const sig = getRefereeSignalById(id);
    if (!sig) continue;
    const color = allocateChannelColor(list.map((c) => c.color));
    list.push({ signalId: sig.id, visible: true, color });
  }
  return list;
}

export function useScopePreferences() {
  const [autoScale, setAutoScale] = useState(() => readUserPreferences().oscilloscope?.autoScale ?? true);
  const [normalize, setNormalize] = useState(() => readUserPreferences().oscilloscope?.normalize ?? false);
  const [timebaseSec, setTimebaseSec] = useState<number>(
    () => readUserPreferences().oscilloscope?.timebaseSec ?? 10,
  );
  const [selectedChannels, setSelectedChannels] = useState<SelectedScopeChannel[]>(
    buildInitialSelectedChannels,
  );

  // Keep refs so persistence side effects run outside React 19 state updaters.
  const selectedRef = useRef(selectedChannels);
  selectedRef.current = selectedChannels;
  const autoScaleRef = useRef(autoScale);
  autoScaleRef.current = autoScale;
  const normalizeRef = useRef(normalize);
  normalizeRef.current = normalize;

  const updateSelectedChannels = useCallback(
    (updater: (prev: SelectedScopeChannel[]) => SelectedScopeChannel[]) => {
      const prev = selectedRef.current;
      const next = updater(prev);
      if (next === prev) return;
      selectedRef.current = next;
      setSelectedChannels(next);
      patchUserPreferences({ oscilloscope: { selectedChannels: next } });
    },
    [],
  );

  const handleAddChannel = useCallback((signalId: string) => {
    const sig = getRefereeSignalById(signalId);
    if (!sig) return;
    updateSelectedChannels((prev) => {
      const existing = prev.find((c) => c.signalId === sig.id);
      if (existing) {
        if (existing.visible) return prev;
        return prev.map((c) => (c.signalId === sig.id ? { ...c, visible: true } : c));
      }
      const color = allocateChannelColor(prev.map((c) => c.color));
      return [...prev, { signalId: sig.id, visible: true, color }];
    });
  }, [updateSelectedChannels]);

  const handleToggleChannel = useCallback((signalId: string, visible: boolean) => {
    updateSelectedChannels((prev) =>
      prev.map((c) => (c.signalId === signalId ? { ...c, visible } : c)),
    );
  }, [updateSelectedChannels]);

  const handleCycleChannelColor = useCallback((signalId: string) => {
    updateSelectedChannels((prev) =>
      prev.map((c) =>
        c.signalId === signalId ? { ...c, color: nextPaletteColor(c.color) } : c,
      ),
    );
  }, [updateSelectedChannels]);

  const handleRemoveChannel = useCallback((signalId: string) => {
    updateSelectedChannels((prev) => prev.filter((c) => c.signalId !== signalId));
  }, [updateSelectedChannels]);

  const handleClearChannels = useCallback(() => {
    updateSelectedChannels((prev) => (prev.length === 0 ? prev : []));
  }, [updateSelectedChannels]);

  const handleTimebaseChange = useCallback((nextSec: number) => {
    setTimebaseSec(nextSec);
    patchUserPreferences({ oscilloscope: { timebaseSec: nextSec } });
  }, []);

  const handleToggleAutoScale = useCallback(() => {
    const next = !autoScaleRef.current;
    autoScaleRef.current = next;
    setAutoScale(next);
    patchUserPreferences({ oscilloscope: { autoScale: next } });
  }, []);

  const handleToggleNormalize = useCallback(() => {
    const next = !normalizeRef.current;
    normalizeRef.current = next;
    setNormalize(next);
    patchUserPreferences({ oscilloscope: { normalize: next } });
  }, []);

  const resolvedChannels = useMemo<ResolvedScopeChannel[]>(() => {
    const out: ResolvedScopeChannel[] = [];
    for (const ch of selectedChannels) {
      const sig = getRefereeSignalById(ch.signalId);
      if (sig) out.push({ ...ch, signal: sig });
    }
    return out;
  }, [selectedChannels]);

  const activeChannels = useMemo(
    () => resolvedChannels.filter((c) => c.visible),
    [resolvedChannels],
  );

  return {
    timebaseSec, autoScale, normalize, resolvedChannels, activeChannels,
    handleTimebaseChange, handleToggleAutoScale, handleToggleNormalize,
    handleAddChannel, handleToggleChannel, handleCycleChannelColor, handleRemoveChannel, handleClearChannels,
  };
}
