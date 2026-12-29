/** ICE can observe mapping behavior, but not the filtering policy of a cone NAT. */
export type NatType = 'cone' | 'symmetric' | 'unknown';
export type NatSummary = Partial<Record<NatType, number>>;

export function isNatType(value: unknown): value is NatType {
  return value === 'cone' || value === 'symmetric' || value === 'unknown';
}

export interface StunProbeResult {
  url: string;
  reachable: boolean;
  elapsedMs: number;
  address: string | null;
  port: number | null;
  error: string | null;
}

export interface NatCandidateError {
  url: string;
  errorCode: number;
  errorText: string;
}

/** Local diagnostics. Only natType and aggregate counts belong in room messages. */
export interface NatReport {
  /** Live UI snapshot, excluded from the result cache and network announcements. */
  probing?: boolean;
  natType: NatType;
  missingEvidence?: 'no-reply' | 'single-server' | 'no-common-socket';
  relayPending?: boolean;
  stunResults: StunProbeResult[];
  hasPublicIPv6: boolean;
  /** null when no TURN server was configured. */
  relayAvailable: boolean | null;
  /** null when ICE did not expose comparable mappings from two STUN servers. */
  mappingConsistent: boolean | null;
  iceCandidateErrors: NatCandidateError[];
  measuredAtMs: number;
}
