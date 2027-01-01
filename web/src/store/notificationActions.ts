import type { AppCommandBus, ToastItem, ToastKind } from './types';
import type { CreateActions } from './appState';

export interface NotificationActions {
  pushToast: (kind: ToastKind, message: string, durationMs?: number, dedupeKey?: string) => string;
  dismissToast: (id: string) => void;
  dismissToastByKey: (key: string) => void;
  clearToasts: () => void;
  registerCommands: (commands: Partial<AppCommandBus>) => void;
  clearCommands: () => void;
}

let toastSeq = 0;

export const createNotificationActions: CreateActions<NotificationActions> = (set, get) => ({
  pushToast: (kind, message, durationMs = 3600, dedupeKey) => {
    const now = Date.now();
    if (dedupeKey) {
      const existing = get().toastNotifications.find((t) => t.dedupeKey === dedupeKey);
      if (existing) {
        set((s) => ({
          toastNotifications: s.toastNotifications.map((t) =>
            t.id === existing.id
              ? { ...t, kind, message, createdAtMs: now, durationMs }
              : t,
          ),
        }));
        return existing.id;
      }
    }
    toastSeq += 1;
    const id = `toast-${toastSeq}-${now}`;
    const item: ToastItem = {
      id,
      kind,
      message,
      createdAtMs: now,
      durationMs,
      ...(dedupeKey ? { dedupeKey } : {}),
    };
    set((s) => ({
      toastNotifications: [...s.toastNotifications.slice(-4), item],
    }));
    return id;
  },

  dismissToast: (id) =>
    set((s) => ({
      toastNotifications: s.toastNotifications.filter((t) => t.id !== id),
    })),

  dismissToastByKey: (key) => {
    const item = get().toastNotifications.find(t => t.dedupeKey === key);
    if (item) get().dismissToast(item.id);
  },

  clearToasts: () => set({ toastNotifications: [] }),

  registerCommands: (commands) =>
    set((s) => ({
      commands: { ...s.commands, ...commands },
    })),

  clearCommands: () => set({ commands: {} }),
});
