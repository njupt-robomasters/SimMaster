import React, { useEffect, useRef, useState } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { exposureEvToMs, type MatchRobotSnapshot } from '@/contracts';
import { useI18n, type SupportedLanguage } from '@/i18n';
import { normalizeAutoAimFovDeg } from '@/sim/autoaim/AutoAimProjection';
import { useAppStore } from '@/store';
import {
  computeVirtualViewportTransform,
  HUD_VIRTUAL_HEIGHT,
  HUD_VIRTUAL_WIDTH,
  RM_17MM_SPEED_LIMIT_MPS,
  RM_42MM_SPEED_LIMIT_MPS,
} from './hudUtils';
import {
  AUTO_AIM_FOV_SLIDER_PREVIEW_KEYS,
  drawAutoAimFovFrame,
  parseAutoAimFovInputValue,
  resolveAutoAimFovControlInput,
  type AutoAimFovControlKind,
} from './utils/autoAimFovFrame';

export interface HeatReticleCanvasProps {
  robot: MatchRobotSnapshot | undefined;
  muzzleSpeedMps: number;
  visible: boolean;
  showOuterArcs?: boolean;
  previewAimbotCamera?: boolean;
  aimbotExposureEv?: number;
  aimbotExposureMs?: number;
  isMatchFinished?: boolean;
  language?: SupportedLanguage;
  /** Optional explicit Auto-Aim FOV preview override in degrees (`10..120`); null/undefined defers to live slider/input interaction. */
  autoAimFovPreviewDeg?: number | null;
  /** Optional explicit camera vertical FOV override in degrees for Auto-Aim FOV frame projection. */
  cameraVerticalFovDeg?: number;
}

export interface ReticleTelemetryDisplay {
  speedLabel: '射击初速度';
  speedText: string;
  overspeed: boolean;
  ammoLabel: '允许发弹量';
  ammoValue: number;
  ammoText: string;
  ammoAlert: boolean;
  reserveText: string | null;
}

export const RETICLE_OUTER_ARC_RY = 399;
export const RETICLE_OUTER_ARC_RX = (RETICLE_OUTER_ARC_RY * 976) / 992;
export const RETICLE_BOX_RIGHT_OFFSET_X = 483;
export const RETICLE_BOX_ARC_GAP_PX = 1.5;
export const RETICLE_BOX_CORNER_RADIUS_PX = 4;
export const RETICLE_BOX_HEIGHT_4_ROW = 128;
export const RETICLE_BOX_HEIGHT_5_ROW = 146;
export const RETICLE_BOX_FILL_STYLE = 'rgba(0, 0, 0, 0.08)';
export const RETICLE_BOX_STROKE_STYLE = 'rgba(165, 175, 185, 0.22)';
export const RETICLE_TEXT_SHADOW_COLOR = 'rgba(0, 0, 0, 0.45)';
export const RETICLE_TEXT_SHADOW_BLUR = 1.5;
export const RETICLE_LABEL_COLOR = '#EEF3FA';
export const RETICLE_VALUE_COLOR = '#FFFFFF';
export const RETICLE_ALERT_COLOR = '#FF5252';
export const RETICLE_RESERVE_COLOR = '#00EE8B';
export const RETICLE_HEAT_NORMAL_COLOR = '#91F2D2';
export const RETICLE_HEAT_WARM_COLOR = '#F6D455';
export const RETICLE_HEAT_HOT_COLOR = '#F54248';

export type HeatRingColorTier = 'normal' | 'yellow' | 'red';

export interface HeatRingVisualState {
  /** Clamped heat progress arc sweep ratio (`Math.min(1, Math.max(0, currentHeat / heatLimit))`). */
  sweepRatio: number;
  /** Strictly follows `Q1 / Q0`: `> 0.75` red, `> 0.50` yellow, `<= 0.50` normal mint-white. */
  tier: HeatRingColorTier;
  color: string;
  /** True strictly while `Q1 > Q0` (drives centered `热量超限` banner and red glow pulse). */
  isHeatExceeded: boolean;
}

