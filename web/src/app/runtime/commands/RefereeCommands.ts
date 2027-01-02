import { MatchStage, type MatchSnapshot, type RenderPropState } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { formatRefereeNotice } from '@/i18n/formatRefereeNotice';
import { logUserAction } from '@/logging';
import { buildMatchTickFromSnapshot, FieldDevice, FieldOperation, type PropPoseStateMsg } from '@/net';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import type { ArenaPropLocateTarget } from '@/sim';
import { useAppStore } from '@/store';
import type { AppCommandBus } from '@/store/types';
import type { RuntimeCommandRegistrarDeps } from '../RuntimeCommandRegistrar';

type HostSession = Pick<RuntimeCommandRegistrarDeps, 'session' | 'multiplayer'>;

function hostMatchTick(deps: HostSession, latest: MatchSnapshot) {
  const fence = deps.multiplayer.getAuthorityFence();
  return buildMatchTickFromSnapshot(latest, latest.sequence + 1, Date.now(), {
    metaRevision: fence.metaRevision,
    arenaEpoch: Math.max(fence.arenaEpoch, latest.resetSequence),
    referee: deps.session.getRefereeEngine(),
  });
}

export function publishHostMatchTickNow(deps: HostSession, resetAudio = false): void {
  const tick = hostMatchTick(deps, deps.session.getLatestMatchSnapshot());
  deps.multiplayer.publishAuthoritativeMatchTick(tick, resetAudio);
}

