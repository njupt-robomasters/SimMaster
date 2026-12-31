import {
  DEFAULT_BLUE_3V3_FORMATION,
  DEFAULT_RED_3V3_FORMATION,
  createDefaultMatchFormations,
  formations3v3Equal,
  normalizeTeam3v3Formation,
  normalizeTeamFormation,
  type MatchStartingFormations,
  type Team3v3StartingFormation,
} from '@/contracts';

function cloneStartingFormations(
  formations: MatchStartingFormations,
): MatchStartingFormations {
  return {
    red: { ...formations.red },
    blue: { ...formations.blue },
    ...(formations.red3v3 ? { red3v3: { ...formations.red3v3 } } : {}),
    ...(formations.blue3v3 ? { blue3v3: { ...formations.blue3v3 } } : {}),
  };
}

export function sanitizeStartingFormations(
  raw: unknown,
  fallback: MatchStartingFormations = createDefaultMatchFormations(),
): MatchStartingFormations {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return cloneStartingFormations(fallback);
  }
  const obj = raw as { red?: unknown; blue?: unknown; red3v3?: unknown; blue3v3?: unknown };
  const red3v3 =
    obj.red3v3 && typeof obj.red3v3 === 'object' && !Array.isArray(obj.red3v3)
      ? normalizeTeam3v3Formation('red', obj.red3v3 as Partial<Team3v3StartingFormation>)
      : undefined;
  const blue3v3 =
    obj.blue3v3 && typeof obj.blue3v3 === 'object' && !Array.isArray(obj.blue3v3)
      ? normalizeTeam3v3Formation('blue', obj.blue3v3 as Partial<Team3v3StartingFormation>)
      : undefined;
  return {
    red: normalizeTeamFormation(
      'red',
      obj.red && typeof obj.red === 'object' && !Array.isArray(obj.red)
        ? (obj.red as Partial<MatchStartingFormations['red']>)
        : fallback.red,
    ),
    blue: normalizeTeamFormation(
      'blue',
      obj.blue && typeof obj.blue === 'object' && !Array.isArray(obj.blue)
        ? (obj.blue as Partial<MatchStartingFormations['blue']>)
        : fallback.blue,
    ),
    ...(red3v3 && !formations3v3Equal(red3v3, DEFAULT_RED_3V3_FORMATION) ? { red3v3 } : {}),
    ...(blue3v3 && !formations3v3Equal(blue3v3, DEFAULT_BLUE_3V3_FORMATION) ? { blue3v3 } : {}),
  };
}
