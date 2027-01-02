export type RobotActionKind = 'momentary' | 'trigger' | 'toggle';

export type RobotActionLabel = string | Readonly<{ 'zh-CN': string; 'en-US': string }>;

export type RobotActionMobileIcon =
  | 'jump'
  | 'fold'
  | 'unfold'
  | 'leg-low'
  | 'leg-mid'
  | 'leg-high'
  | 'stance'
  | 'boost'
  | 'shield'
  | 'action';

export interface RobotControllerActionSpec {
  readonly id: string;
  readonly label: RobotActionLabel;
  readonly kind: RobotActionKind;
  readonly defaultKey: string;
  readonly mobileIcon?: RobotActionMobileIcon;
  readonly activeLabel?: RobotActionLabel;
  readonly group?: string;
  readonly initialActive?: boolean;
}

/** Persisted per-robot action key overrides: `profileId -> actionId -> KeyboardEvent.code`. */
export type RobotActionKeyBindingsMap = Record<string, Record<string, string>>;

const VALID_KINDS = new Set<RobotActionKind>(['momentary', 'trigger', 'toggle']);
const VALID_ICONS = new Set<RobotActionMobileIcon>([
  'jump',
  'fold',
  'unfold',
  'leg-low',
  'leg-mid',
  'leg-high',
  'stance',
  'boost',
  'shield',
  'action',
]);
const ACTION_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const KEY_CODE_RE = /^[A-Za-z0-9]{1,32}$/;

function sanitizeLabel(raw: unknown): RobotActionLabel | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 && trimmed.length <= 48 ? trimmed : null;
  }
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const zh = typeof rec['zh-CN'] === 'string' ? rec['zh-CN'].trim() : '';
    const en = typeof rec['en-US'] === 'string' ? rec['en-US'].trim() : '';
    if (zh.length > 0 && en.length > 0 && zh.length <= 48 && en.length <= 48) {
      return { 'zh-CN': zh, 'en-US': en };
    }
    if (zh.length > 0 && zh.length <= 48) return { 'zh-CN': zh, 'en-US': zh };
    if (en.length > 0 && en.length <= 48) return { 'zh-CN': en, 'en-US': en };
  }
  return null;
}

export function resolveRobotActionLabel(
  label: RobotActionLabel,
  language: 'zh-CN' | 'en-US' | string,
): string {
  if (typeof label === 'string') return label;
  return language === 'en-US' ? label['en-US'] : label['zh-CN'];
}

export function normalizeRobotControllerActions(raw: unknown): RobotControllerActionSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: RobotControllerActionSpec[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= 16) break;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!ACTION_ID_RE.test(id) || seen.has(id)) continue;
    const label = sanitizeLabel(rec.label);
    if (!label) continue;
    const kind = rec.kind as RobotActionKind;
    if (!VALID_KINDS.has(kind)) continue;
    const defaultKey = typeof rec.defaultKey === 'string' ? rec.defaultKey.trim() : '';
    if (!KEY_CODE_RE.test(defaultKey)) continue;
    const activeLabel = rec.activeLabel !== undefined ? sanitizeLabel(rec.activeLabel) ?? undefined : undefined;
    const mobileIcon =
      typeof rec.mobileIcon === 'string' && VALID_ICONS.has(rec.mobileIcon as RobotActionMobileIcon)
        ? (rec.mobileIcon as RobotActionMobileIcon)
        : undefined;
    const group =
      typeof rec.group === 'string' && ACTION_ID_RE.test(rec.group.trim())
        ? rec.group.trim()
        : undefined;
    const initialActive = typeof rec.initialActive === 'boolean' ? rec.initialActive : undefined;
    seen.add(id);
    out.push({
      id,
      label,
      kind,
      defaultKey,
      ...(mobileIcon ? { mobileIcon } : {}),
      ...(activeLabel ? { activeLabel } : {}),
      ...(group ? { group } : {}),
      ...(initialActive !== undefined ? { initialActive } : {}),
    });
  }
  return out;
}

export function resolveRobotActionKeyCode(
  action: RobotControllerActionSpec,
  overrides?: Readonly<Record<string, string>>,
): string {
  const custom = overrides?.[action.id];
  if (typeof custom === 'string' && KEY_CODE_RE.test(custom.trim())) return custom.trim();
  return action.defaultKey;
}
