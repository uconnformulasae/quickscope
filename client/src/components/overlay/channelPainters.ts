/** Canvas styles for a single channel: bars, sparkline and shift lights. */
import { interpolateValue } from '../../lib/chart-utils';
import { peakUpTo, prefixMax, samplesBetween } from '../../lib/overlaySeries';
import { ringFraction, toneColor, toneFor, type OverlayStyle, type ShownOverlayChannel } from '../../lib/overlaySettings';
import { formatOverlayValue } from '../../lib/videoOverlay';
import { BAD, GOOD, hBar, panel, roundRect, text, TEXT, TEXT_DIM, tick, vBar, WARN, type Painter } from './paintKit';

export type CanvasChannelStyle = Extract<OverlayStyle, 'bar' | 'vbar' | 'center' | 'spark' | 'graph' | 'lights'>;

const CANVAS_STYLES = new Set<string>(['bar', 'vbar', 'center', 'spark', 'graph', 'lights'] satisfies CanvasChannelStyle[]);

export function isCanvasStyle(style: OverlayStyle): style is CanvasChannelStyle {
  return CANVAS_STYLES.has(style);
}

const SPARK_WINDOW_MS = 10_000;
const GRAPH_WINDOW_MS = 20_000;
const LIGHT_COUNT = 10;
const FLASH_PERIOD_MS = 120;

/** Header row: name on the left, value and unit on the right. */
function header(ctx: CanvasRenderingContext2D, width: number, height: number, channel: ShownOverlayChannel, valueText: string, valueColor: string): void {
  const pad = height * 0.12;
  const size = height * 0.3;
  const valueWithUnit = channel.unit ? `${valueText} ${channel.unit}` : valueText;
  ctx.font = `600 ${size}px ui-sans-serif, system-ui, sans-serif`;
  const valueWidth = ctx.measureText(valueWithUnit).width;
  text(ctx, valueWithUnit, width - pad, height * 0.3, { size, weight: 600, align: 'right', color: valueColor });
  text(ctx, channel.label, pad, height * 0.3, { size: size * 0.9, color: TEXT_DIM, maxWidth: width - 3 * pad - valueWidth });
}

