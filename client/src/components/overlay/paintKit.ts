/** Drawing helpers shared by the overlay's canvas items. Sizes are CSS pixels. */

/** Draws one frame. `tMs` is session time; `isInside` is false when the frame is outside the log. */
export type Painter = (ctx: CanvasRenderingContext2D, width: number, height: number, tMs: number, isInside: boolean) => void;

export const PANEL_FILL = 'rgba(0,0,0,0.55)';
export const TRACK_FILL = 'rgba(255,255,255,0.18)';
export const TEXT = '#ffffff';
export const TEXT_DIM = 'rgba(255,255,255,0.72)';
export const GOOD = '#22c55e';
export const WARN = '#f59e0b';
export const BAD = '#ef4444';
export const NEUTRAL = 'rgba(255,255,255,0.35)';
export const FONT = 'ui-sans-serif, system-ui, sans-serif';

/**
 * Matches the backing store to the canvas's on-screen size and returns a
 * context in CSS pixels, or null when the canvas can't draw (hidden, or jsdom).
 */
export function prepareCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; width: number; height: number } | null {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width <= 0 || height <= 0) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const ratio = window.devicePixelRatio || 1;
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export function panel(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  roundRect(ctx, 0, 0, width, height, Math.min(width, height) * 0.14);
  ctx.fillStyle = PANEL_FILL;
  ctx.fill();
}

export interface TextOptions {
  size: number;
  color?: string;
  weight?: number;
  align?: CanvasTextAlign;
  baseline?: CanvasTextBaseline;
  /** Shrinks the font until the text fits this width. */
  maxWidth?: number;
}

export function text(ctx: CanvasRenderingContext2D, value: string, x: number, y: number, options: TextOptions): void {
  const { color = TEXT, weight = 500, align = 'left', baseline = 'middle', maxWidth } = options;
  let size = options.size;
  ctx.font = `${weight} ${size}px ${FONT}`;
  if (maxWidth != null && maxWidth > 0) {
    const measured = ctx.measureText(value).width;
    if (measured > maxWidth) {
      size = Math.max(4, (size * maxWidth) / measured);
      ctx.font = `${weight} ${size}px ${FONT}`;
    }
  }
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  ctx.fillText(value, x, y);
}

/** Panel with a short centered note, for items missing a channel or waiting on data. */
export function notePainter(title: string, note: string): Painter {
  return (ctx, width, height) => {
    panel(ctx, width, height);
    const pad = Math.min(width, height) * 0.08;
    text(ctx, title, width / 2, height * 0.38, { size: Math.min(height * 0.2, width * 0.12), weight: 600, align: 'center', maxWidth: width - 2 * pad });
    text(ctx, note, width / 2, height * 0.64, { size: Math.min(height * 0.13, width * 0.08), color: TEXT_DIM, align: 'center', maxWidth: width - 2 * pad });
  };
}

/** Horizontal track with a fill from `from` to `to` (fractions of the width). */
export function hBar(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, from: number, to: number, color: string): void {
  roundRect(ctx, x, y, w, h, h / 2);
  ctx.fillStyle = TRACK_FILL;
  ctx.fill();
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  if (end - start <= 0) return;
  roundRect(ctx, x + start * w, y, (end - start) * w, h, h / 2);
  ctx.fillStyle = color;
  ctx.fill();
}

/** Vertical track filled `fraction` from the bottom. */
export function vBar(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, fraction: number, color: string): void {
  roundRect(ctx, x, y, w, h, w / 2);
  ctx.fillStyle = TRACK_FILL;
  ctx.fill();
  if (fraction <= 0) return;
  const filled = h * Math.min(1, fraction);
  roundRect(ctx, x, y + h - filled, w, filled, Math.min(w / 2, filled / 2));
  ctx.fillStyle = color;
  ctx.fill();
}

export function tick(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, width: number, color = TEXT): void {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.stroke();
}

/** Blue (cold, 0) through green and amber to red (hot, 1). */
export function heatColor(fraction: number): string {
  const f = Math.min(1, Math.max(0, fraction));
  return `hsl(${Math.round(220 - 220 * f)}, 85%, 52%)`;
}
