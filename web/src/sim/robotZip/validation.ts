export interface RobotZipValidationIssue {
  stage: string;
  severity: 'error' | 'warning';
  message: string;
}

export function isFiniteNumber(v: unknown, min = -Infinity, max = Infinity): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}

export function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export function isVec3Array(v: unknown): v is [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    isFiniteNumber(v[0]) &&
    isFiniteNumber(v[1]) &&
    isFiniteNumber(v[2])
  );
}

export function vec3LengthSq(v: [number, number, number]): number {
  return v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
}

export function isSafeRelativePath(path: string): boolean {
  if (!path || path.includes('\\') || path.includes(':') || path.includes('\0')) return false;
  if (path.startsWith('/')) return false;
  const parts = path.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false;
    if (part !== part.replace(/[ .]+$/, '')) return false;
  }
  return true;
}

export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function parseJsonStrict(bytes: Uint8Array, stage: string, errors: RobotZipValidationIssue[]): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(decodeUtf8(bytes)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push({ stage, severity: 'error', message: `${stage} must be a JSON object.` });
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    errors.push({
      stage,
      severity: 'error',
      message: `Invalid JSON in ${stage}: ${err instanceof Error ? err.message : String(err)}`,
    });
    return null;
  }
}
