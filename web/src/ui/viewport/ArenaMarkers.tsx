import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { CameraMode } from '@/contracts';
import { useAppStore } from '@/store';
import { yawFromQuatZUp } from '@/ui/hud/hudUtils';

const Robot3dMarkerOverlay = lazy(() =>
  import('@/ui/hud/Robot3dMarkerOverlay').then((m) => ({
    default: m.Robot3dMarkerOverlay,
  })),
);

interface ArenaMarkersProps {
  selectedRobotId: number;
  cameraMode: CameraMode;
  reversed: boolean;
}

export function ArenaMarkers({ selectedRobotId, cameraMode, reversed }: ArenaMarkersProps) {
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const previewAimbotCamera = useAppStore((s) => s.renderQuality.previewAimbotCamera);
  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 720,
  }));

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      setViewportSize((prev) =>
        prev.width === window.innerWidth && prev.height === window.innerHeight
          ? prev
          : { width: window.innerWidth, height: window.innerHeight },
      );
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const latestRenderFrame = simMasterRuntime.session.getLatestRenderFrame();
  const markerTargetRobot = useMemo(
    () => latestRenderFrame?.robots.find((r) => r.robotId === selectedRobotId),
    [latestRenderFrame, selectedRobotId],
  );

  const activeMarkerCamera =
    previewAimbotCamera && latestRenderFrame?.industrialCamera
      ? latestRenderFrame.industrialCamera
      : latestRenderFrame?.mainCamera ?? null;
  const isReversedOnboardView =
    reversed &&
    (cameraMode === 1 || previewAimbotCamera);
  const markerCameraUp = useMemo(() => {
    const up = activeMarkerCamera?.up;
    if (!up) return { x: 0, y: 0, z: 1 };
    return isReversedOnboardView ? { x: -up.x, y: -up.y, z: -up.z } : up;
  }, [activeMarkerCamera?.up, isReversedOnboardView]);

  if (!activeMarkerCamera || !markerTargetRobot) return null;
  return (
    <Suspense fallback={null}>
      <Robot3dMarkerOverlay
        cameraPos={activeMarkerCamera.position}
        cameraLookAt={activeMarkerCamera.target}
        cameraUp={markerCameraUp}
        fovDeg={activeMarkerCamera.fovDeg}
        viewportWidth={viewportSize.width}
        viewportHeight={viewportSize.height}
        robotWorldPos={markerTargetRobot.position}
        robotYaw={yawFromQuatZUp(markerTargetRobot.orientation)}
        profileId={markerTargetRobot.profileId || selectedProfileId}
      />
    </Suspense>
  );
}
