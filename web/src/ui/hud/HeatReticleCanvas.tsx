import React, { useEffect, useRef } from 'react';
import { subscribePhoneViewport } from '@/app/PhoneViewport';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { resolveLanguagePreference, useI18n, type SupportedLanguage } from '@/i18n';
import { normalizeAutoAimFovDeg } from '@/sim/autoaim/AutoAimProjection';
import { useAppStore } from '@/store';
import { drawHeatRing, drawIndustrialFrame, drawOuterArcs } from './reticle/drawReticle';
import {
  areHeatReticlePropsEqual,
  computeHeatRingState,
  computeReticleFireLock,
  formatReticleTelemetry,
  type HeatReticleCanvasProps,
} from './reticle/reticleState';
import { useLiveAutoAimFovPreview } from './reticle/useLiveAutoAimFovPreview';
import { drawAutoAimFovFrame } from './utils/autoAimFovFrame';
import { beginReticlePaint, type ReticlePaintState } from './utils/reticlePaint';

export { computeFireLockProgress } from './reticle/drawReticle';
export * from './reticle/reticleGeometry';
export {
  computeHeatRingState,
  formatReticleTelemetry,
  shouldShowReticleFireLock,
  RETICLE_HEAT_NORMAL_COLOR,
  RETICLE_HEAT_WARM_COLOR,
  RETICLE_HEAT_HOT_COLOR,
  type HeatReticleCanvasProps,
  type HeatRingColorTier,
  type HeatRingVisualState,
  type ReticleTelemetryDisplay,
} from './reticle/reticleState';
export {
  RETICLE_BOX_FILL_STYLE,
  RETICLE_BOX_STROKE_STYLE,
  RETICLE_TEXT_SHADOW_COLOR,
  RETICLE_TEXT_SHADOW_BLUR,
  RETICLE_LABEL_COLOR,
  RETICLE_VALUE_COLOR,
  RETICLE_ALERT_COLOR,
  RETICLE_RESERVE_COLOR,
  RETICLE_LABEL_FONT,
  RETICLE_NUMERIC_FONT,
  RETICLE_RESERVE_FONT,
} from './reticle/drawTelemetry';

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
  const resolvedLanguage: SupportedLanguage =
    languageProp ??
    (languagePreference !== 'auto'
      ? i18nLanguage
      : resolveLanguagePreference(storeLanguage));
  const isEn = resolvedLanguage === 'en-US';
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastPaint = useRef<ReticlePaintState | null>(null);
  const redraw = useRef<(() => void) | null>(null);
  const fireLockPeakRef = useRef<{ robotId: number; peakSec: number }>({ robotId: -1, peakSec: 0 });
  const mounted = visible || previewAimbotCamera || showFovPreview;
  useEffect(() => {
    if (!mounted) return;
    const onResize = () => {
      lastPaint.current = null;
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      redraw.current?.();
    };
    window.addEventListener('resize', onResize);
    const unsubPhone = subscribePhoneViewport(onResize);
    const canvas = canvasRef.current;
    const observer = canvas && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    if (canvas && observer) observer.observe(canvas);
    return () => {
      lastPaint.current = null;
      window.removeEventListener('resize', onResize);
      unsubPhone();
      observer?.disconnect();
    };
  }, [mounted]);

  // Extract primitive display values before useEffect so 25 Hz robot snapshot object churn
  // never triggers full-viewport 2D canvas clear+repaint when reticle telemetry is static.
  const hasRobot = Boolean(robot);
  const heat = computeHeatRingState(
    Math.max(0, robot?.currentHeat ?? 0),
    Math.max(1, robot?.heatLimit ?? 100),
    isMatchFinished,
  );
  const rawLock = computeReticleFireLock(robot, isMatchFinished);
  const robotId = robot?.robotId ?? -1;
  if (!rawLock.locked || fireLockPeakRef.current.robotId !== robotId) {
    fireLockPeakRef.current = { robotId, peakSec: rawLock.locked ? rawLock.tenths / 10 : 0 };
  } else {
    const remSec = rawLock.tenths / 10;
    if (remSec > fireLockPeakRef.current.peakSec) {
      fireLockPeakRef.current.peakSec = remSec;
    }
  }
  const lock = computeReticleFireLock(robot, isMatchFinished, fireLockPeakRef.current.peakSec);
  const telemetry = formatReticleTelemetry(robot, muzzleSpeedMps, isMatchFinished, resolvedLanguage);
  const ammoRemaining = Math.trunc(robot?.ammoRemaining ?? 0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const telemetryKey = previewAimbotCamera || showFovPreview ? null :
      [resolvedLanguage, telemetry.speedText, telemetry.overspeed, telemetry.ammoText].join('|');

    const renderFrame = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const paint = beginReticlePaint(ctx, canvas, lastPaint.current, telemetryKey, showOuterArcs);
      lastPaint.current = paint;
      const { cssW, cssH, paintTelemetry } = paint;

      const nowMs = performance.now();
      if (previewAimbotCamera) drawIndustrialFrame(ctx);
      if (visible) {
        if (showOuterArcs) drawOuterArcs(ctx, paintTelemetry, telemetry);
        drawHeatRing(ctx, heat, lock, nowMs, isEn);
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

      ctx.restore();
      if (visible && heat.isHeatExceeded && heat.sweepRatio > 0.001) {
        rafRef.current = window.requestAnimationFrame(renderFrame);
      } else {
        rafRef.current = null;
      }
    };

    redraw.current = renderFrame;
    renderFrame();
    return () => {
      redraw.current = null;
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
    isMatchFinished,
    isEn,
    hasRobot,
    heat.sweepRatio,
    heat.tier,
    heat.color,
    heat.isHeatExceeded,
    lock.locked,
    lock.tenths,
    lock.seconds,
    lock.durationSeconds,
    ammoRemaining,
    telemetry.speedLabel,
    telemetry.speedText,
    telemetry.overspeed,
    telemetry.ammoLabel,
    telemetry.ammoText,
    telemetry.ammoAlert,
  ]);

  if (!mounted) return null;

  return (
    <canvas
      ref={canvasRef}
      data-heat-reticle-canvas="true"
      data-autoaim-fov-preview={activeFovPreviewDeg !== null ? String(activeFovPreviewDeg) : undefined}
      className={`pointer-events-none fixed inset-0 h-full w-full ${showFovPreview ? 'z-[75]' : 'z-10'}`}
      style={{ fontVariantNumeric: 'tabular-nums' }}
      aria-hidden="true"
    />
  );
}, areHeatReticlePropsEqual);
