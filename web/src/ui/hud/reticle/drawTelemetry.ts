import { computeReticleBoxLayout, computeReticleConcaveLeftX, type ReticleBoxLayout } from './reticleGeometry';
import type { ReticleTelemetryDisplay } from './reticleState';

export const RETICLE_BOX_FILL_STYLE = 'rgba(0, 0, 0, 0.08)';
export const RETICLE_BOX_STROKE_STYLE = 'rgba(165, 175, 185, 0.22)';
export const RETICLE_TEXT_SHADOW_COLOR = 'rgba(0, 0, 0, 0.45)';
export const RETICLE_TEXT_SHADOW_BLUR = 1.5;
export const RETICLE_LABEL_COLOR = '#EEF3FA';
export const RETICLE_VALUE_COLOR = '#FFFFFF';
export const RETICLE_ALERT_COLOR = '#FF5252';
export const RETICLE_RESERVE_COLOR = '#00EE8B';
export const RETICLE_LABEL_FONT =
  '400 12.5px "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif';
export const RETICLE_NUMERIC_FONT =
  '600 22px "DIN Alternate", "Bahnschrift", "Segoe UI", "Helvetica Neue", Arial, sans-serif';
export const RETICLE_RESERVE_FONT =
  '600 18px "DIN Alternate", "Bahnschrift", "Segoe UI", "Helvetica Neue", Arial, sans-serif';

const CONCAVE_ARC_STEPS = 24;

function drawReticleTelemetryBox(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  layout: ReticleBoxLayout,
) {
  const { topY, bottomY, rightX, leftTopX, leftBottomX, cornerRadius: r } = layout;
  const traceRightEdge = () => {
    ctx.lineTo(rightX - r, topY);
    ctx.arcTo(rightX, topY, rightX, topY + r, r);
    ctx.lineTo(rightX, bottomY - r);
    ctx.arcTo(rightX, bottomY, rightX - r, bottomY, r);
    ctx.lineTo(leftBottomX, bottomY);
  };

  // Fill: concave left arc (bottom -> top) strictly outside the outer ellipse, then top -> right rounded corners -> bottom
  ctx.beginPath();
  for (let i = 0; i <= CONCAVE_ARC_STEPS; i++) {
    const t = i / CONCAVE_ARC_STEPS;
    const y = bottomY - (bottomY - topY) * t;
    const x = computeReticleConcaveLeftX(cx, cy, y);
    if (i === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  }
  traceRightEdge();
  ctx.closePath();
  ctx.fillStyle = RETICLE_BOX_FILL_STYLE;
  ctx.fill();

  // Stroke: soft official grey ONLY on top, right rounded corners, and bottom (no straight left border)
  ctx.beginPath();
  ctx.moveTo(leftTopX, topY);
  traceRightEdge();
  ctx.strokeStyle = RETICLE_BOX_STROKE_STYLE;
  ctx.lineWidth = 1;
  ctx.stroke();
}

export function drawTelemetry(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  { speedLabel, speedText, overspeed, ammoLabel, ammoText, ammoAlert, reserveText }: ReticleTelemetryDisplay,
) {
  const boxLayout = computeReticleBoxLayout(cx, cy, reserveText !== null);
  drawReticleTelemetryBox(ctx, cx, cy, boxLayout);

  ctx.save();
  ctx.shadowColor = RETICLE_TEXT_SHADOW_COLOR;
  ctx.shadowBlur = RETICLE_TEXT_SHADOW_BLUR;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 1;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  ctx.font = RETICLE_LABEL_FONT;
  ctx.fillStyle = RETICLE_LABEL_COLOR;
  ctx.fillText(speedLabel, boxLayout.textCenterX, boxLayout.rows.speedLabelY);

  ctx.font = RETICLE_NUMERIC_FONT;
  ctx.fillStyle = overspeed ? RETICLE_ALERT_COLOR : RETICLE_VALUE_COLOR;
  ctx.fillText(speedText, boxLayout.textCenterX, boxLayout.rows.speedValueY);

  ctx.font = RETICLE_LABEL_FONT;
  ctx.fillStyle = RETICLE_LABEL_COLOR;
  ctx.fillText(ammoLabel, boxLayout.textCenterX, boxLayout.rows.ammoLabelY);

  ctx.font = RETICLE_NUMERIC_FONT;
  ctx.fillStyle = ammoAlert ? RETICLE_ALERT_COLOR : RETICLE_VALUE_COLOR;
  ctx.fillText(ammoText, boxLayout.textCenterX, boxLayout.rows.ammoValueY);

  if (reserveText !== null && boxLayout.rows.reserveValueY !== null) {
    ctx.font = RETICLE_RESERVE_FONT;
    ctx.fillStyle = RETICLE_RESERVE_COLOR;
    ctx.fillText(reserveText, boxLayout.textCenterX, boxLayout.rows.reserveValueY);
  }
  ctx.restore();
}