/** Paints `channel` in its canvas style. */
export function channelPainter(channel: ShownOverlayChannel & { style: CanvasChannelStyle }): Painter {
  const { samples, min, max, warn, crit, color } = channel;
  const peaks = channel.showPeak ? prefixMax(samples) : null;

  const reading = (tMs: number, isInside: boolean) => {
    const value = isInside ? interpolateValue(samples, tMs) : null;
    const tone = toneFor(value, warn, crit);
    return { value, tone, valueText: formatOverlayValue(value), fill: toneColor(tone, color), textColor: toneColor(tone, TEXT) };
  };
  const peakFraction = (tMs: number, isInside: boolean): number | null => {
    if (!peaks || !isInside) return null;
    const peak = peakUpTo(samples, peaks, tMs);
    return peak == null ? null : ringFraction(peak, min, max);
  };

  switch (channel.style) {
    case 'bar':
      return (ctx, width, height, tMs, isInside) => {
        const { value, valueText, fill, textColor } = reading(tMs, isInside);
        panel(ctx, width, height);
        header(ctx, width, height, channel, valueText, textColor);
        const pad = height * 0.12;
        const barY = height * 0.58;
        const barH = height * 0.26;
        hBar(ctx, pad, barY, width - 2 * pad, barH, 0, ringFraction(value, min, max), fill);
        const peak = peakFraction(tMs, isInside);
        if (peak != null) {
          const x = pad + peak * (width - 2 * pad);
          tick(ctx, x, barY - barH * 0.25, x, barY + barH * 1.25, Math.max(1.5, height * 0.05));
        }
      };
    case 'center':
      return (ctx, width, height, tMs, isInside) => {
        const { value, valueText, fill, textColor } = reading(tMs, isInside);
        panel(ctx, width, height);
        header(ctx, width, height, channel, valueText, textColor);
        const pad = height * 0.12;
        const barY = height * 0.58;
        const barH = height * 0.26;
        const zero = ringFraction(0, min, max);
        hBar(ctx, pad, barY, width - 2 * pad, barH, zero, ringFraction(value, min, max), fill);
        const zeroX = pad + zero * (width - 2 * pad);
        tick(ctx, zeroX, barY - barH * 0.3, zeroX, barY + barH * 1.3, Math.max(1, height * 0.035), TEXT_DIM);
      };
    case 'vbar':
      return (ctx, width, height, tMs, isInside) => {
        const { value, valueText, fill, textColor } = reading(tMs, isInside);
        panel(ctx, width, height);
        const pad = width * 0.1;
        text(ctx, valueText, width / 2, height * 0.08, { size: height * 0.09, weight: 600, align: 'center', color: textColor, maxWidth: width - pad });
        const barW = width * 0.4;
        const barX = (width - barW) / 2;
        const barY = height * 0.16;
        const barH = height * 0.7;
        vBar(ctx, barX, barY, barW, barH, ringFraction(value, min, max), fill);
        const peak = peakFraction(tMs, isInside);
        if (peak != null) {
          const y = barY + barH * (1 - peak);
          tick(ctx, barX - barW * 0.25, y, barX + barW * 1.25, y, Math.max(1.5, width * 0.06));
        }
        text(ctx, channel.label, width / 2, height * 0.93, { size: height * 0.07, color: TEXT_DIM, align: 'center', maxWidth: width - pad });
      };
    case 'spark':
      return (ctx, width, height, tMs, isInside) => {
        const { valueText, fill, textColor } = reading(tMs, isInside);
        panel(ctx, width, height);
        header(ctx, width, height, channel, valueText, textColor);
        if (!isInside) return;
        const pad = height * 0.12;
        const top = height * 0.55;
        const bottom = height - pad;
        const left = pad;
        const right = width - pad;
        const recent = samplesBetween(samples, tMs - SPARK_WINDOW_MS, tMs);
        if (recent.length < 2) return;
        const xAt = (t: number) => left + ((t - (tMs - SPARK_WINDOW_MS)) / SPARK_WINDOW_MS) * (right - left);
        const yAt = (v: number) => bottom - ringFraction(v, min, max) * (bottom - top);
        ctx.beginPath();
        recent.forEach((sample, i) => {
          if (i === 0) ctx.moveTo(xAt(sample.timestamp), yAt(sample.value));
          else ctx.lineTo(xAt(sample.timestamp), yAt(sample.value));
        });
        ctx.strokeStyle = fill;
        ctx.lineWidth = Math.max(1.2, height * 0.04);
        ctx.lineJoin = 'round';
        ctx.stroke();
        const last = recent[recent.length - 1];
        ctx.beginPath();
        ctx.arc(xAt(last.timestamp), yAt(last.value), Math.max(1.5, height * 0.05), 0, Math.PI * 2);
        ctx.fillStyle = fill;
        ctx.fill();
      };
    case 'graph':
      return (ctx, width, height, tMs, isInside) => {
        const { valueText, fill, textColor } = reading(tMs, isInside);
        panel(ctx, width, height);
        const pad = height * 0.09;
        text(ctx, channel.label.toUpperCase(), pad, height * 0.13, {
          size: height * 0.11, weight: 600, color: TEXT_DIM, maxWidth: width - 2 * pad,
        });
        ctx.font = `600 ${height * 0.13}px ui-sans-serif, system-ui, sans-serif`;
        const unitWidth = channel.unit ? ctx.measureText(channel.unit).width + pad : 0;
        text(ctx, valueText, pad, height * 0.38, {
          size: height * 0.27, weight: 700, color: textColor, maxWidth: width - 2 * pad - unitWidth,
        });
        if (channel.unit) {
          text(ctx, channel.unit, width - pad, height * 0.4, { size: height * 0.13, weight: 600, align: 'right', color: fill });
        }
        if (!isInside) return;
        const top = height * 0.56;
        const bottom = height - pad * 0.6;
        const left = pad * 0.6;
        const right = width - pad * 0.6;
        const from = tMs - GRAPH_WINDOW_MS;
        const recent = samplesBetween(samples, from, tMs);
        if (recent.length < 2) return;
        const xAt = (t: number) => left + ((t - from) / GRAPH_WINDOW_MS) * (right - left);
        const yAt = (v: number) => bottom - ringFraction(v, min, max) * (bottom - top);
        ctx.beginPath();
        ctx.moveTo(xAt(recent[0].timestamp), bottom);
        for (const sample of recent) ctx.lineTo(xAt(sample.timestamp), yAt(sample.value));
        ctx.lineTo(xAt(recent[recent.length - 1].timestamp), bottom);
        ctx.closePath();
        ctx.fillStyle = fill;
        ctx.globalAlpha = 0.35;
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.beginPath();
        recent.forEach((sample, i) => {
          if (i === 0) ctx.moveTo(xAt(sample.timestamp), yAt(sample.value));
          else ctx.lineTo(xAt(sample.timestamp), yAt(sample.value));
        });
        ctx.strokeStyle = fill;
        ctx.lineWidth = Math.max(1, height * 0.02);
        ctx.lineJoin = 'round';
        ctx.stroke();
      };
    case 'lights':
      return (ctx, width, height, tMs, isInside) => {
        const { value, valueText, tone } = reading(tMs, isInside);
        panel(ctx, width, height);
        const pad = height * 0.12;
        const lit = Math.round(ringFraction(value, min, max) * LIGHT_COUNT);
        const isFlashing = tone === 'crit' && Math.floor(tMs / FLASH_PERIOD_MS) % 2 === 0;
        const gap = (width - 2 * pad) * 0.02;
        const lightW = (width - 2 * pad - gap * (LIGHT_COUNT - 1)) / LIGHT_COUNT;
        const lightH = height * 0.42;
        for (let i = 0; i < LIGHT_COUNT; i++) {
          const x = pad + i * (lightW + gap);
          const position = i / (LIGHT_COUNT - 1);
          const onColor = isFlashing ? '#3b82f6' : position < 0.6 ? GOOD : position < 0.85 ? WARN : BAD;
          const isOn = tone === 'crit' ? isFlashing : i < lit;
          roundRect(ctx, x, pad, lightW, lightH, lightH * 0.3);
          ctx.fillStyle = isOn ? onColor : 'rgba(255,255,255,0.12)';
          ctx.fill();
        }
        const footer = channel.unit ? `${channel.label}  ${valueText} ${channel.unit}` : `${channel.label}  ${valueText}`;
        text(ctx, footer, width / 2, height * 0.77, { size: height * 0.24, color: TEXT_DIM, align: 'center', maxWidth: width - 2 * pad });
      };
  }
}
