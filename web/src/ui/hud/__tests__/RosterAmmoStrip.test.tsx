// @vitest-environment jsdom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rosterIcons } from '@/assets/images/rosterIcons';
import { MatchStage, type MatchRobotSnapshot } from '@/contracts';
import type { RosterSlotMeta } from '../hudUtils';
import { OfficialRobotRosterCardItem, sameRosterDisplay } from '../scoreboard/RobotRosterCardItem';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

function makeMeta(robotId: number, slotNumber: number, roleLabel: string): RosterSlotMeta {
  const team = robotId < 100 ? 'red' : 'blue';
  const shortPrefix = team === 'red' ? 'R' : 'B';
  const sideZh = team === 'red' ? '红' : '蓝';
  return {
    robotId,
    team,
    slotNumber,
    shortCode: `${shortPrefix}${slotNumber}`,
    roleLabel,
    fullLabel: `${sideZh} ${slotNumber} ${roleLabel}`,
    supportsLevel: slotNumber === 1 || slotNumber === 3 || slotNumber === 4 || slotNumber === 5,
    iconUrl: rosterIcons[team].infantry,
  };
}

function makeRobot(overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  return {
    robotId: 3,
    team: 'red',
    profileId: 'wheel_leg',
    hp: 200,
    maxHp: 200,
    level: 1,
    experience: 0,
    ammoRemaining: 120,
    ammoReserve: 0,
    currentHeat: 0,
    heatLimit: 100,
    coolingRate: 20,
    chassisPowerWatts: 40,
    chassisPowerLimitWatts: 45,
    superCapEnergyRatio: 1,
    chassisCutSeconds: 0,
    overpowerRemainingSeconds: 0,
    respawnRemainingSeconds: 0,
    respawnTotalSeconds: 15,
    invulnerableSeconds: 0,
    weaknessRemainingSeconds: 0,
    fireLockRemainingSeconds: 0,
    isAlive: true,
    isOnline: true,
    isDisabled: false,
    isHeatLocked: false,
    isRedCardEjected: false,
    yellowCards: 0,
    inSupplyZone: true,
    damageDealt: 0,
    kills: 0,
    rfidMask1: 0,
    rfidMask2: 0,
    buffs: [],
    ...overrides,
  };
}

function renderCardToDom(props: Partial<React.ComponentProps<typeof OfficialRobotRosterCardItem>> & {
  meta: RosterSlotMeta;
  mirrorRight: boolean;
}): HTMLDivElement {
  const html = renderToStaticMarkup(
    React.createElement(OfficialRobotRosterCardItem, {
      isSelected: false,
      isLocalPlayer: false,
      canSeeTeamInfo: true,
      matchStage: MatchStage.InProgress,
      hasRosterMembership: true,
      onHoverStart: () => {},
      onHoverEnd: () => {},
      ...props,
    }),
  );
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}

