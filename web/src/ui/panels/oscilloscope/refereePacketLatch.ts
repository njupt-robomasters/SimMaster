import type { OscilloscopeSample } from '@/contracts';
import type { RefereeSignalDef, ScopePacketDef } from './oscilloscopeTypes';
import {
  getSignalsForPacket,
  quantizeSignalValue,
  resolveSampleSignalValue,
  SCOPE_PACKETS,
} from './refereeSignalCatalog';

interface RefereePacketEntry {
  packet: ScopePacketDef;
  hz: number;
  signals: readonly RefereeSignalDef[];
}

const REFEREE_PACKET_ENTRIES: readonly RefereePacketEntry[] = SCOPE_PACKETS.filter(
  (pkt) => pkt.categoryId === 'referee',
).map((packet) => ({
  packet,
  hz: packet.hz ?? 0,
  signals: getSignalsForPacket(packet.id),
}));

/**
 * Computes the discrete packet tick slot matching native `RefereeLink.cs`
 * (`long slot = nowUs * rate / 1_000_000`), avoiding IEEE-754 floor boundary jitter
 * on rational boundaries such as `1/3` s (3 Hz) or `0.3` s (10 Hz).
 */
export function computeRefereePacketSlot(timestampS: number, hz: number): number {
  return Math.floor(timestampS * hz + 1e-9);
}

/**
 * Protocol-accurate 2027 RoboMaster Referee downlink sample-and-hold simulator:
 * - Periodic packets (`1 Hz`, `3 Hz`, `10 Hz`) update ONLY when their discrete slot advances
 *   (plus immediate update on penalty/warning change for `0x0104`), holding their exact
 *   last transmitted quantized value between ticks (zero-order hold).
 * - Event-triggered packets (`0x0002`, `0x0206`, `0x0207`, `0x0301`) hold their last
 *   transmitted values until their specific protocol trigger event occurs.
 * - Every referee field is quantized through its exact C binary wire type (`uint8`, `uint16`,
 *   `uint32`, `uint64`, `int16`, `float32`, `bool`) before latching.
 * - Non-referee continuous signals (`motor`, `battery`, `capacitor`) pass through untouched.
 */
export class RefereePacketLatch {
  private readonly lastSlotByPacket = new Map<string, number>();
  private readonly latchedValuesByPacket = new Map<string, Record<string, number>>();
  private readonly prevRawByPacket = new Map<string, Record<string, number>>();
  private matchFinishedLatched = false;

  reset(): void {
    this.lastSlotByPacket.clear();
    this.latchedValuesByPacket.clear();
    this.prevRawByPacket.clear();
    this.matchFinishedLatched = false;
  }

