/** Anonymous counters only. Keep raw ICE descriptions, addresses and member IDs out of the ring. */
export interface LinkSample {
  signaling: number;
  transport: string;
  peers: Array<{
    localCandidates: Record<string, number>;
    remoteCandidates: Record<string, number>;
    channelsOpen: number;
    route: string;
    rttMs: number;
    relayOnly: boolean;
    relayCount?: number;
    firstHopLossTier?: number;
    degraded?: boolean;
    silenceMs?: number;
    remoteNat?: string;
    iceState?: string;
    connState?: string;
  }>;
  forwarded: number;
  droppedNoRoute: number;
}

export class DiagnosticSamples {
  private readonly durations = new Float32Array(512);
  private count = 0;
  private lastFrame = 0;
  private windowStart = 0;
  private generation = 0;
  private backend = 'pending';
  private readonly samples: unknown[] = [];
  private readonly faults: unknown[] = [];
  getLinkSample?: () => LinkSample | null;

  beginBackend(backend: string, now = performance.now()): void {
    this.backend = backend;
    this.generation++;
    this.lastFrame = 0;
    this.windowStart = now;
    this.count = 0;
  }

  recordFault(atMs: number, category: string): void {
    this.faults.push({ atMs, category, backend: this.backend, generation: this.generation });
    if (this.faults.length > 30) this.faults.shift();
  }

  /** Submission intervals include pacing, GPU stalls and missed frames. Never sort on every frame. */
  frame(now = performance.now()): void {
    if (this.lastFrame > 0 && now > this.lastFrame) {
      this.durations[this.count++ % this.durations.length] = now - this.lastFrame;
    }
    this.lastFrame = now;
    if (now - this.windowStart < 1000 || !this.count) return;
    this.samples.push(this.sample());
    if (this.samples.length > 60) this.samples.shift();
    this.count = 0;
    this.windowStart = now;
  }

  snapshot() {
    return { recent: [...this.samples], current: this.sample(), faults: [...this.faults] };
  }

  private sample() {
    const values = this.durations.slice(0, this.count).sort();
    const frameP95Ms = values.length ? Math.round(values[Math.ceil(values.length * 0.95) - 1] * 100) / 100 : null;
    return {
      atMs: Date.now(), backend: this.backend, generation: this.generation,
      frameP95Ms, frameCount: this.count, link: this.getLinkSample?.() ?? null,
    };
  }
}