/**
 * Exact 1:1 `Crosshair.UpdateSingleShooter` heat arc & overheat banner state:
 * - Arc sweep length always follows `clamp(Q1 / Q0, 0, 1)` (never pinned to 1.0 once `Q1 <= Q0`).
 * - Arc color strictly follows `Q1 / Q0` (`> 0.75` red, `> 0.50` yellow, `<= 0.50` mint-white).
 * - Center `热量超限` banner is shown strictly while `Q1 > Q0` (FPV blackout & fire lock remain
 *   controlled independently by referee `isHeatLocked` until `Q1 <= 0`).
 */
export function computeHeatRingState(
  currentHeat: number,
  heatLimit: number,
  isMatchFinished = false,
): HeatRingVisualState {
  const safeHeat = Number.isFinite(currentHeat) ? Math.max(0, currentHeat) : 0;
  const safeLimit = Number.isFinite(heatLimit) && heatLimit > 0 ? heatLimit : 100;
  const sweepRatio = Math.min(1, Math.max(0, safeHeat / safeLimit));
  const isHeatExceeded = !isMatchFinished && safeHeat > safeLimit;
  const tier: HeatRingColorTier =
    sweepRatio > 0.75 ? 'red' : sweepRatio > 0.5 ? 'yellow' : 'normal';
  const color =
    tier === 'red'
      ? RETICLE_HEAT_HOT_COLOR
      : tier === 'yellow'
        ? RETICLE_HEAT_WARM_COLOR
        : RETICLE_HEAT_NORMAL_COLOR;
  return {
    sweepRatio,
    tier,
    color,
    isHeatExceeded,
  };
}

export const RETICLE_LABEL_FONT =
  '400 12.5px "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif';
export const RETICLE_NUMERIC_FONT =
  '600 22px "DIN Alternate", "Bahnschrift", "Segoe UI", "Helvetica Neue", Arial, sans-serif';
export const RETICLE_RESERVE_FONT =
  '600 18px "DIN Alternate", "Bahnschrift", "Segoe UI", "Helvetica Neue", Arial, sans-serif';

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

const CONCAVE_ARC_STEPS = 24;

function drawReticleTelemetryBox(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  layout: ReticleBoxLayout,
) {
  const { topY, bottomY, rightX, leftTopX, leftBottomX, cornerRadius: r } = layout;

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
  ctx.lineTo(rightX - r, topY);
  ctx.arcTo(rightX, topY, rightX, topY + r, r);
  ctx.lineTo(rightX, bottomY - r);
  ctx.arcTo(rightX, bottomY, rightX - r, bottomY, r);
  ctx.lineTo(leftBottomX, bottomY);
  ctx.closePath();
  ctx.fillStyle = RETICLE_BOX_FILL_STYLE;
  ctx.fill();

  // Stroke: soft official grey ONLY on top, right rounded corners, and bottom (no straight left border)
  ctx.beginPath();
  ctx.moveTo(leftTopX, topY);
  ctx.lineTo(rightX - r, topY);
  ctx.arcTo(rightX, topY, rightX, topY + r, r);
  ctx.lineTo(rightX, bottomY - r);
  ctx.arcTo(rightX, bottomY, rightX - r, bottomY, r);
  ctx.lineTo(leftBottomX, bottomY);
  ctx.strokeStyle = RETICLE_BOX_STROKE_STYLE;
  ctx.lineWidth = 1;
  ctx.stroke();
}

function resolveReticleSpeedLimitMps(robotId?: number): number {
  return typeof robotId === 'number' && robotId % 100 === 1
    ? RM_42MM_SPEED_LIMIT_MPS
    : RM_17MM_SPEED_LIMIT_MPS;
}

