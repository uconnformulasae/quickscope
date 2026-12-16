/**
 * Where each overlay item sits on the video, and how big it is. Everything is
 * a fraction of the video area, so a layout holds as the player is resized.
 */
import type { OverlayStyle, ShownOverlayChannel } from './overlaySettings';

export interface WidgetLayout {
  /** Left edge, 0 to 1 of the video width. */
  x: number;
  /** Top edge, 0 to 1 of the video height. */
  y: number;
  /** Item height as a fraction of the video height. */
  size: number;
}

export type OverlayLayouts = Record<string, WidgetLayout>;

export const MIN_WIDGET_SIZE = 0.03;
export const MAX_WIDGET_SIZE = 0.8;

const MARGIN = 0.01;
// About 18 px tall (10 px text) at the default 224 px player.
const NUMBER_SIZE = 0.08;
// Laid out assuming a 16:9 picture until the user moves things.
const ASSUMED_ASPECT = 16 / 9;

/** Width over height, and default height, of each drawn channel style. */
export const CHANNEL_WIDGET_SHAPE: Record<Exclude<OverlayStyle, 'off' | 'number'>, { aspect: number; size: number }> = {
  ring: { aspect: 1, size: 0.3 },
  bar: { aspect: 4, size: 0.1 },
  vbar: { aspect: 0.26, size: 0.3 },
  center: { aspect: 4, size: 0.1 },
  spark: { aspect: 3, size: 0.12 },
  graph: { aspect: 2, size: 0.22 },
  lights: { aspect: 4.5, size: 0.1 },
};

/** An added item's shape, for its starting spot. */
export interface ItemShape {
  key: string;
  aspect: number;
  size: number;
}

export function widgetKey(channel: Pick<ShownOverlayChannel, 'sourceName'>): string {
  return `channel:${channel.sourceName}`;
}

export function itemWidgetKey(itemId: string): string {
  return `item:${itemId}`;
}

/** Places boxes in rows: from `fromRight` or left, going down from the top or up from the bottom. */
function flow(shapes: ItemShape[], fromRight: boolean, fromBottom: boolean, layouts: OverlayLayouts): void {
  let cursor = MARGIN;
  let rowStart = MARGIN;
  let rowHeight = 0;
  for (const shape of shapes) {
    const width = (shape.size * shape.aspect) / ASSUMED_ASPECT;
    if (cursor > MARGIN && cursor + width > 1 - MARGIN) {
      rowStart += rowHeight + MARGIN;
      cursor = MARGIN;
      rowHeight = 0;
    }
    const x = fromRight ? 1 - cursor - width : cursor;
    const y = fromBottom ? 1 - rowStart - shape.size : rowStart;
    layouts[shape.key] = { x: clamp(x, 0, 1), y: clamp(y, 0, Math.max(0, 1 - shape.size)), size: shape.size };
    cursor += width + MARGIN;
    rowHeight = Math.max(rowHeight, shape.size);
  }
}

/**
 * Starting spots: numbers stacked down the top-left, drawn channels in rows
 * from the top-right, added items in rows along the bottom. A saved layout
 * replaces these one item at a time.
 */
export function defaultLayouts(channels: ShownOverlayChannel[], items: ItemShape[] = []): OverlayLayouts {
  const layouts: OverlayLayouts = {};
  let numberIndex = 0;
  const drawn: ItemShape[] = [];
  for (const channel of channels) {
    if (channel.style === 'number') {
      const y = MARGIN + numberIndex * (NUMBER_SIZE + MARGIN);
      layouts[widgetKey(channel)] = { x: MARGIN, y: Math.min(y, 1 - NUMBER_SIZE), size: NUMBER_SIZE };
      numberIndex += 1;
    } else {
      drawn.push({ key: widgetKey(channel), ...CHANNEL_WIDGET_SHAPE[channel.style] });
    }
  }
  flow(drawn, true, false, layouts);
  flow(items, false, true, layouts);
  return layouts;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Moved by a drag of (dx, dy) video fractions. `width` and `height` are the
 * item's own size in video fractions, so it cannot leave the picture.
 */
export function movedLayout(start: WidgetLayout, dx: number, dy: number, width: number, height: number): WidgetLayout {
  return {
    ...start,
    x: clamp(start.x + dx, 0, Math.max(0, 1 - width)),
    y: clamp(start.y + dy, 0, Math.max(0, 1 - height)),
  };
}

/** Scaled by `factor`, kept between the size limits and above the bottom edge. */
export function resizedLayout(start: WidgetLayout, factor: number): WidgetLayout {
  const size = clamp(start.size * factor, MIN_WIDGET_SIZE, Math.min(MAX_WIDGET_SIZE, 1 - start.y));
  return { ...start, size: Math.max(MIN_WIDGET_SIZE, size) };
}

export function sanitizeWidgetLayout(raw: unknown): WidgetLayout | null {
  if (!raw || typeof raw !== 'object') return null;
  const { x, y, size } = raw as Record<string, unknown>;
  const isFraction = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 1;
  if (!isFraction(x) || !isFraction(y) || !isFraction(size)) return null;
  return { x, y, size: clamp(size, MIN_WIDGET_SIZE, MAX_WIDGET_SIZE) };
}
