// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { getExperienceThreshold2027, RefereeBuffKind, RefereeBuffSource } from '@/sim/referee/RuleSet2027';
import { createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { BottomLeftStatusPanel } from '../../BottomLeftStatusPanel';
import { computeModuleStatus11, formatOfficialBuffItems } from '../../hudUtils';
import { computeDiagnosticModules } from '../../overlays/TildeDiagnosticsModal';
import { robotStatusDisplay } from '../robotStatus';

const { mount, unmount } = createUiTestRoot();
const base = new RefereeEngine2027('rmuc2027_7v7', () => 0.5).getSnapshot();
const match = { ...base, stage: MatchStage.InProgress };
const infantry = match.robots.find((r) => r.robotId === 3)!;
const heavy = match.robots.find((r) => r.robotId === 1)!;
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); });
afterEach(async () => { await unmount(); vi.unstubAllGlobals(); });

describe('RMUC Table 5-13 assembly and progression', () => {
  it.each([[0, 5], [1, 5], [2, 7], [3, 10], [4, 10]])(
    'assembly level %i stops the experience indicator at level %i',
    (assemblyLevel, cap) => {
      const current = { ...match, redAssemblyLevel: assemblyLevel };
      const experience = getExperienceThreshold2027(match.arenaId, cap);
      const atCap = robotStatusDisplay({ ...infantry, level: cap, experience }, current, 0);
      expect(atCap.showLevel).toBe(true);
      expect(atCap.showExperience).toBe(false);
      expect(atCap.expInfo.label).not.toContain('/');
      expect(atCap.expInfo.ratio).toBe(1);
      const below = robotStatusDisplay({ ...infantry, level: cap - 1, experience: experience - 1 }, current, 0);
      expect(below.showExperience).toBe(true);
      expect(below.expInfo.nextThreshold).toBe(experience);
      expect(below.expInfo.ratio).toBeLessThan(1);
    },
  );

  it('does not use the opposing team’s assembly or publish levels for a custom override', () => {
    const current = { ...match, redAssemblyLevel: 3, blueAssemblyLevel: 0 };
    const blue = { ...infantry, robotId: 103, team: 'blue' as const, level: 5 };
    expect(robotStatusDisplay(blue, current, 0).showExperience).toBe(false);
    expect(robotStatusDisplay({ ...infantry, level: 5 }, current, 0).showExperience).toBe(true);
    expect(robotStatusDisplay({ ...infantry, hasCustomPerformanceOverride: true }, current, 0).showLevel).toBe(false);
    expect(robotStatusDisplay(infantry, { ...match, arenaId: 'rmul2027_3v3' }, 0).showLevel).toBe(false);
  });

  it('hides unadapted heavy ore assembly level and launcher status UI while omitting experience bar for Heavy', async () => {
    for (const [assembly, installed] of [
      [2, false], [3, false], [3, true],
    ] as const) {
      const current = { ...match, redAssemblyLevel: assembly };
      const robot = { ...heavy, heavyUnlocked: assembly >= 3, heavyInstalled: installed };
      const host = await mount(<BottomLeftStatusPanel robot={robot} snapshot={current} />);
      expect(host.textContent).not.toContain(`装配 ${assembly} 级`);
      expect(host.textContent).not.toContain('42mm 未解锁');
      expect(host.textContent).not.toContain('42mm 已解锁');
      expect(host.textContent).not.toContain('42mm 已安装');
      expect(host.textContent).not.toContain('经验');
      expect(robotStatusDisplay(robot, current, 0).showExperience).toBe(false);
    }
  });
});

describe('referee equipment, combat and buffs', () => {
  it('uses the match timer rather than text to detect combat until expiry', () => {
    const fighting = robotStatusDisplay({ ...infantry, outOfCombatSeconds: 0.001 }, match, 0);
    expect(fighting.isInCombat).toBe(true);
    expect(fighting.statusMeta.text).toContain('1s');
    expect(robotStatusDisplay(infantry, match, 0).isInCombat).toBe(false);
  });

  it('distinguishes a missing shooter module from a healthy one with no firing permission', () => {
    const missing = { ...infantry, shooterPowerOn: false, shooterOffline: true };
    const modules = computeModuleStatus11(missing, match);
    expect(modules.find((m) => m.key === 'modules')?.state).toBe('warning');
    expect(modules.find((m) => m.key === 'shooter')?.state).toBe('fault');
    expect(computeDiagnosticModules(missing).find((m) => m.key === 'speedMonitor')?.online).toBe(false);
    const healthy = { ...missing, shooterOffline: false };
    expect(computeDiagnosticModules(healthy).find((m) => m.key === 'speedMonitor')?.online).toBe(true);
  });

  it('compares cooling multipliers to the unbuffed rate and keeps the strongest passive defense', () => {
    const timed = { remainingSeconds: 5, totalSeconds: 20 };
    const passive = { ...timed, isSustainedActive: true };
    const items = formatOfficialBuffItems({
      ...infantry, baseCoolingRate: 20, coolingRate: 60,
      buffs: [
        { ...passive, kind: RefereeBuffKind.Defense, sourceCode: RefereeBuffSource.Assembly, value: 0.25 },
        { ...timed, kind: RefereeBuffKind.Defense, sourceCode: RefereeBuffSource.HeavyProtection, value: 0.50 },
        { ...passive, kind: RefereeBuffKind.CoolingMultiplier, sourceCode: RefereeBuffSource.SentryPosture, value: 3 },
        { ...timed, kind: RefereeBuffKind.CoolingBonus, value: 45 },
        { ...timed, kind: RefereeBuffKind.Attack, value: 1.25 },
      ],
    });
    expect(items.filter((item) => item.icon === 'defense')).toHaveLength(1);
    expect(items.find((item) => item.icon === 'defense')?.valueText).toBe('50%');
    expect(items.find((item) => item.icon === 'cooling')?.valueText).toBe('+45/s');
    expect(items.find((item) => item.icon === 'attack')?.valueText).toBe('×1.25');
  });
});
