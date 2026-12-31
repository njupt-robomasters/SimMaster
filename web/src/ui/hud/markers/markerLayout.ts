import type { ResolvedWorldPose } from '@/ui/panels/oscilloscope/markerSelectionStore';
import type { ProjectedRobotMarker, RobotMarkerItem } from '@/ui/panels/oscilloscope/oscilloscopeTypes';
import { projectPoint, type PerspectiveCameraBasis } from './perspective';
import { projectMarkerGeometry, type MarkerGeometry } from './wireframeGeometry';

export interface ProjectedMarkerWireframe
  extends Omit<ProjectedRobotMarker, 'screenX' | 'screenY'>, MarkerGeometry {
  anchorX: number;
  anchorY: number;
}

/** Resolve visible anchors and lay out labels in the same viewport as the SVG primitives. */
export function layoutMarkerWireframes(
  cam: PerspectiveCameraBasis,
  markers: readonly RobotMarkerItem[],
  resolvePose: (marker: RobotMarkerItem) => ResolvedWorldPose,
): ProjectedMarkerWireframe[] {
  const { width: viewportWidth, height: viewportHeight } = cam;
  const results: ProjectedMarkerWireframe[] = [];

  for (const marker of markers) {
    const resolved = resolvePose(marker);
    const anchor = projectPoint(cam, resolved.worldPos);
    if (!anchor) continue;

    if (
      anchor.x < -80 ||
      anchor.x > viewportWidth + 80 ||
      anchor.y < -80 ||
      anchor.y > viewportHeight + 80
    ) {
      continue;
    }

    const geometry = projectMarkerGeometry(cam, marker, resolved.worldPos, resolved.worldQuat);
    const alignRight = anchor.x < viewportWidth * 0.66;
    const labelX = alignRight
      ? Math.min(viewportWidth - 210, anchor.x + 38)
      : Math.max(14, anchor.x - 38);
    const labelY = Math.max(20, Math.min(viewportHeight - 28, anchor.y - 16));

    results.push({
      marker,
      anchorX: anchor.x,
      anchorY: anchor.y,
      worldXyz: resolved.pose6Dof.xyz,
      worldRpyDeg: resolved.pose6Dof.rpyDeg,
      depthM: anchor.depth,
      ...geometry,
      labelX,
      labelY,
      alignRight,
    });
  }

  // Resolve ties in manifest order and keep the two sides independent.
  results.sort((a, b) => a.anchorY - b.anchorY);
  const lastYBySide = { left: -100, right: -100 };
  for (const item of results) {
    const side = item.alignRight ? 'right' : 'left';
    if (item.labelY - lastYBySide[side] < 26) {
      item.labelY = Math.min(viewportHeight - 24, lastYBySide[side] + 26);
    }
    lastYBySide[side] = item.labelY;
  }

  return results;
}
