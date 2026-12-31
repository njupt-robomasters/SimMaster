/** Simulation observers are independent. One failed observer must not abort a step or block its peers. */
export class SessionSignal<Args extends unknown[]> {
  private readonly listeners = new Set<(...args: Args) => void>();

  subscribe(listener: (...args: Args) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  emit(...args: Args): void {
    for (const listener of this.listeners) {
      try { listener(...args); } catch { /* preserve observer isolation */ }
    }
  }
}
