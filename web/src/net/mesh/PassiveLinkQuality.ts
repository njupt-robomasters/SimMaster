import type { LinkLossTier } from './OverlayTopologyModel';

interface Sample {
  received: number;
  confirmed: number;
  loss: number;
}

/** Piggyback a counter and the last direct counter seen on the existing unordered periodic LSAs.
 * Flooded LSAs never qualify. Traffic in only one direction cannot keep a route healthy. */
export class PassiveLinkQuality {
  private readonly peers = new Map<string, Sample>();
  private sent = 0;

  begin(peerId: string): void {
    this.peers.set(peerId, { received: 0, confirmed: this.sent, loss: 0 });
  }

  end(peerId: string): void { this.peers.delete(peerId); }
  clear(): void { this.peers.clear(); }

  observe(peerId: string, pulse: number, echo: number): void {
    const sample = this.peers.get(peerId);
    if (!sample || pulse <= sample.received) return;
    if (echo > sample.confirmed && echo <= this.sent) sample.confirmed = echo;
    if (sample.received > 0) {
      const gap = pulse - sample.received;
      sample.loss = 0.65 * sample.loss + 0.35 * (1 - 1 / gap);
    }
    sample.received = pulse;
  }

  next() {
    return { pulse: ++this.sent, echoOf: (id: string) => this.peers.get(id)?.received ?? 0 };
  }

  tier(peerId: string): LinkLossTier {
    const sample = this.peers.get(peerId);
    if (!sample) return 0;
    if (this.sent - sample.confirmed >= 3 || sample.loss >= 0.45) return 3;
    if (sample.loss >= 0.15) return 2;
    return sample.loss >= 0.02 ? 1 : 0;
  }
}
