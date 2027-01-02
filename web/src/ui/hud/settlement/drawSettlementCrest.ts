export interface BurstPalette {
  highlight: string;
  body: string;
  shadow: string;
  mist: string;
}

export const PLAQUE_COLOR = 'rgba(9, 16, 27, 0.86)';

const shieldPts: [number, number][] = [
  [0, -266],
  [234, -158],
  [198, 107],
  [0, 260],
  [-198, 107],
  [-234, -158],
];
const wingPts: [number, number][] = [
  [148, -92],
  [284, -137],
  [469, -137],
  [388, -36],
  [178, 54],
];
const bladePts: [number, number][] = [
  [196, -70],
  [300, -111],
  [406, -111],
  [385, -89],
  [193, -24],
];
const featherPts: [number, number][] = [
  [176, 63],
  [391, -23],
  [344, 34],
  [162, 108],
];
const chevronPts: [number, number][] = [
  [-105, 85],
  [0, 140],
  [105, 85],
  [93, 122],
  [0, 190],
  [-93, 122],
];
const insigniaPart1: [number, number][] = [
  [-59, -181],
  [41, -181],
  [61, -161],
  [54, -124],
  [30, -109],
  [53, -79],
  [15, -79],
  [-16, -128],
  [21, -128],
  [27, -150],
  [-64, -150],
];
const insigniaPart2: [number, number][] = [
  [-44, -138],
  [-14, -138],
  [-28, -79],
  [-60, -79],
];

function drawPolygonPath(
  ctx: CanvasRenderingContext2D,
  pts: ReadonlyArray<[number, number]>,
) {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
}

function paintPolygon(
  ctx: CanvasRenderingContext2D,
  points: ReadonlyArray<[number, number]>,
  fill: string | CanvasGradient,
  stroke?: string | CanvasGradient,
  width = 2,
) {
  drawPolygonPath(ctx, points);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.stroke();
  }
}

function drawInsignia(ctx: CanvasRenderingContext2D, edgeGrad: CanvasGradient, metal: CanvasGradient) {
  const stamp = (fill: string | CanvasGradient, stroke?: string, width = 2) => {
    paintPolygon(ctx, insigniaPart1, fill, stroke, width);
    paintPolygon(ctx, insigniaPart2, fill, stroke, width);
  };
  ctx.save();
  ctx.translate(4, 9);
  stamp(PLAQUE_COLOR, PLAQUE_COLOR, 3);
  ctx.restore();
  ctx.save();
  ctx.translate(2, 5);
  stamp(edgeGrad);
  ctx.restore();
  stamp(metal, '#FFFFFF', 2);
}

function drawTitle(ctx: CanvasRenderingContext2D, titleText: string) {
  const titleSize = titleText.length >= 12 ? 78 : titleText.length >= 6 ? 102 : 137;
  ctx.save();
  ctx.transform(1, 0, -0.15, 1, 0, 2);
  ctx.font = `900 ${titleSize}px "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = PLAQUE_COLOR;
  for (let yOff = 2; yOff <= 9; yOff += 2) {
    ctx.fillText(titleText, 3, yOff);
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(titleText, 0, 0);
  ctx.restore();
}

/** Draw the animated shield in the 1920 × 1080 canvas coordinate system. */
export function drawSettlementCrest(
  ctx: CanvasRenderingContext2D,
  palette: BurstPalette,
  showWings: boolean,
  titleZh: string,
  elapsedSec: number,
) {
  const zoom = 1 - Math.cos(elapsedSec * 11) * Math.exp(-elapsedSec * 6) * 0.48;
  ctx.save();
  ctx.scale(zoom, zoom);

  const enamel = ctx.createLinearGradient(0, -266, 0, 260);
  enamel.addColorStop(0, palette.body);
  enamel.addColorStop(1, palette.shadow);

  const metal = ctx.createLinearGradient(0, -266, 0, 260);
  metal.addColorStop(0, '#FFFFFF');
  metal.addColorStop(1, palette.highlight);

  const edgeGrad = ctx.createLinearGradient(0, -266, 0, 260);
  edgeGrad.addColorStop(0, palette.shadow);
  edgeGrad.addColorStop(1, palette.highlight);

  if (showWings) {
    const wp = Math.max(0.05, Math.min(1, 1 - Math.exp(-elapsedSec * 8.5)));
    for (const sign of [-1, 1]) {
      ctx.save();
      ctx.scale(sign * wp, 1);
      paintPolygon(ctx, wingPts, edgeGrad, metal, 5);
      paintPolygon(ctx, bladePts, enamel, PLAQUE_COLOR, 3);
      paintPolygon(ctx, featherPts, enamel, metal, 5);

      ctx.beginPath();
      ctx.moveTo(268, -114);
      ctx.lineTo(433, -123);
      ctx.strokeStyle = metal;
      ctx.lineWidth = 5;
      ctx.stroke();
      ctx.restore();
    }
  }

  // Outer shield + beveled facets
  paintPolygon(ctx, shieldPts, edgeGrad, metal, 5);
  for (const sign of [-1, 1]) {
    ctx.save();
    ctx.scale(sign, 1);
    drawPolygonPath(ctx, [
      [0, -266],
      [234, -158],
      [164, -115],
      [0, -202],
    ]);
    ctx.fillStyle = sign > 0 ? metal : enamel;
    ctx.fill();
    drawPolygonPath(ctx, [
      [198, 107],
      [0, 260],
      [0, 185],
      [146, 78],
    ]);
    ctx.fill();
    drawPolygonPath(ctx, [
      [234, -158],
      [198, 107],
      [146, 78],
      [164, -115],
    ]);
    ctx.fillStyle = sign > 0 ? enamel : metal;
    ctx.fill();
    ctx.restore();
  }

  // Nested inner shields
  ctx.save();
  ctx.scale(0.9, 0.9);
  paintPolygon(ctx, shieldPts, edgeGrad, PLAQUE_COLOR, 3);
  ctx.restore();

  ctx.save();
  ctx.scale(0.83, 0.83);
  paintPolygon(ctx, shieldPts, enamel, metal, 5);
  ctx.restore();

  ctx.save();
  ctx.scale(0.74, 0.74);
  drawPolygonPath(ctx, shieldPts);
  ctx.strokeStyle = edgeGrad;
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.restore();

  // Bottom Shield Chevron
  paintPolygon(ctx, chevronPts, edgeGrad, PLAQUE_COLOR, 3);
  ctx.save();
  ctx.scale(0.69, 0.69);
  paintPolygon(ctx, chevronPts, metal);
  ctx.restore();

  drawInsignia(ctx, edgeGrad, metal);
  drawTitle(ctx, titleZh);
  ctx.restore();
}