export function buildRefereeCommands(
  deps: Pick<RuntimeCommandRegistrarDeps, 'session' | 'multiplayer' | 'engineBridge' | 'sessionBridge'>,
): Partial<AppCommandBus> {
  return {
    applyRefereeCommand: (action, targetId, value) => {
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      const stBefore = useAppStore.getState();
      const fallbackRobotId = stBefore.selectedRobotId > 0 ? stBefore.selectedRobotId : 3;
      if ((action === 'force_login_robot' || action === 'force-login-robot') &&
          !isRobotSeatAvailableInArena(inMp ? mpSnap.arenaId : stBefore.arenaId, targetId ?? fallbackRobotId)) return;
      const preSnapshot = deps.session.getLatestMatchSnapshot();
      let normalizedAction =
        action === 'set-robot-hp' || action === 'set_robot_hp' ? 'set-hp' : action;
      if (normalizedAction === 'pause-toggle') {
        normalizedAction = preSnapshot.stage === MatchStage.Paused ? 'resume' : 'pause';
      }
      logUserAction('referee.command', {
        action: normalizedAction,
        ...(targetId !== undefined ? { targetId } : {}),
        ...(value !== undefined ? { value } : {}),
      });
      if (inMp && !mpSnap.isHost) {
        // A rejected or unauthorized request has no effect and must not announce a decision.
        if (!deps.multiplayer.sendRefereeCommandIntent(normalizedAction, targetId, value)) return;
        const notice = formatRefereeNotice(normalizedAction, targetId, value, {
          preSnapshot,
          language: stBefore.language,
          fallbackRobotId,
        });
        if (notice) {
          stBefore.pushToast(notice.kind, notice.message, notice.durationMs ?? 3000, notice.dedupeKey);
        }
        return;
      }
      if (normalizedAction === 'upright-robot' && targetId) {
        deps.sessionBridge?.uprightRobot(targetId);
        return;
      }
      deps.session.applyRefereeCommand(normalizedAction, targetId, value);
      if (deps.engineBridge?.isMcuHilActive?.()) {
        const lowerAction = normalizedAction.trim().toLowerCase();
        if (
          lowerAction === 'reset' ||
          lowerAction === 'reset_match' ||
          lowerAction === 'reset-match' ||
          lowerAction === 'reset_robot' ||
          lowerAction === 'reset-robot' ||
          lowerAction === 'teleport_spawn' ||
          lowerAction === 'teleport-spawn'
        ) {
          deps.engineBridge.sendRefereeCommand?.(normalizedAction, targetId, value);
        }
      }
      const latest = deps.session.getLatestMatchSnapshot();
      const stAfter = useAppStore.getState();
      stAfter.setMatchSnapshot(latest);
      if (inMp && mpSnap.isHost) {
        const resetMatch = ['reset', 'reset_match', 'reset-match'].includes(normalizedAction);
        if (resetMatch) {
          if (deps.multiplayer.getArenaEpoch() < latest.resetSequence) {
            deps.multiplayer.bumpArenaEpoch(latest.resetSequence);
          }
        }
        publishHostMatchTickNow(deps, resetMatch);
      }
      const notice = formatRefereeNotice(normalizedAction, targetId, value, {
        snapshot: latest,
        preSnapshot,
        language: stAfter.language,
        fallbackRobotId,
      });
      if (notice) {
        stAfter.pushToast(notice.kind, notice.message, notice.durationMs ?? 3000, notice.dedupeKey);
      }
    },

    applyPropOverride: (patch) => {
      const keys = Object.keys(patch);
      if (keys.length > 0) {
        logUserAction('prop.override', { keys });
      }
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      const protoStates = renderPropPatchToProtoStates(patch);
      if (inMp && !mpSnap.isHost) {
        for (const ps of protoStates) {
          deps.multiplayer.sendPropOverrideIntent(ps);
        }
        return;
      }
      deps.session.applyPropOverride(patch);
      const latest = deps.session.getLatestMatchSnapshot();
      useAppStore.getState().setMatchSnapshot(latest);
      if (inMp && mpSnap.isHost) {
        for (const ps of protoStates) {
          deps.multiplayer.publishAuthoritativePropOverride(ps);
        }
        deps.multiplayer.publishAuthoritativeMatchTick(hostMatchTick(deps, latest));
      }
    },

    locatePropCamera: (prop, team) => {
      const propKeys: Readonly<Record<ArenaPropLocateTarget, string>> = {
        outpost: 'web.props.outpost',
        base: 'web.props.base',
        energy: 'web.props.energy',
        core: 'web.props.core',
        station: 'web.props.station',
      };
      const normalizedProp: ArenaPropLocateTarget =
        prop === 'outpost' ||
        prop === 'base' ||
        prop === 'energy' ||
        prop === 'core' ||
        prop === 'station'
          ? prop
          : 'outpost';
      deps.session.locatePropCamera(normalizedProp, team);
      logUserAction('prop.locate', { prop: normalizedProp, team });
      const st = useAppStore.getState();
      const t = createLanguageTranslator(st.language);
      st.setCameraMode(5);
      const arenaId = deps.session.getLatestMatchSnapshot().arenaId;
      if (arenaId === 'rmuc2027_7v7') {
        const teamLabel = t(team === 'red' ? 'web.team.red' : 'web.team.blue');
        st.pushToast(
          'info',
          t('web.props.toast.located', teamLabel, t(propKeys[normalizedProp])),
          2400,
          'prop:locate',
        );
      } else {
        st.pushToast('info', t('web.props.toast.noPropsOverview'), 2400, 'prop:locate');
      }
    },

    launchDartTest: (team, target) => {
      const opponent = team === 'red' ? 'blue' : 'red';
      const normalizedTarget: 'outpost' | 'base-fixed' | 'base-random' =
        target === 'outpost' || target === 'base-fixed' || target === 'base-random'
          ? target
          : 'outpost';
      logUserAction('prop.dartTest', { team, target: normalizedTarget });
      const targetKeys: Readonly<Record<'outpost' | 'base-fixed' | 'base-random', string>> = {
        outpost: 'web.props.outpost',
        'base-fixed': 'web.props.dartBaseFixed',
        'base-random': 'web.props.dartBaseRandom',
      };
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      if (inMp && !mpSnap.isHost) {
        deps.multiplayer.sendPropOverrideIntent({
          team: team === 'blue' ? 1 : 0,
          device: FieldDevice.STATION,
          operation: FieldOperation.EDIT,
          stationDoor: 1,
        });
        const curSnap = deps.session.getLatestMatchSnapshot();
        if (normalizedTarget === 'outpost') {
          const curHp = opponent === 'blue' ? curSnap.blueOutpostHp : curSnap.redOutpostHp;
          deps.multiplayer.sendRefereeCommandIntent(
            opponent === 'blue' ? 'set-blue-outpost-hp' : 'set-red-outpost-hp',
            undefined,
            Math.max(0, curHp - 250),
          );
        } else {
          const curHp = opponent === 'blue' ? curSnap.blueBaseHp : curSnap.redBaseHp;
          deps.multiplayer.sendRefereeCommandIntent(
            opponent === 'blue' ? 'set-blue-base-hp' : 'set-red-base-hp',
            undefined,
            Math.max(0, curHp - 250),
          );
        }
      } else {
        deps.session.launchDartTest(team, normalizedTarget);
        const latest = deps.session.getLatestMatchSnapshot();
        useAppStore.getState().setMatchSnapshot(latest);
        if (inMp && mpSnap.isHost) {
          deps.multiplayer.publishAuthoritativePropOverride({
            team: team === 'blue' ? 1 : 0,
            device: FieldDevice.STATION,
            operation: FieldOperation.EDIT,
            stationDoor: 1,
          });
          deps.multiplayer.publishAuthoritativeMatchTick(hostMatchTick(deps, latest));
        }
      }
      const st = useAppStore.getState();
      const t = createLanguageTranslator(st.language);
      st.pushToast(
        'warning',
        t(
          'web.props.toast.dartLaunched',
          t(team === 'red' ? 'web.team.red' : 'web.team.blue'),
          t(opponent === 'red' ? 'web.team.red' : 'web.team.blue'),
          t(targetKeys[normalizedTarget]),
        ),
        3000,
        'prop:dart-test',
      );
    },

    editScoreboardField: (target, val, extra) => {
      const dispatchRef = (action: string, targetId?: number, value?: number) => {
        const cmds = useAppStore.getState().commands;
        if (cmds.applyRefereeCommand) {
          cmds.applyRefereeCommand(action, targetId, value);
        } else {
          deps.session.applyRefereeCommand(action, targetId, value);
        }
      };
      const dispatchProp = (patch: Partial<RenderPropState>) => {
        const cmds = useAppStore.getState().commands;
        if (cmds.applyPropOverride) {
          cmds.applyPropOverride(patch);
        } else {
          deps.session.applyPropOverride(patch);
        }
      };

      if (target === 'red-outpost-hp') {
        dispatchRef('set-red-outpost-hp', undefined, val);
        dispatchProp({ redOutpostHp: val });
      } else if (target === 'blue-outpost-hp') {
        dispatchRef('set-blue-outpost-hp', undefined, val);
        dispatchProp({ blueOutpostHp: val });
      } else if (target === 'red-base-hp') {
        dispatchRef('set-red-base-hp', undefined, val);
        dispatchProp({ redBaseHp: val });
      } else if (target === 'blue-base-hp') {
        dispatchRef('set-blue-base-hp', undefined, val);
        dispatchProp({ blueBaseHp: val });
      } else if (target === 'rounds') {
        dispatchRef('set-rounds', val, extra);
      } else if (target === 'red-gold') {
        const cur = deps.session.getLatestMatchSnapshot().redGold ?? 0;
        dispatchRef('add-gold', 1, val - cur);
      } else if (target === 'blue-gold') {
        const cur = deps.session.getLatestMatchSnapshot().blueGold ?? 0;
        dispatchRef('add-gold', 2, val - cur);
      } else {
        dispatchRef(`set-${target}`, undefined, val);
      }
    },
  };
}

