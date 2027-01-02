/**
 * Exact 1:1 SimMaster native `TacticalTheme.axaml` color palette.
 */
export const SM_THEME = {
  obsidian: '#070B12',
  surface: 'rgba(15, 22, 34, 0.80)',
  surfaceDeep: 'rgba(11, 16, 26, 0.92)',
  surfacePopover: 'rgba(11, 18, 31, 0.95)',
  surfaceElevated: 'rgba(23, 34, 51, 0.90)',
  surfaceCard: 'rgba(10, 17, 29, 0.72)',
  surfaceInset: 'rgba(7, 12, 21, 0.56)',
  consoleSurface: 'rgba(24, 29, 37, 0.93)',
  consoleBorder: '#4B5B70',
  border: '#334964',
  borderBright: '#4A6B92',
  borderPill: '#3888C5',
  borderSoft: '#24354B',
  divider: '#253852',
  red: '#E63946',
  redBright: '#FF4D5A',
  redTeam: '#EE3026',
  blue: '#00B4D8',
  blueCyan: '#38C8E8',
  blueTeam: '#18A6E8',
  blueBright: '#7CE6FC',
  roomAuthority: '#E09F5A',
  roomMember: '#9EB5CE',
  amber: '#F4A261',
  gold: '#F4C461',
  green: '#2ECC71',
  greenBright: '#36D97C',
  refereeGreen: '#3AA886',
  propsAmber: '#D69848',
  textPrimary: '#F1F6FC',
  textSecondary: '#95ABC6',
  textDim: '#5F7591',
} as const;

/**
 * Resolves live FPS color relative to the configured FPS cap (`30 / 60 / 120 / 0=unlimited`):
 * - Green (`#36D97C`): meets target cap (`>= min(cap - 2, floor(cap * 0.90))`; `>= 54` when unlimited)
 * - Amber (`#F4C461`): moderate drop (`>= cap * 0.65`; `>= 30` when unlimited) or unmeasured
 * - Red (`#E63946`): severe drop (`< cap * 0.65`; `< 30` when unlimited)
 */
export function getFpsStatusColor(fps: number, fpsLimit: number): string {
  if (!Number.isFinite(fps) || fps <= 0.5) return SM_THEME.gold;
  const rounded = Math.round(fps);
  if (fpsLimit > 0) {
    const greenFloor = Math.min(fpsLimit - 2, Math.floor(fpsLimit * 0.9));
    if (rounded >= greenFloor) return SM_THEME.greenBright;
    if (rounded >= fpsLimit * 0.65) return SM_THEME.gold;
    return SM_THEME.red;
  }
  if (rounded >= 54) return SM_THEME.greenBright;
  if (rounded >= 30) return SM_THEME.gold;
  return SM_THEME.red;
}

type ActionColor = { bg: string; border: string; fg: string; bold?: boolean };

const ACTIVE_ACTION: ActionColor = { bg: 'rgba(0, 180, 216, 0.24)', border: SM_THEME.blue, fg: '#FFFFFF' };
const ACTION_COLORS = {
  primary: { bg: '#009EC0', border: '#7EE7FC', fg: '#060B12', bold: true },
  secondary: { bg: 'rgba(30, 47, 68, 0.85)', border: '#364D68', fg: '#F1F7FD' },
  ghost: { bg: 'rgba(17, 26, 41, 0.72)', border: '#334A66', fg: SM_THEME.textPrimary },
  danger: { bg: 'rgba(217, 54, 68, 0.20)', border: SM_THEME.red, fg: '#FF8C96' },
  amber: { bg: '#EE9B52', border: '#FFD0A3', fg: '#080D15', bold: true },
  success: { bg: 'rgba(46, 204, 113, 0.24)', border: SM_THEME.greenBright, fg: '#E8FFF2', bold: true },
} satisfies Record<string, ActionColor>;

export type ActionVariant = keyof typeof ACTION_COLORS;

export function actionColors(variant: ActionVariant, active: boolean): ActionColor {
  return active && (variant === 'secondary' || variant === 'ghost') ? ACTIVE_ACTION : ACTION_COLORS[variant];
}