/** Formats official FPV right-flank muzzle velocity, allowed ammo & Fortress reserve ammo (+N). */
export function formatReticleTelemetry(
  robot:
    | (Pick<MatchRobotSnapshot, 'ammoRemaining' | 'ammoReserve'> &
        Partial<Pick<MatchRobotSnapshot, 'robotId'>>)
    | undefined,
  muzzleSpeedMps: number,
  isMatchFinished = false,
): ReticleTelemetryDisplay {
  const validSpeed = Number.isFinite(muzzleSpeedMps) && muzzleSpeedMps > 0;
  const speedLimitMps = resolveReticleSpeedLimitMps(robot?.robotId);
  const overspeed = validSpeed && muzzleSpeedMps > speedLimitMps + 0.001;
  const speedText = validSpeed ? muzzleSpeedMps.toFixed(1) : '-';
  const ammoValue = isMatchFinished ? 0 : Math.trunc(robot?.ammoRemaining ?? 0);
  const reserveValue = isMatchFinished ? 0 : Math.max(0, Math.trunc(robot?.ammoReserve ?? 0));

  return {
    speedLabel: '射击初速度',
    speedText,
    overspeed,
    ammoLabel: '允许发弹量',
    ammoValue,
    ammoText: String(ammoValue),
    ammoAlert: ammoValue <= 0,
    reserveText: reserveValue > 0 ? `+${reserveValue}` : null,
  };
}

function drawArc(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  startDeg: number,
  endDeg: number,
) {
  const startRad = (startDeg * Math.PI) / 180;
  const endRad = (endDeg * Math.PI) / 180;
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, startRad, endRad, false);
  ctx.stroke();
}

/**
 * Suppresses fire-lock outer ring & `已超限，锁定 Xs` readout whenever the match has ended,
 * the robot has been red-card ejected (showing the official `罚下` plaque), or the robot is dead.
 */
export function shouldShowReticleFireLock(
  robot:
    | Pick<MatchRobotSnapshot, 'fireLockRemainingSeconds' | 'isRedCardEjected' | 'isAlive'>
    | undefined,
  isMatchFinished = false,
): boolean {
  if (!robot || isMatchFinished) return false;
  if (robot.isRedCardEjected || !robot.isAlive) return false;
  return Math.max(0, robot.fireLockRemainingSeconds) > 0.05;
}

function areHeatReticlePropsEqual(
  prev: HeatReticleCanvasProps,
  next: HeatReticleCanvasProps,
): boolean {
  if (
    prev.visible !== next.visible ||
    prev.showOuterArcs !== next.showOuterArcs ||
    prev.previewAimbotCamera !== next.previewAimbotCamera ||
    prev.isMatchFinished !== next.isMatchFinished ||
    prev.language !== next.language ||
    prev.autoAimFovPreviewDeg !== next.autoAimFovPreviewDeg ||
    prev.cameraVerticalFovDeg !== next.cameraVerticalFovDeg
  ) {
    return false;
  }
  if (
    next.previewAimbotCamera &&
    (prev.aimbotExposureEv !== next.aimbotExposureEv ||
      prev.aimbotExposureMs !== next.aimbotExposureMs)
  ) {
    return false;
  }
  if (prev.muzzleSpeedMps !== next.muzzleSpeedMps) {
    const prevValid = Number.isFinite(prev.muzzleSpeedMps) && prev.muzzleSpeedMps > 0;
    const nextValid = Number.isFinite(next.muzzleSpeedMps) && next.muzzleSpeedMps > 0;
    if (prevValid !== nextValid) return false;
    if (prevValid) {
      if (prev.muzzleSpeedMps.toFixed(1) !== next.muzzleSpeedMps.toFixed(1)) return false;
      const prevOver = prev.muzzleSpeedMps > resolveReticleSpeedLimitMps(prev.robot?.robotId) + 0.001;
      const nextOver = next.muzzleSpeedMps > resolveReticleSpeedLimitMps(next.robot?.robotId) + 0.001;
      if (prevOver !== nextOver) return false;
    }
  }
  const pr = prev.robot;
  const nr = next.robot;
  if (pr === nr) return true;
  if (!pr || !nr) return false;
  if (pr.robotId !== nr.robotId) return false;
  const prevHeatState = computeHeatRingState(pr.currentHeat, pr.heatLimit, Boolean(prev.isMatchFinished));
  const nextHeatState = computeHeatRingState(nr.currentHeat, nr.heatLimit, Boolean(next.isMatchFinished));
  const prevFireLock = Math.max(0, pr.fireLockRemainingSeconds);
  const nextFireLock = Math.max(0, nr.fireLockRemainingSeconds);
  const prevLocked = shouldShowReticleFireLock(pr, Boolean(prev.isMatchFinished));
  const nextLocked = shouldShowReticleFireLock(nr, Boolean(next.isMatchFinished));
  return (
    Math.round(prevHeatState.sweepRatio * 1000) === Math.round(nextHeatState.sweepRatio * 1000) &&
    prevHeatState.tier === nextHeatState.tier &&
    prevHeatState.isHeatExceeded === nextHeatState.isHeatExceeded &&
    Math.trunc(pr.ammoRemaining) === Math.trunc(nr.ammoRemaining) &&
    Math.max(0, Math.trunc(pr.ammoReserve)) === Math.max(0, Math.trunc(nr.ammoReserve)) &&
    pr.isHeatLocked === nr.isHeatLocked &&
    pr.isAlive === nr.isAlive &&
    pr.isRedCardEjected === nr.isRedCardEjected &&
    prevLocked === nextLocked &&
    (prevLocked ? Math.round(prevFireLock * 10) : 0) ===
      (nextLocked ? Math.round(nextFireLock * 10) : 0) &&
    (prevLocked ? Math.ceil(prevFireLock) : 0) === (nextLocked ? Math.ceil(nextFireLock) : 0)
  );
}