  processSample(
    timestampS: number,
    continuousValues: Readonly<Record<string, number>>,
  ): OscilloscopeSample {
    const out: Record<string, number> = { ...continuousValues };
    const rawWrapper: OscilloscopeSample = {
      timestampS,
      values: continuousValues as Record<string, number>,
    };

    for (let eIdx = 0; eIdx < REFEREE_PACKET_ENTRIES.length; eIdx += 1) {
      const entry = REFEREE_PACKET_ENTRIES[eIdx];
      const { packet, hz, signals } = entry;
      const packetId = packet.id;
      let candidate: Record<string, number> | null = null;

      for (let sIdx = 0; sIdx < signals.length; sIdx += 1) {
        const sig = signals[sIdx];
        const rawVal = resolveSampleSignalValue(rawWrapper, sig);
        if (rawVal !== undefined) {
          if (candidate === null) candidate = {};
          candidate[sig.fieldName] = quantizeSignalValue(rawVal, sig);
        }
      }

      const prevLatched = this.latchedValuesByPacket.get(packetId);
      if (candidate === null) {
        if (prevLatched) {
          for (let sIdx = 0; sIdx < signals.length; sIdx += 1) {
            const key = signals[sIdx].fieldName;
            const val = prevLatched[key];
            if (val !== undefined) out[key] = val;
          }
        }
        continue;
      }

      const prevRaw = this.prevRawByPacket.get(packetId);
      let shouldTransmit = false;

      if (hz > 0) {
        const slot = computeRefereePacketSlot(timestampS, hz);
        const lastSlot = this.lastSlotByPacket.get(packetId);
        shouldTransmit = lastSlot === undefined || slot !== lastSlot;

        // Native RefereeLink.cs:89 — 0x0104 referee_warning transmits at 1 Hz AND immediately on penalty change
        if (!shouldTransmit && packetId === '0x0104' && prevLatched) {
          if (
            candidate.level !== prevLatched.level ||
            candidate.offending_robot_id !== prevLatched.offending_robot_id ||
            candidate.count !== prevLatched.count
          ) {
            shouldTransmit = true;
          }
        }

        if (shouldTransmit) {
          this.lastSlotByPacket.set(packetId, slot);
        }
      } else {
        // Event-triggered packet (hz === 0)
        if (prevLatched === undefined) {
          shouldTransmit = true;
          if (
            packetId === '0x0002' &&
            ((candidate.winner ?? 0) !== 0 || continuousValues.game_progress === 5)
          ) {
            this.matchFinishedLatched = true;
          }
        } else {
          shouldTransmit = this.shouldTriggerEventPacket(
            packetId,
            candidate,
            prevLatched,
            prevRaw,
            continuousValues,
          );
        }
      }

      this.prevRawByPacket.set(packetId, candidate);

      if (shouldTransmit) {
        let latched = prevLatched;
        if (!latched) {
          latched = {};
          this.latchedValuesByPacket.set(packetId, latched);
        }
        for (let sIdx = 0; sIdx < signals.length; sIdx += 1) {
          const key = signals[sIdx].fieldName;
          const nextVal = candidate[key];
          if (nextVal !== undefined) {
            latched[key] = nextVal;
            out[key] = nextVal;
          } else {
            const heldVal = latched[key];
            if (heldVal !== undefined) out[key] = heldVal;
          }
        }
      } else if (prevLatched) {
        for (let sIdx = 0; sIdx < signals.length; sIdx += 1) {
          const key = signals[sIdx].fieldName;
          const val = prevLatched[key];
          if (val !== undefined) out[key] = val;
        }
      }
    }

    return {
      timestampS,
      values: out,
    };
  }

  private shouldTriggerEventPacket(
    packetId: string,
    candidate: Readonly<Record<string, number>>,
    prevLatched: Readonly<Record<string, number>>,
    prevRaw: Readonly<Record<string, number>> | undefined,
    continuousValues: Readonly<Record<string, number>>,
  ): boolean {
    switch (packetId) {
      case '0x0002': {
        // Native RefereeLink.cs:76-82 — triggers once when match finishes / winner is decided
        if (this.matchFinishedLatched) return false;
        const matchEnded =
          continuousValues.game_progress === 5 ||
          (candidate.winner !== undefined && candidate.winner !== 0);
        if (matchEnded) {
          this.matchFinishedLatched = true;
          return true;
        }
        return candidate.winner !== undefined && candidate.winner !== prevLatched.winner;
      }
      case '0x0206': {
        // Native RefereeLink.cs:118-127 — triggers ONLY when hurt event / hit_sequence advances
        if (candidate.hit_sequence !== undefined) {
          return candidate.hit_sequence !== prevLatched.hit_sequence;
        }
        return (
          candidate.armor_id !== prevLatched.armor_id ||
          candidate.HP_deduction_reason !== prevLatched.HP_deduction_reason
        );
      }
      case '0x0207': {
        // The first shot and isolated launches can report a measured frequency of zero.
        if (continuousValues['referee.shots'] !== undefined) return continuousValues['referee.shots'] > 0;
        if (candidate.launching_frequency !== undefined) {
          return candidate.launching_frequency > 0;
        }
        return (
          (candidate.initial_speed !== undefined &&
            candidate.initial_speed !== prevRaw?.initial_speed) ||
          (candidate.bullet_type !== undefined &&
            candidate.bullet_type !== prevLatched.bullet_type) ||
          (candidate.shooter_number !== undefined &&
            candidate.shooter_number !== prevLatched.shooter_number)
        );
      }
      case '0x0301': {
        // Triggers on non-empty interaction packet changes
        const hasPayload =
          (candidate.data_cmd_id ?? 0) > 0 || (candidate.user_data_length ?? 0) > 0;
        if (!hasPayload) return false;
        return (
          candidate.data_cmd_id !== prevLatched.data_cmd_id ||
          candidate.sender_id !== prevLatched.sender_id ||
          candidate.receiver_id !== prevLatched.receiver_id ||
          candidate.user_data_length !== prevLatched.user_data_length
        );
      }
      default:
        return false;
    }
  }
}
