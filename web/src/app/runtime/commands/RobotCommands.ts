import { createLanguageTranslator } from '@/i18n';
import { offlineLogger } from '@/logging';
import { loadRobotZipPackage } from '@/sim';
import { robotParameterPatch } from '@/sim/robotParameterPatch';
import { useAppStore } from '@/store';
import type { AppCommandBus, RobotCatalogEntry } from '@/store/types';
import { EngineAssetSyncError } from '../EngineAssetBinding';
import type { RuntimeCommandRegistrarDeps } from '../RuntimeCommandRegistrar';

export function buildRobotCommands(
  deps: Pick<RuntimeCommandRegistrarDeps, 'session' | 'engineBridge' | 'registerCustomPackage'>,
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

    updateRobotParams: (patch) => {
      const { simulation, electrical } = robotParameterPatch(patch, deps.session.getLauncherAmmoType());
      if (electrical) deps.engineBridge.setMcuElectricalConfig(electrical);
      if (Object.keys(simulation).length) deps.session.setRobotParameters(simulation);
    },
  };
}
