import { describe, expect, it } from 'vitest';
import {
  itemKindDef,
  newOverlayItem,
  resolveItemChannels,
  resolveSlot,
  sanitizeOverlayItem,
  type SourceChannel,
} from './overlayItems';

function channel(name: string, extra: Partial<SourceChannel> = {}): SourceChannel {
  return { id: name.length, name, label: name, units: '', color: '#fff', hasData: true, isOpen: false, ...extra };
}

describe('resolveSlot', () => {
  const slot = { key: 'lat', label: 'Lateral G', roles: ['lat_accel'], pattern: /lateralacc/ };

  it('prefers the role match with the lowest rank', () => {
    const channels = [
      channel('GPS_LateralAcc', { role: 'lat_accel', roleRank: 2 }),
      channel('LateralAcc', { role: 'lat_accel', roleRank: 0 }),
    ];

    expect(resolveSlot(slot, undefined, channels)).toBe('LateralAcc');
  });

  it('falls back to the name pattern without a role match', () => {
    expect(resolveSlot(slot, undefined, [channel('Lateral_Acc_Raw')])).toBe('Lateral_Acc_Raw');
  });

  it('keeps the user pick when the log has it', () => {
    const channels = [channel('LateralAcc', { role: 'lat_accel' }), channel('Custom')];

    expect(resolveSlot(slot, 'Custom', channels)).toBe('Custom');
  });

  it('ignores a pick the log does not have and channels without data', () => {
    const channels = [channel('LateralAcc', { role: 'lat_accel', hasData: false }), channel('LateralAccel2')];

    expect(resolveSlot(slot, 'Gone', channels)).toBe('LateralAccel2');
  });

  it('returns blank when nothing fits', () => {
    expect(resolveSlot({ key: 'x', label: 'X' }, undefined, [channel('A')])).toBe('');
  });
});

describe('resolveItemChannels', () => {
  it('finds the gas-car gear and steering by name', () => {
    const channels = ['S8_gear', 'S8_swa', 'S8_tps1'].map((n) => channel(n));

    expect(resolveItemChannels(newOverlayItem('gear'), channels)).toEqual({ gear: 'S8_gear' });
    expect(resolveItemChannels(newOverlayItem('steering'), channels)).toEqual({ steering: 'S8_swa' });
  });

  it('leaves a slot blank when the log has nothing for it', () => {
    expect(resolveItemChannels(newOverlayItem('power'), [channel('S8_RPM')])).toEqual({ voltage: '', current: '' });
  });
});

describe('sanitizeOverlayItem', () => {
  it('keeps a valid item and drops non-string channel picks', () => {
    expect(sanitizeOverlayItem({ id: 'a', kind: 'gg', channels: { lat: 'X', long: 3 } }))
      .toEqual({ id: 'a', kind: 'gg', channels: { lat: 'X' } });
  });

  it.each([null, 'x', { id: '', kind: 'gg' }, { id: 'a', kind: 'nope' }])('rejects %j', (raw) => {
    expect(sanitizeOverlayItem(raw)).toBeNull();
  });
});

describe('itemKindDef', () => {
  it('throws for an unknown kind', () => {
    expect(() => itemKindDef('nope' as never)).toThrow(/Unknown overlay item kind/);
  });
});
