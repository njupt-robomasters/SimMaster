import { vi } from 'vitest';
import type { InputAdapter } from '@/input';

function createEmitter() {
  type Listener = (event: Record<string, unknown>) => void;
  const listeners = new Map<string, Set<Listener>>();
  return {
    addEventListener(type: string, fn: Listener) {
      const handlers = listeners.get(type) ?? new Set<Listener>();
      handlers.add(fn);
      listeners.set(type, handlers);
    },
    removeEventListener(type: string, fn: Listener) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: Record<string, unknown>) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };
}

export function createDomStubs(options?: {
  requestPointerLockImpl?: (opts?: { unadjustedMovement?: boolean }) => Promise<void> | void;
  hasPointerLockApi?: boolean;
  isSecureContext?: boolean;
}) {
  const winStub = {
    ...createEmitter(),
    isSecureContext: options?.isSecureContext ?? true,
  };
  const docStub = {
    ...createEmitter(),
    hidden: false,
    pointerLockElement: null as unknown,
    exitPointerLock: vi.fn(() => {
      const wasLocked = docStub.pointerLockElement !== null;
      docStub.pointerLockElement = null;
      if (wasLocked) docStub.dispatch('pointerlockchange', {});
    }),
    documentElement: null as unknown,
  };

  const requestPointerLock =
    options?.hasPointerLockApi === false
      ? undefined
      : vi.fn((opts?: { unadjustedMovement?: boolean }) => {
          if (options?.requestPointerLockImpl) {
            return options.requestPointerLockImpl(opts);
          }
          docStub.pointerLockElement = canvasStub;
          docStub.dispatch('pointerlockchange', {});
        });

  const canvasStub = {
    ...createEmitter(),
    ...(requestPointerLock ? { requestPointerLock } : {}),
  };
  docStub.documentElement = canvasStub;

  function attach(adapter: InputAdapter): void {
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );
  }

  return { attach, winStub, docStub, canvasStub, requestPointerLock };
}
