export const RETICLE_OUTER_ARC_RY = 399;
export const RETICLE_OUTER_ARC_RX = (RETICLE_OUTER_ARC_RY * 976) / 992;
export const RETICLE_BOX_RIGHT_OFFSET_X = 483;
export const RETICLE_BOX_ARC_GAP_PX = 1.5;
export const RETICLE_BOX_CORNER_RADIUS_PX = 4;
export const RETICLE_BOX_HEIGHT_4_ROW = 128;
export const RETICLE_BOX_HEIGHT_5_ROW = 146;

export interface ReticleBoxLayout {
  hasReserve: boolean;
  boxH: number;
  topY: number;
  bottomY: number;
  rightX: number;
  leftTopX: number;
  leftCenterX: number;
  leftBottomX: number;
  textCenterX: number;
  cornerRadius: number;
  rows: {
    speedLabelY: number;
    speedValueY: number;
    ammoLabelY: number;
    ammoValueY: number;
    reserveValueY: number | null;
  };
}

/**
 * Computes the concave left X coordinate of the right-flank telemetry box at a given Y,
 * hugging strictly outside the outer reticle ellipse (`rx ≈ 392.6, ry = 399`) by `arcGapPx`.
 */
export function computeReticleConcaveLeftX(
  cx: number,
  cy: number,
  y: number,
  radiusX = RETICLE_OUTER_ARC_RX,
  radiusY = RETICLE_OUTER_ARC_RY,
  arcGapPx = RETICLE_BOX_ARC_GAP_PX,
): number {
  const normY = Math.max(-1, Math.min(1, (y - cy) / radiusY));
  return cx + radiusX * Math.sqrt(Math.max(0, 1 - normY * normY)) + arcGapPx;
}

/**
 * Computes official 2026 right-flank FPV telemetry box geometry & symmetric row Y coordinates:
 * - 4-row state (no Fortress reserve `+N`): compact `boxH = 128`, centered rows `-41 / -15 / +13 / +39`.
 * - 5-row state (Fortress reserve `+N` active): official `boxH = 146`, rows `-55 / -27.5 / -1 / +26.5 / +54.5`.
 */
export function computeReticleBoxLayout(
  cx: number,
  cy: number,
  hasReserve: boolean,
): ReticleBoxLayout {
  const boxH = hasReserve ? RETICLE_BOX_HEIGHT_5_ROW : RETICLE_BOX_HEIGHT_4_ROW;
  const halfH = boxH * 0.5;
  const topY = cy - halfH;
  const bottomY = cy + halfH;
  const rightX = cx + RETICLE_BOX_RIGHT_OFFSET_X;
  const leftTopX = computeReticleConcaveLeftX(cx, cy, topY);
  const leftCenterX = computeReticleConcaveLeftX(cx, cy, cy);
  const leftBottomX = computeReticleConcaveLeftX(cx, cy, bottomY);
  const textCenterX = (leftCenterX + rightX) * 0.5;

  return {
    hasReserve,
    boxH,
    topY,
    bottomY,
    rightX,
    leftTopX,
    leftCenterX,
    leftBottomX,
    textCenterX,
    cornerRadius: RETICLE_BOX_CORNER_RADIUS_PX,
    rows: hasReserve
      ? {
          speedLabelY: cy - 55,
          speedValueY: cy - 27.5,
          ammoLabelY: cy - 1,
          ammoValueY: cy + 26.5,
          reserveValueY: cy + 54.5,
        }
      : {
          speedLabelY: cy - 41,
          speedValueY: cy - 15,
          ammoLabelY: cy + 13,
          ammoValueY: cy + 39,
          reserveValueY: null,
        },
  };
}
