import { createLanguageTranslator } from '@/i18n';
import { offlineLogger } from '@/logging';
import type { RobotParametersStateMsg } from '@/net';
import { loadRobotZipPackage, type RobotParameters } from '@/sim';
import { LAUNCHER_FIELDS, selectedLauncherPatch } from '@/sim/launcherSettings';
import { useAppStore } from '@/store';
import type { AppCommandBus, RobotCatalogEntry, RobotPhysicsParamsPatch } from '@/store/types';
import { EngineAssetSyncError } from '../EngineAssetBinding';
import type { RuntimeCommandRegistrarDeps } from '../RuntimeCommandRegistrar';

export function convertRobotParamsPatch(
  input: RobotPhysicsParamsPatch,
  ammoType: keyof typeof LAUNCHER_FIELDS,
): {
  simPatch: Partial<RobotParameters>;
  protoPatch: RobotParametersStateMsg;
} {
  const simPatch: Partial<RobotParameters> = {};
  const protoPatch: RobotParametersStateMsg = {};
  const { muzzleSpeedMps, ...settings } = input;
  if (typeof muzzleSpeedMps === 'number') settings.projectileMuzzleSpeedMps ??= muzzleSpeedMps;
  const patch = selectedLauncherPatch(settings, ammoType);
  for (const { speed, range } of Object.values(LAUNCHER_FIELDS)) {
    if (typeof patch[speed] === 'number') simPatch[speed] = protoPatch[speed] = patch[speed];
    if (typeof patch[range] === 'number') simPatch[range] = protoPatch[range] = patch[range];
  }
  if (typeof patch.directControlMoveSpeedMps === 'number') {
    simPatch.directControlMoveSpeedMps = patch.directControlMoveSpeedMps;
    protoPatch.directControlMoveSpeedMps = patch.directControlMoveSpeedMps;
  }
  if (typeof patch.directControlSpinRateRadS === 'number') {
    simPatch.directControlSpinRateRadS = patch.directControlSpinRateRadS;
    protoPatch.directControlSpinRateRadS = patch.directControlSpinRateRadS;
  }
  if (typeof patch.directControlMoveAccelMps2 === 'number') {
    simPatch.directControlMoveAccelMps2 = patch.directControlMoveAccelMps2;
    protoPatch.directControlMoveAccelMps2 = patch.directControlMoveAccelMps2;
  }
  if (typeof patch.directControlSpinAccelRadS2 === 'number') {
    simPatch.directControlSpinAccelRadS2 = patch.directControlSpinAccelRadS2;
    protoPatch.directControlSpinAccelRadS2 = patch.directControlSpinAccelRadS2;
  }
  if (typeof patch.jumpHeightM === 'number') {
    simPatch.jumpHeightM = patch.jumpHeightM;
    protoPatch.jumpHeightM = patch.jumpHeightM;
  }
  if (typeof patch.wheelFriction === 'number') {
    simPatch.wheelFriction = patch.wheelFriction;
    protoPatch.wheelFriction = patch.wheelFriction;
  }
  if (typeof patch.superCapEnabled === 'boolean') {
    simPatch.superCapEnabled = patch.superCapEnabled;
    protoPatch.superCapEnabled = patch.superCapEnabled;
  }
  if (typeof patch.chassisUnlimitedPower === 'boolean') {
    simPatch.chassisUnlimitedPower = patch.chassisUnlimitedPower;
    protoPatch.chassisUnlimitedPower = patch.chassisUnlimitedPower;
  }
  if (typeof patch.directControlFireRateHz === 'number') {
    simPatch.directControlFireRateHz = patch.directControlFireRateHz;
    protoPatch.directControlFireRateHz = patch.directControlFireRateHz;
  }
  if (typeof patch.dispersionDistanceM === 'number') {
    simPatch.dispersionDistanceM = patch.dispersionDistanceM;
    protoPatch.dispersionDistanceM = patch.dispersionDistanceM;
  }
  if (typeof patch.directControlHeatProtectionEnabled === 'boolean') {
    simPatch.directControlHeatProtectionEnabled = patch.directControlHeatProtectionEnabled;
    protoPatch.directControlHeatProtectionEnabled = patch.directControlHeatProtectionEnabled;
  }
  if (patch.autoAimMode === 'off' || patch.autoAimMode === 'enemy' || patch.autoAimMode === 'both') {
    simPatch.autoAimMode = patch.autoAimMode;
    protoPatch.autoAimMode = patch.autoAimMode === 'off' ? 0 : patch.autoAimMode === 'both' ? 2 : 1;
  }
  if (typeof patch.autoAimFovDeg === 'number') {
    simPatch.autoAimFovDeg = patch.autoAimFovDeg;
    protoPatch.autoAimFovDeg = patch.autoAimFovDeg;
  }
  return { simPatch, protoPatch };
}

