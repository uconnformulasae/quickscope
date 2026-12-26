// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { LEFT_SIDEBAR, RIGHT_SIDEBAR, clampWidth } from './useSidebarWidths';

describe('sidebar width bounds', () => {
  it('keeps a minimum and does not cap how wide a sidebar can grow', () => {
    expect(clampWidth(50, LEFT_SIDEBAR)).toBe(LEFT_SIDEBAR.min);
    expect(clampWidth(50, RIGHT_SIDEBAR)).toBe(RIGHT_SIDEBAR.min);
    expect(clampWidth(2000, LEFT_SIDEBAR)).toBe(2000);
    expect(clampWidth(2000, RIGHT_SIDEBAR)).toBe(2000);
    expect(LEFT_SIDEBAR).not.toHaveProperty('max');
    expect(RIGHT_SIDEBAR).not.toHaveProperty('max');
  });
});