function renderPropPatchToProtoStates(patch: Partial<RenderPropState>): PropPoseStateMsg[] {
  const out: PropPoseStateMsg[] = [];
  if (
    typeof patch.redBaseHp === 'number' ||
    typeof patch.redBaseOpening === 'number' ||
    typeof patch.redBaseCrownOffsetMm === 'number'
  ) {
    out.push({
      team: 0,
      device: FieldDevice.BASE,
      operation: FieldOperation.EDIT,
      ...(typeof patch.redBaseHp === 'number' ? { baseHp: Math.round(patch.redBaseHp) } : {}),
      ...(typeof patch.redBaseOpening === 'number' ? { baseOpening: patch.redBaseOpening } : {}),
      ...(typeof patch.redBaseCrownOffsetMm === 'number' ? { baseOffsetMm: patch.redBaseCrownOffsetMm } : {}),
    });
  }
  if (
    typeof patch.blueBaseHp === 'number' ||
    typeof patch.blueBaseOpening === 'number' ||
    typeof patch.blueBaseCrownOffsetMm === 'number'
  ) {
    out.push({
      team: 1,
      device: FieldDevice.BASE,
      operation: FieldOperation.EDIT,
      ...(typeof patch.blueBaseHp === 'number' ? { baseHp: Math.round(patch.blueBaseHp) } : {}),
      ...(typeof patch.blueBaseOpening === 'number' ? { baseOpening: patch.blueBaseOpening } : {}),
      ...(typeof patch.blueBaseCrownOffsetMm === 'number' ? { baseOffsetMm: patch.blueBaseCrownOffsetMm } : {}),
    });
  }
  if (
    typeof patch.redOutpostHp === 'number' ||
    patch.redOutpostOwner !== undefined ||
    typeof patch.redOutpostAngleRad === 'number'
  ) {
    out.push({
      team: 0,
      device: FieldDevice.OUTPOST,
      operation: FieldOperation.EDIT,
      ...(typeof patch.redOutpostHp === 'number' ? { outpostHp: Math.round(patch.redOutpostHp) } : {}),
      ...(patch.redOutpostOwner ? { outpostColor: patch.redOutpostOwner === 'blue' ? 1 : 0 } : {}),
      ...(typeof patch.redOutpostAngleRad === 'number'
        ? { outpostAngleRad: patch.redOutpostAngleRad, outpostSpin: 0 }
        : {}),
    });
  }
  if (
    typeof patch.blueOutpostHp === 'number' ||
    patch.blueOutpostOwner !== undefined ||
    typeof patch.blueOutpostAngleRad === 'number'
  ) {
    out.push({
      team: 1,
      device: FieldDevice.OUTPOST,
      operation: FieldOperation.EDIT,
      ...(typeof patch.blueOutpostHp === 'number' ? { outpostHp: Math.round(patch.blueOutpostHp) } : {}),
      ...(patch.blueOutpostOwner ? { outpostColor: patch.blueOutpostOwner === 'blue' ? 1 : 0 } : {}),
      ...(typeof patch.blueOutpostAngleRad === 'number'
        ? { outpostAngleRad: patch.blueOutpostAngleRad, outpostSpin: 0 }
        : {}),
    });
  }
  if (
    typeof patch.powerRuneLargeMode === 'boolean' ||
    patch.powerRuneTeam !== undefined ||
    typeof patch.powerRuneLitMask === 'number' ||
    typeof patch.powerRuneLockedMask === 'number'
  ) {
    const teamCode = patch.powerRuneTeam === 'blue' ? 1 : 0;
    const energyTeam =
      patch.powerRuneTeam === 'none'
        ? 0
        : patch.powerRuneTeam === 'red'
          ? 1
          : patch.powerRuneTeam === 'blue'
            ? 2
            : undefined;
    out.push({
      team: teamCode,
      device: FieldDevice.ENERGY,
      operation: FieldOperation.EDIT,
      ...(typeof patch.powerRuneLargeMode === 'boolean' ? { energySpec: patch.powerRuneLargeMode ? 1 : 0 } : {}),
      ...(energyTeam !== undefined ? { energyTeam } : {}),
      ...(typeof patch.powerRuneLitMask === 'number' ? { energyLitMask: patch.powerRuneLitMask & 0x1f } : {}),
      ...(typeof patch.powerRuneLockedMask === 'number' ? { energyLockedMask: patch.powerRuneLockedMask & 0x1f } : {}),
      ...(patch.powerRuneTeam === 'none' ? { energyLitMask: 0, energyLockedMask: 0 } : {}),
    });
  }
  if (typeof patch.stationDoorOpenRed === 'number') {
    out.push({ team: 0, device: FieldDevice.STATION, operation: FieldOperation.EDIT, stationDoor: patch.stationDoorOpenRed });
  }
  if (typeof patch.stationDoorOpenBlue === 'number') {
    out.push({ team: 1, device: FieldDevice.STATION, operation: FieldOperation.EDIT, stationDoor: patch.stationDoorOpenBlue });
  }
  if (
    typeof patch.redCoreTargetDeg === 'number' ||
    typeof patch.redCoreTurnDeg === 'number' ||
    patch.redCoreJoints !== undefined
  ) {
    const j = patch.redCoreJoints;
    out.push({
      team: 0,
      device: FieldDevice.CORE,
      operation: FieldOperation.EDIT,
      ...(typeof patch.redCoreTargetDeg === 'number' ? { coreTarget: patch.redCoreTargetDeg } : {}),
      ...(typeof patch.redCoreTurnDeg === 'number' ? { coreTurnDeg: patch.redCoreTurnDeg } : {}),
      ...(typeof j?.shoulder === 'number' ? { coreShoulderDeg: j.shoulder } : {}),
      ...(typeof j?.elbow === 'number' ? { coreElbowDeg: j.elbow } : {}),
      ...(typeof j?.wrist === 'number' ? { coreWristDeg: j.wrist } : {}),
      ...(typeof j?.yaw === 'number' ? { coreYawDeg: j.yaw } : {}),
      ...(typeof j?.spin === 'number' ? { coreSpinDeg: j.spin } : {}),
      ...(typeof j?.roll === 'number' ? { coreRollDeg: j.roll } : {}),
      ...(typeof j?.lift === 'number' ? { coreLiftMm: j.lift } : {}),
      ...(typeof j?.pitch === 'number' ? { corePitchDeg: j.pitch } : {}),
    });
  }
  if (
    typeof patch.blueCoreTargetDeg === 'number' ||
    typeof patch.blueCoreTurnDeg === 'number' ||
    patch.blueCoreJoints !== undefined
  ) {
    const j = patch.blueCoreJoints;
    out.push({
      team: 1,
      device: FieldDevice.CORE,
      operation: FieldOperation.EDIT,
      ...(typeof patch.blueCoreTargetDeg === 'number' ? { coreTarget: patch.blueCoreTargetDeg } : {}),
      ...(typeof patch.blueCoreTurnDeg === 'number' ? { coreTurnDeg: patch.blueCoreTurnDeg } : {}),
      ...(typeof j?.shoulder === 'number' ? { coreShoulderDeg: j.shoulder } : {}),
      ...(typeof j?.elbow === 'number' ? { coreElbowDeg: j.elbow } : {}),
      ...(typeof j?.wrist === 'number' ? { coreWristDeg: j.wrist } : {}),
      ...(typeof j?.yaw === 'number' ? { coreYawDeg: j.yaw } : {}),
      ...(typeof j?.spin === 'number' ? { coreSpinDeg: j.spin } : {}),
      ...(typeof j?.roll === 'number' ? { coreRollDeg: j.roll } : {}),
      ...(typeof j?.lift === 'number' ? { coreLiftMm: j.lift } : {}),
      ...(typeof j?.pitch === 'number' ? { corePitchDeg: j.pitch } : {}),
    });
  }
  return out;
}