export function buildRobotCommands(
  deps: Pick<RuntimeCommandRegistrarDeps, 'session' | 'multiplayer' | 'engineBridge' | 'registerCustomPackage'>,
): Partial<AppCommandBus> {
  return {
    importRobotZip: async (file) => {
      const t = createLanguageTranslator(useAppStore.getState().language);
      try {
        const result = await loadRobotZipPackage(file);
        if (!result.valid || !result.package) {
          const issue = result.errors[0];
          const message = issue?.stage === 'archive' ? t('robotPackage.InvalidArchive')
            : issue?.stage === 'robot.json' ? t('robotPackage.InvalidManifest')
            : t('robotPackage.InvalidContents');
          useAppStore.getState().pushToast('error', message);
          offlineLogger.error('ROBOT', `Robot zip validation failed: ${issue?.message ?? message}`);
          return;
        }
        const pkg = result.package;
        try {
          await deps.registerCustomPackage(pkg, file, result.fileHashes);
        } catch (error) {
          pkg.dispose();
          if (error instanceof EngineAssetSyncError) return;
          throw error;
        }
        const entry: RobotCatalogEntry = {
          profileId: pkg.profileId,
          displayNameKey: pkg.manifest.displayNameKey || pkg.profileId,
          chassisSummaryKey: pkg.manifest.chassisSummaryKey || 'Custom Robot Package',
          roles: pkg.manifest.roles,
          capabilitySlots: pkg.manifest.capabilitySlots,
          canStrafe: Boolean(pkg.manifest.kinematics?.canStrafe),
          canJump: Boolean(pkg.manifest.kinematics?.canJump),
          hasFold: Boolean(pkg.manifest.kinematics?.fold),
          hasLegs: Boolean(
            pkg.manifest.transmissions && Object.keys(pkg.manifest.transmissions).length > 0,
          ),
          isCustomImported: true,
          boardCount: Array.isArray(pkg.ecuJson?.boards) ? pkg.ecuJson.boards.length : 1,
        };
        const st = useAppStore.getState();
        st.registerCustomRobot(entry);
        st.pushToast('success', t('robotPackage.Imported', pkg.profileId));
        offlineLogger.info('ROBOT', `Imported custom robot package: ${pkg.profileId}`);
        return entry;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        useAppStore.getState().pushToast('error', t('robotPackage.ImportFailed'));
        offlineLogger.error('ROBOT', `Robot zip import failed: ${msg}`);
      }
    },

    updateRobotParams: async (patch) => {
      const ammoType = deps.session.getLauncherAmmoType();
      const launcher = LAUNCHER_FIELDS[ammoType];
      const { simPatch, protoPatch } = convertRobotParamsPatch(patch, ammoType);
      const hasSim = Object.keys(simPatch).length > 0;
      const hasProto = Object.keys(protoPatch).length > 0;
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      if (hasProto) deps.multiplayer.updateRobotParameters(protoPatch);
      // Admin changes on a guest take effect on the returned authoritative snapshot.
      if (inMp && !mpSnap.isHost && mpSnap.rules.followHostRobotParams) return;
      const mcuPatch: {
        wheelFriction?: number;
        chassisUnlimitedPower?: boolean;
        superCapEnabled?: boolean;
        muzzleSpeedRangeMps?: number;
        ballisticDispersionDistM?: number;
      } = {};
      if (simPatch.wheelFriction !== undefined) mcuPatch.wheelFriction = simPatch.wheelFriction;
      if (simPatch.chassisUnlimitedPower !== undefined) {
        mcuPatch.chassisUnlimitedPower = simPatch.chassisUnlimitedPower;
      }
      if (simPatch.superCapEnabled !== undefined) mcuPatch.superCapEnabled = simPatch.superCapEnabled;
      if (simPatch[launcher.range] !== undefined) {
        mcuPatch.muzzleSpeedRangeMps = simPatch[launcher.range];
      }
      if (simPatch.dispersionDistanceM !== undefined) {
        mcuPatch.ballisticDispersionDistM = simPatch.dispersionDistanceM;
      }
      if (Object.keys(mcuPatch).length > 0) {
        deps.engineBridge?.setMcuElectricalConfig?.(mcuPatch);
      }
      if (hasSim) deps.session.setRobotParameters(simPatch);
    },
  };
}