describe('OfficialRobotRosterCardItem — official red_bullet_bg / blue_bullet_bg ammo strip', () => {
  it.each([3, 103])('outlines only a visible, living and connected protected HP bar for %i', (id) => {
    const meta = makeMeta(id, 3, '步兵');
    const plain = makeRobot({ robotId: id, team: meta.team, hp: 20 });
    const protectedUnit = { ...plain, invulnerableSeconds: 30 };
    const finalTick = { ...protectedUnit, invulnerableSeconds: 0.01 };
    const border = (unit: MatchRobotSnapshot, visible = true) =>
      renderCardToDom({ meta, unit, mirrorRight: id > 100, canSeeTeamInfo: visible })
        .querySelector(`[data-roster-invulnerable="${id}"]`);
    expect(border(plain)).toBeNull();
    expect(border(protectedUnit)?.getAttribute('stroke')).toBe('#FFD866');
    expect(border(finalTick)).not.toBeNull();
    expect(border(protectedUnit, false)).toBeNull();
    expect(border({ ...protectedUnit, isOnline: false })).toBeNull();
    expect(border({ ...protectedUnit, isAlive: false, hp: 0 })).toBeNull();
    expect(border({ ...protectedUnit, isRedCardEjected: true })).toBeNull();
    expect(sameRosterDisplay(plain, protectedUnit)).toBe(false);
    expect(sameRosterDisplay(protectedUnit, finalTick)).toBe(true);
    expect(sameRosterDisplay(finalTick, plain)).toBe(false);
  });

  it('renders red infantry with open left-to-right fade fill, inner-right slanted fade bracket path, and ZERO bottom underline <line>', () => {
    const meta = makeMeta(3, 3, '步兵');
    const unit = makeRobot({ robotId: 3, team: 'red', ammoRemaining: 150 });
    const dom = renderCardToDom({ meta, unit, mirrorRight: false });

    const ammoGroup = dom.querySelector('[data-roster-ammo-bar="3"]')!;
    expect(ammoGroup).not.toBeNull();

    // No full-width horizontal underline <line> anywhere in the ammo strip
    expect(ammoGroup.querySelectorAll('line')).toHaveLength(0);

    // Open faded background polygon: uses directional fill gradient with stroke="none"
    const bgPoly = ammoGroup.querySelector<SVGPolygonElement>('[data-ammo-bg-fill="red"]')!;
    expect(bgPoly).not.toBeNull();
    expect(bgPoly.getAttribute('fill')).toBe('url(#rc-ammo-fill-3)');
    expect(bgPoly.getAttribute('stroke')).toBe('none');

    const fillGrad = dom.querySelector('#rc-ammo-fill-3')!;
    expect(fillGrad).not.toBeNull();
    expect(fillGrad.getAttribute('x1')).toBe('0');
    expect(fillGrad.getAttribute('x2')).toBe('1');
    const fillStops = Array.from(fillGrad.querySelectorAll('stop'));
    expect(fillStops[0].getAttribute('offset')).toBe('0%');
    expect(fillStops[0].getAttribute('stop-opacity')).toBe('0');
    expect(fillStops[fillStops.length - 1].getAttribute('offset')).toBe('100%');
    expect(fillStops[fillStops.length - 1].getAttribute('stop-color')).toBe('#1E1418');
    expect(fillStops[fillStops.length - 1].getAttribute('stop-opacity')).toBe('0.68');

    // Subtle official single-side inner-right slanted fade hairline bracket (0.9px, restrained non-glaring opacity)
    const bracketPath = ammoGroup.querySelector<SVGPathElement>('[data-ammo-bracket="red"]')!;
    expect(bracketPath).not.toBeNull();
    expect(bracketPath.getAttribute('fill')).toBe('none');
    expect(bracketPath.getAttribute('stroke')).toBe('url(#rc-ammo-stroke-3)');
    expect(bracketPath.getAttribute('stroke-width')).toBe('0.9');
    expect(bracketPath.getAttribute('d')).toBe('M 56.4 63 L 87.5 63 L 91.8 80.5 L 56.4 80.5');

    const strokeGrad = dom.querySelector('#rc-ammo-stroke-3')!;
    expect(strokeGrad).not.toBeNull();
    expect(strokeGrad.getAttribute('x1')).toBe('0');
    expect(strokeGrad.getAttribute('x2')).toBe('1');
    const strokeStops = Array.from(strokeGrad.querySelectorAll('stop'));
    expect(strokeStops[0].getAttribute('offset')).toBe('0%');
    expect(strokeStops[0].getAttribute('stop-opacity')).toBe('0');
    expect(strokeStops[strokeStops.length - 1].getAttribute('stop-color')).toBe('#B83B40');
    expect(strokeStops[strokeStops.length - 1].getAttribute('stop-opacity')).toBe('0.62');

    // 17mm icon and ammo text stay intact
    expect(ammoGroup.querySelector('[data-ammo-icon="17mm"]')).not.toBeNull();
    expect(ammoGroup.querySelector('[data-ammo-nofire="true"]')).toBeNull();
    expect(ammoGroup.textContent).toContain('150');
  });

  it('renders blue infantry as exact horizontal mirror with right-to-left fade fill and muted no-fire hairline bracket path', () => {
    const meta = makeMeta(103, 3, '步兵');
    const unit = makeRobot({ robotId: 103, team: 'blue', ammoRemaining: 0 });
    const dom = renderCardToDom({ meta, unit, mirrorRight: true });

    const ammoGroup = dom.querySelector('[data-roster-ammo-bar="103"]')!;
    expect(ammoGroup).not.toBeNull();

    // Direct children of ammoGroup must contain ZERO horizontal underline <line> (only <line> is inside ⊘ no-fire icon)
    const directLines = Array.from(ammoGroup.children).filter(
      (el) => el.tagName.toLowerCase() === 'line',
    );
    expect(directLines).toHaveLength(0);
    expect(ammoGroup.querySelector('[data-ammo-nofire="true"]')).not.toBeNull();

    // Right-to-left open fade fill (transparent at outer-right, subtle dark slate at inner-left)
    const bgPoly = ammoGroup.querySelector<SVGPolygonElement>('[data-ammo-bg-fill="blue"]')!;
    expect(bgPoly.getAttribute('fill')).toBe('url(#rc-ammo-fill-103)');
    expect(bgPoly.getAttribute('stroke')).toBe('none');

    const fillGrad = dom.querySelector('#rc-ammo-fill-103')!;
    expect(fillGrad.getAttribute('x1')).toBe('1');
    expect(fillGrad.getAttribute('x2')).toBe('0');
    const fillStops = Array.from(fillGrad.querySelectorAll('stop'));
    expect(fillStops[0].getAttribute('stop-opacity')).toBe('0');
    expect(fillStops[fillStops.length - 1].getAttribute('stop-color')).toBe('#10161E');
    expect(fillStops[fillStops.length - 1].getAttribute('stop-opacity')).toBe('0.68');

    // Inner-left slanted fade hairline bracket: exact mirror across x=48 (96 - 56.4 = 39.6, 96 - 87.5 = 8.5, 96 - 91.8 = 4.2)
    const bracketPath = ammoGroup.querySelector<SVGPathElement>('[data-ammo-bracket="blue"]')!;
    expect(bracketPath.getAttribute('fill')).toBe('none');
    expect(bracketPath.getAttribute('stroke')).toBe('url(#rc-ammo-stroke-103)');
    expect(bracketPath.getAttribute('stroke-width')).toBe('0.9');
    expect(bracketPath.getAttribute('d')).toBe('M 39.6 63 L 8.5 63 L 4.2 80.5 L 39.6 80.5');

    const strokeGrad = dom.querySelector('#rc-ammo-stroke-103')!;
    expect(strokeGrad.getAttribute('x1')).toBe('1');
    expect(strokeGrad.getAttribute('x2')).toBe('0');
    const strokeStops = Array.from(strokeGrad.querySelectorAll('stop'));
    expect(strokeStops[0].getAttribute('stop-opacity')).toBe('0');
    expect(strokeStops[strokeStops.length - 1].getAttribute('stop-color')).toBe('#2596CC');
    expect(strokeStops[strokeStops.length - 1].getAttribute('stop-opacity')).toBe('0.36');

    expect(ammoGroup.querySelector('[data-ammo-icon="17mm"]')).not.toBeNull();
    expect(ammoGroup.textContent).toContain('0');
  });

  it('preserves 42mm hero icon and keeps unjoined, offline, and engineer cards without an ammo strip', () => {
    const heroDom = renderCardToDom({
      meta: makeMeta(1, 1, '重装'),
      unit: makeRobot({ robotId: 1, team: 'red', ammoRemaining: 24 }),
      mirrorRight: false,
    });
    expect(heroDom.querySelector('[data-ammo-icon="42mm"]')).not.toBeNull();
    expect(heroDom.querySelector('[data-ammo-bracket="red"]')).not.toBeNull();
    expect(heroDom.textContent).toContain('24');

    const unjoinedDom = renderCardToDom({
      meta: makeMeta(4, 4, '步兵'),
      unit: undefined,
      mirrorRight: false,
    });
    expect(unjoinedDom.querySelector('[data-roster-ammo-bar]')).toBeNull();
    expect(unjoinedDom.querySelector('#rc-ammo-fill-4')).toBeNull();
    expect(unjoinedDom.textContent).toContain('未参战');

    // Unjoined (`未参战`) cards must stay 100% opaque solid dark matte charcoal — ZERO semi-transparency!
    const unjoinedBtn = unjoinedDom.querySelector<HTMLButtonElement>('[data-roster-card="4"]')!;
    expect(unjoinedBtn.style.opacity).toBe('1');
    expect(unjoinedBtn.className).not.toMatch(/\bopacity-(?:[1-8]\d|9[0-5]|0)\b/);

    const bodyStops = Array.from(unjoinedDom.querySelectorAll('#rc-body-4 stop'));
    expect(bodyStops).toHaveLength(2);
    for (const stop of bodyStops) {
      expect(stop.getAttribute('stop-opacity')).toBe('1');
    }

    const silhouetteImg = unjoinedDom.querySelector('image')!;
    expect(silhouetteImg.getAttribute('opacity')).toBe('1');

    const unjoinedPolys = Array.from(unjoinedDom.querySelectorAll('polygon'));
    for (const poly of unjoinedPolys) {
      expect(poly.getAttribute('fill') ?? '').not.toContain('rgba(');
      expect(poly.getAttribute('stroke') ?? '').not.toContain('rgba(');
    }

    const unjoinedBadgeRect = unjoinedDom.querySelector('[data-roster-unjoined-badge="true"] rect')!;
    expect(unjoinedBadgeRect.getAttribute('fill')).not.toContain('rgba(');
    expect(unjoinedBadgeRect.getAttribute('stroke')).not.toContain('rgba(');

    const offlineDom = renderCardToDom({
      meta: makeMeta(104, 4, '步兵'),
      unit: makeRobot({ robotId: 104, team: 'blue', isOnline: false, damageDealt: 10 }),
      mirrorRight: true,
    });
    expect(offlineDom.querySelector('[data-roster-ammo-bar]')).toBeNull();
    expect(offlineDom.textContent).toContain('离线');

    const engineerDom = renderCardToDom({
      meta: makeMeta(2, 2, '工程'),
      unit: makeRobot({ robotId: 2, team: 'red', ammoRemaining: 0 }),
      mirrorRight: false,
    });
    expect(engineerDom.querySelector('[data-roster-ammo-bar]')).toBeNull();
  });
});
