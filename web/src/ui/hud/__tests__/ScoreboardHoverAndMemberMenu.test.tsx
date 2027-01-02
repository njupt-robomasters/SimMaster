// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArenaId, MatchSnapshot } from '@/contracts';
import { RefereeBuffKind, RefereeBuffSource, RefereeEngine2027 } from '@/sim';
import { buildHudMembersByRobotId } from '@/ui/arena/room/roomMemberLinks';
import { getRosterForArena } from '@/ui/hud/hudUtils';
import { RobotPrecisionRefereeMenu } from '@/ui/hud/scoreboard/RobotPrecisionRefereeMenu';
import { ScoreboardPopovers } from '@/ui/hud/scoreboard/ScoreboardPopovers';
import { deriveCanInspectRobotTelemetry, TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';
import {
  TEST_PERF_STATS,
  TEST_RENDER_STATS,
  click,
  createUiTestRoot,
  dispatchMouse,
  makeRoomMember,
  mockNavigatorLanguage,
  resetAppStore,
} from '@/test';

const { mount, unmount } = createUiTestRoot();
let restoreLanguage: (() => void) | null = null;

function makeRefereeSnapshot(arenaId: ArenaId = 'rmuc2027_7v7', onlineIds: readonly number[] = []): MatchSnapshot {
  const ref = new RefereeEngine2027(arenaId, Math.random, { defaultRobotsOffline: true });
  for (const id of onlineIds) {
    ref.setRobotOnline(id, true);
  }
  return ref.getSnapshot();
}

beforeEach(() => {
  restoreLanguage = mockNavigatorLanguage('zh-CN');
  resetAppStore('zh-CN');
});

afterEach(async () => {
  await unmount();
  restoreLanguage?.();
  restoreLanguage = null;
  vi.restoreAllMocks();
  resetAppStore();
});

describe('Scoreboard hover card telemetry privacy and member menu permissions', () => {
  it('renders compact idle hover card for spectators and single-line unoccupied hint for combatants', async () => {
    const snap = makeRefereeSnapshot('rmuc2027_7v7', []);

    const specEl = await mount(
      <TopScoreboardBar
        snapshot={snap}
        viewerTeam="spectator"
        localRobotId={null}
        isSpectator
        canManageRoom
        renderStats={TEST_RENDER_STATS}
        perf={TEST_PERF_STATS}
        collapsed={false}
        onToggleCollapse={() => {}}
      />,
    );
    dispatchMouse(specEl.querySelector<HTMLButtonElement>('[data-roster-card="1"]')!, 'mouseover');
    const specPopup = specEl.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
    expect(specPopup.querySelector('[data-hover-seat-status]')?.textContent).toBe('空闲');
    expect(specPopup.querySelector('[data-hover-unoccupied]')).toBeNull();
    expect(specPopup.querySelector('[data-hover-referee-telemetry="true"]')).not.toBeNull();
    await unmount();

    const playerEl = await mount(
      <TopScoreboardBar
        snapshot={snap}
        viewerTeam="red"
        localRobotId={3}
        isSpectator={false}
        canManageRoom={false}
        assistInfoEnhanced={false}
        renderStats={TEST_RENDER_STATS}
        perf={TEST_PERF_STATS}
        collapsed={false}
        onToggleCollapse={() => {}}
      />,
    );
    dispatchMouse(playerEl.querySelector<HTMLButtonElement>('[data-roster-card="1"]')!, 'mouseover');
    const playerPopup = playerEl.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
    expect(playerPopup.querySelector('[data-hover-seat-status]')?.textContent).toBe('空闲');
    const unocc = playerPopup.querySelector<HTMLElement>('[data-hover-unoccupied="true"]')!;
    expect(unocc.textContent).toBe('暂无操作手');
    expect(unocc.className).not.toContain('border');
    expect(playerPopup.querySelector('[data-hover-referee-telemetry]')).toBeNull();
  });

  it('enforces robot hover telemetry privacy gate and omits buff readouts across roles', async () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.addBuff(3, {
      kind: RefereeBuffKind.Defense,
      value: 0.5,
      remainingSeconds: 20,
      source: 'fortress',
      sourceCode: RefereeBuffSource.Fortress,
      isSustainedActive: false,
    });
    const snapshot = ref.getSnapshot();
    const red3Meta = getRosterForArena('rmuc2027_7v7', 'red').find((m) => m.robotId === 3)!;

    expect(
      deriveCanInspectRobotTelemetry({ assistInfoEnhanced: true, isSpectator: false, viewerTeam: 'red', localRobotId: 3 }),
    ).toBe(true);
    expect(
      deriveCanInspectRobotTelemetry({ assistInfoEnhanced: false, isSpectator: true, viewerTeam: 'spectator', localRobotId: null }),
    ).toBe(true);
    expect(
      deriveCanInspectRobotTelemetry({ assistInfoEnhanced: false, isSpectator: false, viewerTeam: 'red', localRobotId: 3 }),
    ).toBe(false);
    expect(
      deriveCanInspectRobotTelemetry({ assistInfoEnhanced: false, isSpectator: false, viewerTeam: 'blue', localRobotId: 103 }),
    ).toBe(false);

    const hostContainer = await mount(
      <ScoreboardPopovers
        snapshot={snapshot}
        canManageRoom
        canInspectTelemetry
        localRobotId={3}
        hoverInfo={{ meta: red3Meta, pos: { left: 120, top: 100 } }}
        ctxMenu={null}
        valEditor={null}
        roundEditor={null}
        onCloseCtxMenu={() => {}}
        onCloseValEditor={() => {}}
        onCloseRoundEditor={() => {}}
        onValDraftChange={() => {}}
        onCommitValEditor={() => {}}
        onRoundEditorChange={() => {}}
        onCommitRoundEditor={() => {}}
      />,
    );
    const hostPopup = hostContainer.querySelector('[data-robot-hover-popup]')!;
    expect(hostPopup.textContent).toMatch(/功率上限|Power limit/);
    expect(hostPopup.textContent).toMatch(/每秒冷却|Cooling rate/);
    expect(hostPopup.textContent).toMatch(/热量上限|Heat limit/);
    expect(hostPopup.textContent).not.toContain('增益');
    await unmount();

    const specContainer = await mount(
      <TopScoreboardBar
        snapshot={snapshot}
        viewerTeam="spectator"
        localRobotId={null}
        isSpectator
        canManageRoom={false}
        renderStats={TEST_RENDER_STATS}
        perf={TEST_PERF_STATS}
        collapsed={false}
        onToggleCollapse={() => {}}
      />,
    );
    dispatchMouse(specContainer.querySelector<HTMLButtonElement>('[data-roster-card="3"]')!, 'mouseover');
    const specPopup = specContainer.querySelector('[data-robot-hover-popup]')!;
    expect(specPopup.textContent).not.toContain('增益');
    await unmount();

    const playerContainer = await mount(
      <TopScoreboardBar
        snapshot={snapshot}
        viewerTeam="red"
        localRobotId={3}
        isSpectator={false}
        canManageRoom={false}
        assistInfoEnhanced={false}
        renderStats={TEST_RENDER_STATS}
        perf={TEST_PERF_STATS}
        collapsed={false}
        onToggleCollapse={() => {}}
      />,
    );
    for (const rid of ['3', '103']) {
      dispatchMouse(playerContainer.querySelector<HTMLButtonElement>(`[data-roster-card="${rid}"]`)!, 'mouseover');
      const playerPopup = playerContainer.querySelector('[data-robot-hover-popup]')!;
      expect(playerPopup.querySelector('[data-hover-referee-telemetry]')).toBeNull();
      expect(playerPopup.textContent).not.toContain('血量');
      expect(playerPopup.textContent).not.toContain('热量');
      expect(playerPopup.textContent).not.toContain('冷却');
      expect(playerPopup.textContent).not.toContain('功率');
      expect(playerPopup.textContent).not.toContain('弹量');
      expect(playerPopup.textContent).not.toContain('增益');
    }
  });

  it('hides scoreboard member actions targeting self or host and binds guest actions to the verified occupant', async () => {
    const arena = 'rmuc2027_7v7';
    const snapshot = new RefereeEngine2027(arena).getSnapshot();
    const action = vi.fn();
    const host = makeRoomMember({
      uid: '100000000003',
      displayName: 'HostPlayer',
      robotId: 3,
      isAdmin: false,
    });
    const guest = makeRoomMember({
      uid: '100000000103',
      displayName: 'GuestPlayer',
      robotId: 103,
      joinSeq: 2,
      isAdmin: false,
      connectionPath: 'lan',
    });

    const renderMenu = (selfUid: string, target: typeof host) => {
      const members = buildHudMembersByRobotId({
        members: [host, { ...guest, isAdmin: selfUid === guest.uid }],
        selfUid,
        hostUid: host.uid,
        ownerUid: host.uid,
      });
      const meta = getRosterForArena(arena, target === host ? 'red' : 'blue').find(
        (m) => m.robotId === target.robotId,
      )!;
      return (
        <RobotPrecisionRefereeMenu
          ctxMenu={{ meta, pos: { left: 100, top: 100 } }}
          unit={snapshot.robots.find((r) => r.robotId === target.robotId)}
          member={members.get(target.robotId)}
          localRobotId={selfUid === host.uid ? host.robotId : guest.robotId}
          onClose={() => {}}
          onMemberAction={action}
        />
      );
    };

    const el = await mount(renderMenu(host.uid, host));
    expect(el.querySelector('[data-member-action]')).toBeNull();
    await mount(renderMenu(guest.uid, host));
    expect(el.querySelector('[data-member-action]')).toBeNull();
    await mount(renderMenu(guest.uid, guest));
    expect(el.querySelector('[data-member-action]')).toBeNull();
    expect(action).not.toHaveBeenCalled();

    await mount(renderMenu(host.uid, guest));
    const toggle = el.querySelector<HTMLButtonElement>('[data-member-action="toggle-admin"]')!;
    const kick = el.querySelector<HTMLButtonElement>('[data-member-action="kick"]')!;
    expect(toggle.textContent).toBe('设为管理员');
    await click(toggle);
    await click(kick);
    expect(action.mock.calls).toEqual([
      ['toggle-admin', 103, guest.uid],
      ['kick', 103, guest.uid],
    ]);
  });
});
