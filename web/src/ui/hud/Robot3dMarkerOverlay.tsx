import type { ProjectedMarkerWireframe } from './markers/markerLayout';
import { useRobotMarkers, type MarkerOverlayInput } from './markers/useRobotMarkers';

export { projectRobotMarkersTo2D, projectRobotMarkerWireframesTo2D } from './markers/projectRobotMarkers';
export type { ProjectRobotMarkersParams } from './markers/projectRobotMarkers';
export type { ProjectedMarkerWireframe };
export type { ProjectedLine2D, ProjectedPolygon2D } from './markers/perspective';
export type { ProjectedAxisTag2D } from './markers/wireframeGeometry';

export interface Robot3dMarkerOverlayProps extends MarkerOverlayInput {
  className?: string;
}

function MarkerWireframe({ projection: p }: { projection: ProjectedMarkerWireframe }) {
  const isOrigin = p.marker.shape === 'origin';
  const elbowX = p.alignRight ? p.anchorX + 16 : p.anchorX - 16;
  return (
    <g
      data-marker-shape={p.marker.shape}
      data-marker-id={p.marker.id}
      data-camera-fov={p.marker.fovDeg}
      data-camera-aspect={
        p.marker.aspectRatio ? p.marker.aspectRatio.toFixed(3) : undefined
      }
    >
      {p.polygons.map((poly, idx) => (
        <polygon
          key={idx}
          points={poly.points}
          fill={poly.fill}
          fillOpacity={poly.fillOpacity}
          stroke="none"
        />
      ))}

      {p.lines.map((ln, idx) => (
        <line
          key={idx}
          x1={ln.x1}
          y1={ln.y1}
          x2={ln.x2}
          y2={ln.y2}
          stroke={ln.stroke}
          strokeWidth={ln.strokeWidth}
          strokeOpacity={ln.opacity ?? 1}
          strokeDasharray={ln.dashed ? '4 3' : undefined}
          strokeLinecap="round"
        />
      ))}

      <circle
        cx={p.anchorX}
        cy={p.anchorY}
        r={isOrigin ? 6.5 : 5.2}
        fill={isOrigin ? 'rgba(7, 19, 32, 0.55)' : 'rgba(6, 17, 30, 0.45)'}
        stroke={isOrigin ? '#EBF8FF' : p.marker.color}
        strokeWidth={isOrigin ? 1.5 : 1.3}
      />
      <circle
        cx={p.anchorX}
        cy={p.anchorY}
        r={isOrigin ? 2.3 : 2.2}
        fill={isOrigin ? '#00D4FF' : p.marker.color}
      />

      {/* Axis tip tags (X / Y / Z for robot origin) */}
      {p.axisTags.map((tag) => (
        <g key={tag.text} data-origin-axis-tip={tag.text}>
          <circle
            cx={tag.x}
            cy={tag.y}
            r={8}
            fill="rgba(6, 17, 30, 0.85)"
            stroke={tag.color}
            strokeWidth={1.2}
          />
          <text
            x={tag.x}
            y={tag.y + 3.5}
            textAnchor="middle"
            fill={tag.color}
            fontSize={10}
            fontWeight={700}
            fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          >
            {tag.text}
          </text>
        </g>
      ))}

      <polyline
        points={`${p.anchorX},${p.anchorY} ${elbowX},${p.labelY} ${p.labelX},${p.labelY}`}
        fill="none"
        stroke={p.marker.color}
        strokeOpacity={0.62}
        strokeWidth={1.05}
      />
    </g>
  );
}

/** Render only the selected wireframes and names. Full poses stay in the position indicator panel. */
export function Robot3dMarkerOverlay(props: Robot3dMarkerOverlayProps) {
  const { viewportWidth, viewportHeight, className = '' } = props;
  const projected = useRobotMarkers(props);
  if (projected.length === 0) return null;

  return (
    <div
      className={`pointer-events-none fixed inset-0 z-25 overflow-hidden select-none ${className}`}
      data-robot-3d-marker-overlay
    >
      <svg
        width={viewportWidth}
        height={viewportHeight}
        viewBox={`0 0 ${viewportWidth} ${viewportHeight}`}
        className="absolute inset-0 w-full h-full"
        aria-hidden
      >
        {projected.map((p) => <MarkerWireframe key={p.marker.id} projection={p} />)}
      </svg>

      {projected.map((p) => {
        const isOrigin = p.marker.shape === 'origin';
        return (
          <div
            key={p.marker.id}
            data-marker-callout={p.marker.id}
            className="absolute -translate-y-1/2 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] bg-[#06111E]/90 border shadow-[0_4px_14px_rgba(0,0,0,0.68)] whitespace-nowrap"
            style={{
              borderColor: isOrigin ? 'rgba(0, 212, 255, 0.85)' : `${p.marker.color}B8`,
              left: p.alignRight ? `${p.labelX}px` : undefined,
              right: p.alignRight ? undefined : `${Math.max(8, viewportWidth - p.labelX)}px`,
              top: `${p.labelY}px`,
            }}
          >
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{ backgroundColor: p.marker.color }}
            />
            <span className="text-[10.8px] font-semibold text-[#EAF8FF]">
              {p.marker.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}
