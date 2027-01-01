import { vi } from 'vitest';

/** Keep each HUD layer's paint styles separate, just as on a real canvas. */
export function mockHudCanvas() {
  type HudContext = Partial<CanvasRenderingContext2D>;
  const contexts = new WeakMap<HTMLCanvasElement, HudContext>();
  const styles: string[] = [];
  const cleared = new Set<HTMLCanvasElement>();

  const prototype: { getContext(kind: '2d'): HudContext | null } = HTMLCanvasElement.prototype;
  vi.spyOn(prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement, kind: string,
  ) {
    if (kind !== '2d') return null;
    const existing = contexts.get(this);
    if (existing) return existing;

    const ctx: HudContext = {
      canvas: this,
      fillStyle: '#000',
      strokeStyle: '#000',
      clearRect: () => { cleared.add(this); },
      fill: () => { styles.push(String(ctx.fillStyle)); },
      fillRect: () => { styles.push(String(ctx.fillStyle)); },
      stroke: () => { styles.push(String(ctx.strokeStyle)); },
      strokeRect: () => { styles.push(String(ctx.strokeStyle)); },
      save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), translate: vi.fn(), scale: vi.fn(),
      beginPath: vi.fn(), closePath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(),
      arc: vi.fn(), arcTo: vi.fn(), ellipse: vi.fn(), rect: vi.fn(), clip: vi.fn(),
      drawImage: vi.fn(), fillText: vi.fn(),
    };
    contexts.set(this, ctx);
    return ctx;
  });

  return { cleared, styles };
}
