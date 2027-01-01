export type NatType = 'cone' | 'symmetric' | 'unknown';

export function isNatType(value: unknown): value is NatType {
  return value === 'cone' || value === 'symmetric' || value === 'unknown';
}

export interface StunServer {
  url: string;
  enabled: boolean;
}
