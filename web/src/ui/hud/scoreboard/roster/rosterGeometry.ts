import { slantedBandPoints } from '../scoreboardGeometry';

export function rosterCardGeometry(mirrorRight: boolean, showHpBar: boolean, hpRatio: number) {
  const padX = 4;
  const padTop = 4;
  const padBot = 4.5;
  const slant = 7.5;
  const topReserve = padTop + 18;
  const bodyBot = showHpBar ? 54 : 61.5;
  const bodyX0 = mirrorRight ? padX + 2 : padX + 14;
  const bodyX1 = mirrorRight ? 96 - padX - 21.5 : 96 - padX - 9.5;
  const centerBodyX = (bodyX0 + bodyX1) * 0.5 + slant * 0.5;
  const plateY0 = padTop + 29.5;
  const slantPoly = (x0: number, x1: number, y0: number, y1: number) =>
    slantedBandPoints([x0, x1], [x0 + slant, x1 + slant], y0, y1, mirrorRight);

  const barY0 = bodyBot + 1.4;
  const barY1 = 66 - padBot;
  const barTrack = slantPoly(bodyX0 + 1.8, bodyX1 + 1.8, barY0, barY1);
  const barW = (bodyX1 - bodyX0) * hpRatio;
  const bx0 = mirrorRight ? bodyX0 + 1.8 : bodyX1 + 1.8 - barW;
  const bx1 = bx0 + barW;

  const iconW = Math.max(46, bodyX1 - bodyX0 + 6);
  const iconH = 29;
  const iconX = (bodyX0 + bodyX1 + slant) * 0.5 - iconW * 0.5;

  return {
    padTop,
    body: {
      points: slantPoly(bodyX0, bodyX1, topReserve, bodyBot),
      centerX: centerBodyX,
      bottom: bodyBot,
    },
    icon: { x: iconX, width: iconW, height: iconH },
    plate: {
      points: slantPoly(bodyX0 + 0.6, bodyX1 + 0.6, plateY0, bodyBot),
      labelY: (plateY0 + bodyBot) * 0.5 + 0.5,
    },
    numberX: mirrorRight ? 96 - padX - 8 : padX + 8,
    standbyX: mirrorRight ? bodyX0 + 4 : bodyX1 - 32,
    levelX: mirrorRight ? bodyX0 + 5 : bodyX1 - 22,
    hp: {
      track: barTrack,
      fill: hpRatio > 0.01 ? slantPoly(bx0, bx1, barY0, barY1) : null,
    },
  };
}

export function rosterAmmoGeometry(mirrorRight: boolean) {
  // Official `red_bullet_bg` / `blue_bullet_bg` slanted ammo bar geometry aligned to card body slope
  const ammoY0 = 63.0;
  const ammoY1 = 80.5;
  const ammoMidY = (ammoY0 + ammoY1) * 0.5;
  const ammoSlant = 4.3;
  const ammoX0 = !mirrorRight ? 21.0 : 4.2;
  const ammoX1 = !mirrorRight ? 87.5 : 70.7;
  const ammoInnerLeft = ammoX0 + ammoSlant * 0.5;
  const ammoMidX = (ammoX0 + ammoX1 + ammoSlant) * 0.5;
  const ammoBracketPath = !mirrorRight
    ? `M ${ammoMidX} ${ammoY0} L ${ammoX1} ${ammoY0} L ${ammoX1 + ammoSlant} ${ammoY1} L ${ammoMidX} ${ammoY1}`
    : `M ${ammoMidX} ${ammoY0} L ${ammoX0 + ammoSlant} ${ammoY0} L ${ammoX0} ${ammoY1} L ${ammoMidX} ${ammoY1}`;
  const points = slantedBandPoints(
    [ammoX0, ammoX1],
    [ammoX0 + ammoSlant, ammoX1 + ammoSlant],
    ammoY0,
    ammoY1,
    mirrorRight,
  );
  return { points, ammoBracketPath, ammoInnerLeft, ammoMidY };
}
