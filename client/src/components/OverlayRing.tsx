import { ringFraction } from '../lib/overlaySettings';

// A 270° tach face with the gap at the bottom: from 7:30 clockwise to 4:30.
const RING_PATH = 'M 21.72 78.28 A 40 40 0 1 1 78.28 78.28';
const STROKE = 9;
// Length of the peak mark along the normalized 100-long path.
const PEAK_MARK = 1.6;

/** Dash offset that fills the ring to `fraction` (the path is normalized to length 100). */
export function ringDashOffset(fraction: number): number {
  return 100 * (1 - fraction);
}

export interface RingElements {
  fill: SVGPathElement;
  text: SVGTextElement;
  peak?: SVGPathElement;
}

export interface RingReading {
  value: number | null;
  valueText: string;
  min: number;
  max: number;
  /** Fill and number color, already toned for warn/critical. */
  color: string;
  textColor: string;
  /** Highest value so far, or null to hide the mark. */
  peak: number | null;
}

/** Sets the fill, number and peak mark of a ring. Called every frame, so it touches the DOM directly. */
export function drawRing({ fill, text, peak }: RingElements, reading: RingReading): void {
  const fraction = ringFraction(reading.value, reading.min, reading.max);
  fill.style.strokeDashoffset = String(ringDashOffset(fraction));
  fill.style.stroke = reading.color;
  // A round cap on an empty ring would still draw a dot.
  fill.style.opacity = fraction > 0 ? '1' : '0';
  text.textContent = reading.valueText;
  text.style.fill = reading.textColor;
  if (!peak) return;
  if (reading.peak == null) {
    peak.style.opacity = '0';
    return;
  }
  const peakFraction = ringFraction(reading.peak, reading.min, reading.max);
  peak.style.strokeDashoffset = String(-(peakFraction * 100 - PEAK_MARK / 2));
  peak.style.opacity = '1';
}

/** The name sits in the gap at the bottom; longer names shrink to stay inside the dial. */
function labelFontSize(label: string): number {
  return Math.max(6, Math.min(10, 90 / Math.max(label.length, 1)));
}

interface OverlayRingProps {
  label: string;
  unit: string;
  color: string;
  fillRef: (el: SVGPathElement | null) => void;
  valueRef: (el: SVGTextElement | null) => void;
  /** Present when the ring marks its highest value so far. */
  peakRef?: (el: SVGPathElement | null) => void;
}

/** A ring that fills around like a tach, with the live number in the middle. */
export function OverlayRing({ label, unit, color, fillRef, valueRef, peakRef }: OverlayRingProps) {
  return (
    <svg
      viewBox="0 0 100 100"
      className="block aspect-square drop-shadow"
      style={{ height: 'calc(var(--overlay-size) * 100cqh)' }}
      role="img"
      aria-label={`${label} gauge`}
    >
      <circle cx="50" cy="50" r="47" fill="rgba(0,0,0,0.55)" />
      <path d={RING_PATH} fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth={STROKE} strokeLinecap="round" />
      <path
        ref={fillRef}
        d={RING_PATH}
        fill="none"
        stroke={color}
        strokeWidth={STROKE}
        strokeLinecap="round"
        pathLength={100}
        strokeDasharray="100 100"
        style={{ strokeDashoffset: 100, opacity: 0 }}
      />
      {peakRef && (
        <path
          ref={peakRef}
          data-testid="ring-peak"
          d={RING_PATH}
          fill="none"
          stroke="white"
          strokeWidth={STROKE + 4}
          pathLength={100}
          strokeDasharray={`${PEAK_MARK} 200`}
          style={{ opacity: 0 }}
        />
      )}
      <text
        ref={valueRef}
        aria-label={`${label} value`}
        x="50"
        y="54"
        textAnchor="middle"
        fill="white"
        fontSize="20"
        fontWeight="600"
        className="tabular"
      />
      {unit && (
        <text x="50" y="68" textAnchor="middle" fill="rgba(255,255,255,0.7)" fontSize="9">{unit}</text>
      )}
      <text x="50" y="95" textAnchor="middle" fill="rgba(255,255,255,0.85)" fontSize={labelFontSize(label)}>{label}</text>
    </svg>
  );
}
