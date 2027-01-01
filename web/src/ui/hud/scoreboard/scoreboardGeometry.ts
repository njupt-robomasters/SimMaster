type Span = readonly [left: number, right: number];

/** SVG point order for both the structure bars and the mirrored robot cards. */
export function slantedBandPoints(
  leftSpan: Span,
  rightSpan: Span,
  top: number,
  bottom: number,
  mirrorRight: boolean,
): string {
  const upper = mirrorRight ? rightSpan : leftSpan;
  const lower = mirrorRight ? leftSpan : rightSpan;
  return `${upper[0]},${top} ${upper[1]},${top} ${lower[1]},${bottom} ${lower[0]},${bottom}`;
}

export function structureBarGeometry(widthPx: number, height: number, slantOffset: number) {
  const s = Math.abs(slantOffset);
  const w = Math.max(s * 2 + 10, widthPx);
  const h = Math.max(8, height);
  const borderPts = slantedBandPoints([1, w - s - 1], [s + 1, w - 1], 1, h - 1, slantOffset >= 0);
  return { w, h, borderPts };
}

export const CONTROL_TRACK = { x: 22, y: 23.5, width: 296, height: 5.5, rx: 2.75 } as const;

export function controlTrackGeometry(redControl: number, blueControl: number) {
  const red = Math.max(0, Number.isFinite(redControl) ? redControl : 0);
  const blue = Math.max(0, Number.isFinite(blueControl) ? blueControl : 0);
  const total = red + blue;
  const redRatio = total > 0 ? red / total : 0;
  const redW = CONTROL_TRACK.width * redRatio;
  const blueW = total > 0 ? CONTROL_TRACK.width - redW : 0;
  const splitX = CONTROL_TRACK.x + redW;
  const leader: 'red' | 'blue' | 'tie' = red > blue ? 'red' : blue > red ? 'blue' : 'tie';
  return { red, blue, total, leader, redW, blueW, splitX };
}
