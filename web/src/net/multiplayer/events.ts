export function events<T extends unknown[]>() {
  const listeners = new Set<(...args: T) => void>();
  return {
    subscribe(fn: (...args: T) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    emit(...args: T) { for (const fn of listeners) fn(...args); },
  };
}