/**
 * 1:1 port of native `MainWindow.AimPreview.cs`:
 * Displays the viewport-centered 4:3 Auto-Aim FOV reference frame whenever the user actively
 * adjusts the `自瞄视场` slider (pointer drag / arrow keys) or focuses/edits its numeric input,
 * and dismisses immediately on release, blur, Escape/Enter, or popover close.
 */
function useLiveAutoAimFovPreview(): number | null {
  const [previewFovDeg, setPreviewFovDeg] = useState<number | null>(null);
  const activeElementRef = useRef<HTMLInputElement | null>(null);
  const activeKindRef = useRef<AutoAimFovControlKind | null>(null);
  const pointerDraggingRef = useRef(false);
  const keyAdjustingRef = useRef(false);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;

    const begin = (el: HTMLInputElement, kind: AutoAimFovControlKind) => {
      activeElementRef.current = el;
      activeKindRef.current = kind;
      const parsed = parseAutoAimFovInputValue(el.value);
      if (parsed !== null) {
        setPreviewFovDeg(parsed);
      }
    };

    const end = () => {
      pointerDraggingRef.current = false;
      keyAdjustingRef.current = false;
      activeElementRef.current = null;
      activeKindRef.current = null;
      setPreviewFovDeg(null);
    };

    const onPointerDown = (e: Event) => {
      const hit = resolveAutoAimFovControlInput(e.target);
      if (!hit || hit.kind !== 'slider' || hit.element.disabled) return;
      pointerDraggingRef.current = true;
      begin(hit.element, 'slider');
    };

    const onPointerEnd = () => {
      if (!pointerDraggingRef.current) return;
      pointerDraggingRef.current = false;
      if (activeKindRef.current === 'slider' && !keyAdjustingRef.current) {
        end();
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const hit = resolveAutoAimFovControlInput(e.target);
      if (!hit || hit.kind !== 'text' || hit.element.disabled) return;
      begin(hit.element, 'text');
    };

    const onFocusOut = (e: FocusEvent) => {
      const hit = resolveAutoAimFovControlInput(e.target);
      if (!hit) return;
      if (hit.element === activeElementRef.current) {
        end();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const hit = resolveAutoAimFovControlInput(e.target);
      if (!hit || hit.element.disabled) return;
      if (hit.kind === 'slider' && AUTO_AIM_FOV_SLIDER_PREVIEW_KEYS.has(e.key)) {
        keyAdjustingRef.current = true;
        begin(hit.element, 'slider');
      } else if (hit.kind === 'text' && (e.key === 'Enter' || e.key === 'Escape')) {
        end();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (!keyAdjustingRef.current) return;
      if (AUTO_AIM_FOV_SLIDER_PREVIEW_KEYS.has(e.key)) {
        keyAdjustingRef.current = false;
        if (activeKindRef.current === 'slider' && !pointerDraggingRef.current) {
          end();
        }
      }
    };

    const onInput = (e: Event) => {
      const hit = resolveAutoAimFovControlInput(e.target);
      if (!hit || hit.element.disabled) return;
      if (
        activeElementRef.current === hit.element ||
        pointerDraggingRef.current ||
        keyAdjustingRef.current ||
        document.activeElement === hit.element
      ) {
        begin(hit.element, hit.kind);
      }
    };

    const onWindowBlur = () => {
      if (activeElementRef.current !== null) {
        end();
      }
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('input', onInput, true);
    document.addEventListener('change', onInput, true);
    window.addEventListener('pointerup', onPointerEnd, true);
    window.addEventListener('pointercancel', onPointerEnd, true);
    window.addEventListener('mouseup', onPointerEnd, true);
    window.addEventListener('blur', onWindowBlur);

    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keyup', onKeyUp, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('change', onInput, true);
      window.removeEventListener('pointerup', onPointerEnd, true);
      window.removeEventListener('pointercancel', onPointerEnd, true);
      window.removeEventListener('mouseup', onPointerEnd, true);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, []);

  const isPreviewActive = previewFovDeg !== null;
  useEffect(() => {
    if (!isPreviewActive || typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const observer = new MutationObserver(() => {
      const el = activeElementRef.current;
      if (el && (!el.isConnected || el.disabled)) {
        pointerDraggingRef.current = false;
        keyAdjustingRef.current = false;
        activeElementRef.current = null;
        activeKindRef.current = null;
        setPreviewFovDeg(null);
      }
    });
    if (document.body) {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled'],
      });
    }
    return () => observer.disconnect();
  }, [isPreviewActive]);

  return previewFovDeg;
}

/**
 * 1:1 port of `SimMaster.DesignSystem.Controls.HeatReticleControl` (`06-native-arena-lab-flat.png`):
 * - Curved outer bracket arcs (976/992 aspect) + right-flank telemetry box (`射击初速度` & `允许发弹量`).
 * - Full 360° barrel heat gauge ring (`r = 76`, mint -> yellow -> red + overheat red pulse + centered `热量超限`).
 * - Fire-lock recovery outer ring (`r = 90`, `已超限，锁定 Xs`).
 * - Clean official FPV crosshair (no extra direct-control auto-aim lock diamond overlay).
 * - Low-exposure industrial aimbot camera framing overlay when previewing.
 * - Native `MainWindow.AimPreview` viewport-centered 4:3 Auto-Aim FOV reference frame while tuning FOV.
 */
export const HeatReticleCanvas = React.memo(function HeatReticleCanvas({
  robot,
  muzzleSpeedMps,
  visible,
  showOuterArcs = true,
  previewAimbotCamera = false,
  aimbotExposureEv = -3.0,
  aimbotExposureMs,
  isMatchFinished = false,
  language: languageProp,
  autoAimFovPreviewDeg: autoAimFovPreviewDegProp,
  cameraVerticalFovDeg: cameraVerticalFovDegProp,
}: HeatReticleCanvasProps) {
  const { language: i18nLanguage, languagePreference } = useI18n();
  const storeLanguage = useAppStore((s) => s.language);
  const storeCameraFovDeg = useAppStore((s) => s.renderQuality.cameraFovDeg);
  const livePreviewFovDeg = useLiveAutoAimFovPreview();
  const activeFovPreviewDeg =
    autoAimFovPreviewDegProp !== undefined && autoAimFovPreviewDegProp !== null && Number.isFinite(autoAimFovPreviewDegProp)
      ? normalizeAutoAimFovDeg(autoAimFovPreviewDegProp)
      : livePreviewFovDeg;
  const showFovPreview = activeFovPreviewDeg !== null;
  const isEn =
    languageProp === 'en-US' ||
    (languageProp === undefined &&
      (storeLanguage === 'en-US' || (languagePreference === 'en-US' && i18nLanguage === 'en-US')));
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);

  // Extract primitive display values before useEffect so 25 Hz robot snapshot object churn
  // never triggers full-viewport 2D canvas clear+repaint when reticle telemetry is static.
  const hasRobot = Boolean(robot);
  const rawHeat = hasRobot ? Math.max(0, robot?.currentHeat ?? 0) : 0;
  const rawHeatLimit = Math.max(1, robot?.heatLimit ?? 100);
  const heatRingState = computeHeatRingState(rawHeat, rawHeatLimit, isMatchFinished);
  const heatSweepRatio = heatRingState.sweepRatio;
  const heatSweepKey = Math.round(heatSweepRatio * 1000);
  const heatColorTier = heatRingState.tier;
  const heatColor = heatRingState.color;
  const isHeatExceeded = hasRobot && heatRingState.isHeatExceeded;
  const ammoRemaining = Math.trunc(robot?.ammoRemaining ?? 0);
  const ammoReserve = Math.max(0, Math.trunc(robot?.ammoReserve ?? 0));
  const rawFireLock = Math.max(0, robot?.fireLockRemainingSeconds ?? 0);
  const isFireLocked = shouldShowReticleFireLock(robot, isMatchFinished);
  const fireLockQ = isFireLocked ? Math.round(rawFireLock * 10) : 0;
  const fireLockSec = isFireLocked ? Math.ceil(rawFireLock) : 0;
  const muzzleQ =
    Number.isFinite(muzzleSpeedMps) && muzzleSpeedMps > 0 ? Math.round(muzzleSpeedMps * 10) : 0;
  const {
    speedLabel,
    speedText,
    overspeed,
    ammoLabel,
    ammoText,
    ammoAlert,
    reserveText,
  } = formatReticleTelemetry({ ammoRemaining, ammoReserve }, muzzleSpeedMps, isMatchFinished);
  const exposureText = previewAimbotCamera
    ? (aimbotExposureMs !== undefined && Number.isFinite(aimbotExposureMs)
        ? aimbotExposureMs
        : exposureEvToMs(aimbotExposureEv)
      ).toFixed(1)
    : '';

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!visible && !previewAimbotCamera && !showFovPreview) {
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    const renderFrame = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = canvas.clientWidth || window.innerWidth;
      const cssH = canvas.clientHeight || window.innerHeight;
      const targetW = Math.max(1, Math.round(cssW * dpr));
      const targetH = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      const { scale, offsetX, offsetY } = computeVirtualViewportTransform(cssW, cssH);
      ctx.save();
      ctx.translate(offsetX, offsetY);
      ctx.scale(scale, scale);

      const cx = HUD_VIRTUAL_WIDTH * 0.5;
      const cy = HUD_VIRTUAL_HEIGHT * 0.5;
      const innerR = 76;
      const nowMs = performance.now();
      let needNextFrame = false;

      // Low-exposure industrial aimbot camera framing ticks
      if (previewAimbotCamera) {
        const fw = 840;
        const fh = 520;
        const lx = cx - fw * 0.5;
        const ly = cy - fh * 0.5;
        const tick = 32;
        ctx.fillStyle = 'rgba(105, 224, 250, 0.045)';
        ctx.fillRect(lx, ly, fw, fh);
        ctx.strokeStyle = 'rgba(124, 230, 252, 0.57)';
        ctx.lineWidth = 1.2;
        ctx.strokeRect(lx, ly, fw, fh);

        ctx.strokeStyle = 'rgba(157, 239, 255, 0.90)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(lx, ly + tick);
        ctx.lineTo(lx, ly);
        ctx.lineTo(lx + tick, ly);
        ctx.moveTo(lx + fw - tick, ly);
        ctx.lineTo(lx + fw, ly);
        ctx.lineTo(lx + fw, ly + tick);
        ctx.moveTo(lx, ly + fh - tick);
        ctx.lineTo(lx, ly + fh);
        ctx.lineTo(lx + tick, ly + fh);
        ctx.moveTo(lx + fw - tick, ly + fh);
        ctx.lineTo(lx + fw, ly + fh);
        ctx.lineTo(lx + fw, ly + fh - tick);
        ctx.stroke();

        const badgeText = isEn
          ? `AIMBOT CAM · HIKVISION LOW-EXP · ${exposureText} ms`
          : `自瞄相机 · 海康低曝光 · ${exposureText} ms`;
        ctx.font = isEn
          ? '700 16px "Consolas", "Cascadia Mono", monospace'
          : '700 15px "Microsoft YaHei UI", "PingFang SC", "Consolas", sans-serif';
        const tw = ctx.measureText(badgeText).width + 28;
        ctx.fillStyle = 'rgba(9, 27, 45, 0.84)';
        ctx.fillRect(cx - tw * 0.5, ly - 40, tw, 28);
        ctx.strokeStyle = 'rgba(124, 230, 252, 0.72)';
        ctx.lineWidth = 1.2;
        ctx.strokeRect(cx - tw * 0.5, ly - 40, tw, 28);
        ctx.fillStyle = '#ADF2FF';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, cx, ly - 26);
      }

      if (visible) {
        // Outer curved arcs, horizontal crosshair hairlines & official ultra-light right-flank telemetry cluster
        if (showOuterArcs) {
          const radiusY = RETICLE_OUTER_ARC_RY;
          const radiusX = RETICLE_OUTER_ARC_RX;
          ctx.lineCap = 'butt';
          ctx.strokeStyle = 'rgba(189, 189, 189, 0.28)';
          ctx.lineWidth = 2;
          drawArc(ctx, cx, cy, radiusX, radiusY, -42.5, 42.5);
          drawArc(ctx, cx, cy, radiusX, radiusY, 137.5, 222.5);

          // Crisp subtle left & right horizontal crosshair hairlines terminating cleanly at the outer arc
          ctx.strokeStyle = 'rgba(208, 220, 232, 0.24)';
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.moveTo(cx - radiusX, cy);
          ctx.lineTo(cx - (innerR + 6), cy);
          ctx.moveTo(cx + (innerR + 6), cy);
          ctx.lineTo(cx + radiusX, cy);
          ctx.stroke();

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

        // Full 360-degree barrel heat ring (r = 76)
        ctx.lineCap = 'butt';
        ctx.strokeStyle = 'rgba(18, 26, 36, 0.40)';
        ctx.lineWidth = 7.5;
        ctx.beginPath();
        ctx.arc(cx, cy, innerR, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(214, 228, 240, 0.27)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, innerR + 4.0, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(214, 228, 240, 0.16)';
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.arc(cx, cy, innerR - 4.0, 0, Math.PI * 2);
        ctx.stroke();

        if (heatSweepRatio > 0.001) {
          const isHot = heatColorTier === 'red';
          const isWarm = heatColorTier === 'yellow';
          const pulse = isHeatExceeded ? 0.65 + 0.35 * Math.sin(nowMs * 0.014) : 1;
          if (isHeatExceeded) needNextFrame = true;

          const glow = isHot
            ? `rgba(255, 59, 66, ${(0.38 * pulse).toFixed(3)})`
            : isWarm
              ? 'rgba(246, 212, 85, 0.30)'
              : 'rgba(200, 238, 250, 0.28)';
          const endDeg = -90 + 360 * heatSweepRatio;

          ctx.strokeStyle = glow;
          ctx.lineWidth = isHot ? 12.5 : 11;
          drawArc(ctx, cx, cy, innerR, innerR, -90, endDeg);
          ctx.strokeStyle = heatColor;
          ctx.lineWidth = 8;
          drawArc(ctx, cx, cy, innerR, innerR, -90, endDeg);
        }

        // Fire-lock recovery ring (r = innerR + 14)
        const fireLockRem = fireLockQ / 10;
        const locked = isFireLocked;
        if (locked && !isHeatExceeded) {
          const lockRadius = innerR + 14;
          const progress = Math.max(0, Math.min(1, 1 - fireLockRem / Math.max(2, fireLockRem)));
          ctx.strokeStyle = 'rgba(18, 26, 36, 0.45)';
          ctx.lineWidth = 7.5;
          ctx.beginPath();
          ctx.arc(cx, cy, lockRadius, 0, Math.PI * 2);
          ctx.stroke();

          ctx.strokeStyle = RETICLE_HEAT_HOT_COLOR;
          ctx.lineWidth = 8;
          drawArc(ctx, cx, cy, lockRadius, lockRadius, -90, -90 + 360 * progress);

          ctx.font = '700 16px "Microsoft YaHei UI", sans-serif';
          ctx.fillStyle = '#FF5258';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillText(`已超限，锁定 ${fireLockSec}s`, cx, cy + innerR + 28);
        }

        if (isHeatExceeded) {
          ctx.font = '700 15px "Microsoft YaHei UI", sans-serif';
          ctx.fillStyle = '#FF5258';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('热量超限', cx, cy);
        } else {
          // Crisp FPV crosshair (8..22px + 2px center dot matching HeatReticleControl.cs)
          const crossCol = locked ? '#FF5258' : 'rgba(255, 255, 255, 0.90)';
          const drawCross = (x1: number, y1: number, x2: number, y2: number) => {
            ctx.strokeStyle = 'rgba(10, 16, 22, 0.16)';
            ctx.lineWidth = 4;
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.stroke();

            ctx.strokeStyle = crossCol;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.stroke();
          };
          drawCross(cx - 22, cy, cx - 8, cy);
          drawCross(cx + 8, cy, cx + 22, cy);
          drawCross(cx, cy - 22, cx, cy - 8);
          drawCross(cx, cy + 8, cx, cy + 22);
          ctx.fillStyle = crossCol;
          ctx.beginPath();
          ctx.arc(cx, cy, 2, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      ctx.restore();

      // Native MainWindow.AimPreview: viewport-centered 4:3 Auto-Aim FOV boundary frame
      // drawn in raw CSS viewport pixels so its aspect & projection match the 3D camera 1:1.
      if (activeFovPreviewDeg !== null) {
        let resolvedCamV = cameraVerticalFovDegProp;
        if (
          resolvedCamV === undefined ||
          !Number.isFinite(resolvedCamV) ||
          resolvedCamV <= 1 ||
          resolvedCamV >= 175
        ) {
          const frame = simMasterRuntime?.session?.getLatestRenderFrame?.();
          if (previewAimbotCamera && frame?.industrialCamera?.fovDeg) {
            resolvedCamV = frame.industrialCamera.fovDeg;
          } else if (frame?.mainCamera?.fovDeg) {
            resolvedCamV = frame.mainCamera.fovDeg;
          } else {
            resolvedCamV = storeCameraFovDeg ?? 68;
          }
        }
        drawAutoAimFovFrame(ctx, {
          viewportWidth: cssW,
          viewportHeight: cssH,
          autoAimFovDeg: activeFovPreviewDeg,
          cameraVerticalFovDeg: resolvedCamV,
          isEn,
        });
      }

      if (needNextFrame) {
        rafRef.current = window.requestAnimationFrame(renderFrame);
      } else {
        rafRef.current = null;
      }
    };

    renderFrame();
    const onResize = () => renderFrame();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [
    visible,
    showOuterArcs,
    previewAimbotCamera,
    showFovPreview,
    activeFovPreviewDeg,
    cameraVerticalFovDegProp,
    storeCameraFovDeg,
    exposureText,
    isMatchFinished,
    isEn,
    hasRobot,
    heatSweepRatio,
    heatSweepKey,
    heatColorTier,
    heatColor,
    isHeatExceeded,
    isFireLocked,
    fireLockQ,
    fireLockSec,
    ammoRemaining,
    ammoReserve,
    muzzleQ,
    speedLabel,
    speedText,
    overspeed,
    ammoLabel,
    ammoText,
    ammoAlert,
    reserveText,
  ]);

  if (!visible && !previewAimbotCamera && !showFovPreview) return null;

  return (
    <canvas
      ref={canvasRef}
      data-heat-reticle-canvas="true"
      data-autoaim-fov-preview={activeFovPreviewDeg !== null ? String(activeFovPreviewDeg) : undefined}
      className="pointer-events-none fixed inset-0 z-10 h-full w-full"
      style={{ fontVariantNumeric: 'tabular-nums' }}
      aria-hidden="true"
    />
  );
}, areHeatReticlePropsEqual);
