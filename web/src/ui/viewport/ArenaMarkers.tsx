import React, { useEffect, useRef } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { CameraMode } from '@/contracts';
import { useAppStore } from '@/store';
import { yawFromQuatZUp } from '@/ui/hud/hudUtils';
import { useActiveMarkers } from '@/ui/hud/markers/useRobotMarkers';
import { projectRobotMarkerWireframesTo2D } from '@/ui/hud/markers/projectRobotMarkers';
import { drawProjectedMarkersOnCanvas } from '@/ui/hud/Robot3dMarkerOverlay';

interface ArenaMarkersProps {
  selectedRobotId: number;
  cameraMode: CameraMode;
  reversed: boolean;
}

/**
 * Live 60 fps 3D Position Indicator overlay:
 * Runs its own independent `requestAnimationFrame` loop reading `session.getLatestRenderFrame()`
 * directly by exact `robotId`, drawing all wireframes on Canvas2D and mutating callout badge
 * positions via DOM refs -> 0 React re-renders per frame and 0 dependency on 25 Hz parent ticks.
 */
export const ArenaMarkers = React.memo(function ArenaMarkers({
  selectedRobotId,
  cameraMode,
  reversed,
}: ArenaMarkersProps) {
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const previewAimbotCamera = useAppStore((s) => s.renderQuality.previewAimbotCamera);
  const activeMarkers = useActiveMarkers(selectedProfileId);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const calloutRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const paramsRef = useRef({
    selectedRobotId,
    selectedProfileId,
    cameraMode,
    reversed,
    previewAimbotCamera,
    activeMarkers,
  });
  paramsRef.current = {
    selectedRobotId,
    selectedProfileId,
    cameraMode,
    reversed,
    previewAimbotCamera,
    activeMarkers,
  };

  const hasActiveMarkers = activeMarkers.length > 0;

  useEffect(() => {
    if (!hasActiveMarkers || typeof window === 'undefined') return;
    let rafId = 0;

    const renderFrame = () => {
      const canvas = canvasRef.current;
      const {
        selectedRobotId: robotId,
        selectedProfileId: fallbackProfileId,
        cameraMode: camMode,
        reversed: isReversed,
        previewAimbotCamera: aimbotPreview,
        activeMarkers: markers,
      } = paramsRef.current;

      const width = window.innerWidth || 1280;
      const height = window.innerHeight || 720;
      const frame = simMasterRuntime?.session?.getLatestRenderFrame?.();
      const targetRobot = frame?.robots.find((r) => r.robotId === robotId);
      const cam =
        aimbotPreview && frame?.industrialCamera
          ? frame.industrialCamera
          : frame?.mainCamera ?? null;

      if (!canvas || !cam || !targetRobot || markers.length === 0) {
        if (canvas) {
          drawProjectedMarkersOnCanvas(canvas, [], width, height);
        }
        for (const el of calloutRefs.current.values()) {
          el.style.display = 'none';
        }
      } else {
        const reversedOnboard = isReversed && (camMode === 1 || aimbotPreview);
        const rawUp = cam.up ?? { x: 0, y: 0, z: 1 };
        const cameraUp = reversedOnboard
          ? { x: -rawUp.x, y: -rawUp.y, z: -rawUp.z }
          : rawUp;

        const projected = projectRobotMarkerWireframesTo2D({
          cameraPos: cam.position,
          cameraLookAt: cam.target,
          cameraUp,
          fovDeg: cam.fovDeg,
          viewportWidth: width,
          viewportHeight: height,
          robotWorldPos: targetRobot.position,
          robotYaw: yawFromQuatZUp(targetRobot.orientation),
          profileId: targetRobot.profileId || fallbackProfileId,
          robotOrientation: targetRobot.orientation,
          gimbalYawRad: targetRobot.gimbalYawRad,
          gimbalPitchRad: targetRobot.gimbalPitchRad,
          joints: targetRobot.joints,
          markers,
        });

        drawProjectedMarkersOnCanvas(canvas, projected, width, height);

        const visibleIds = new Set<string>();
        for (let i = 0; i < projected.length; i += 1) {
          const p = projected[i];
          visibleIds.add(p.marker.id);
          const el = calloutRefs.current.get(p.marker.id);
          if (!el) continue;
          el.style.display = 'inline-flex';
          if (p.alignRight) {
            el.style.left = `${p.labelX.toFixed(1)}px`;
            el.style.right = '';
          } else {
            el.style.left = '';
            el.style.right = `${Math.max(8, width - p.labelX).toFixed(1)}px`;
          }
          el.style.top = `${p.labelY.toFixed(1)}px`;
          el.setAttribute('data-line-count', String(p.lines.length));
        }
        for (const [id, el] of calloutRefs.current.entries()) {
          if (!visibleIds.has(id)) {
            el.style.display = 'none';
          }
        }
      }

      if (typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(renderFrame);
      }
    };

    renderFrame();
    return () => {
      if (rafId && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [hasActiveMarkers]);

  if (!hasActiveMarkers) return null;

  return (
    <div
      className="pointer-events-none fixed inset-0 z-25 overflow-hidden select-none"
      data-robot-3d-marker-overlay
    >
      <canvas
        ref={canvasRef}
        data-robot-3d-marker-canvas
        className="absolute inset-0 w-full h-full"
        aria-hidden="true"
      />
      {activeMarkers.map((marker) => {
        const isOrigin = marker.shape === 'origin';
        return (
          <div
            key={marker.id}
            ref={(el) => {
              if (el) calloutRefs.current.set(marker.id, el);
              else calloutRefs.current.delete(marker.id);
            }}
            data-marker-callout={marker.id}
            data-marker-id={marker.id}
            data-marker-shape={marker.shape}
            data-camera-fov={marker.fovDeg}
            data-camera-aspect={marker.aspectRatio ? marker.aspectRatio.toFixed(3) : undefined}
            className="absolute -translate-y-1/2 items-center gap-1.5 px-2 py-0.5 rounded-[4px] bg-[#06111E]/90 border shadow-[0_4px_14px_rgba(0,0,0,0.68)] whitespace-nowrap"
            style={{
              display: 'none',
              borderColor: isOrigin ? 'rgba(0, 212, 255, 0.85)' : `${marker.color}B8`,
            }}
          >
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{ backgroundColor: marker.color }}
            />
            <span className="text-[10.8px] font-semibold text-[#EAF8FF]">
              {marker.label}
            </span>
          </div>
        );
      })}
    </div>
  );
});
