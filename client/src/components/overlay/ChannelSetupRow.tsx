import { useMemo } from 'react';
import {
  gaugeBounds, OVERLAY_STYLES, PEAK_STYLES, RANGED_STYLES, type OverlayChannelSetting, type OverlayStyle,
} from '../../lib/overlaySettings';
import { formatOverlayValue, type OverlayChannel } from '../../lib/videoOverlay';
import { NumberSettingInput } from './NumberSettingInput';

interface ChannelSetupRowProps {
  channel: OverlayChannel;
  setting: OverlayChannelSetting;
  onChange: (patch: Partial<OverlayChannelSetting>) => void;
  onReset: () => void;
}

/** The color picker only takes `#rrggbb`; chart colors can be any CSS color. */
function pickerColor(color: string): string {
  if (/^#[0-9a-f]{6}$/i.test(color)) return color.toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(color);
  return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase() : '#ffffff';
}

const selectClass = 'w-full h-7 px-1 rounded-md bg-background border border-border text-xs text-foreground';

/** One open channel's look on the video: name, style, range, warning levels and peak mark. */
export function ChannelSetupRow({ channel, setting, onChange, onReset }: ChannelSetupRowProps) {
  const isRanged = RANGED_STYLES.has(setting.style);
  const fromData = useMemo(
    () => (isRanged ? gaugeBounds(setting.style, channel.samples, { min: null, max: null }) : null),
    [isRanged, setting.style, channel.samples],
  );
  const hint = OVERLAY_STYLES.find((s) => s.style === setting.style)?.hint;
  const shownColor = setting.color ?? pickerColor(channel.color);
  // Numbers are plain white text, so a color would change nothing on the video.
  const hasColor = setting.style !== 'number' && setting.style !== 'off';
  const dataPlaceholder = (value: number | undefined) => (value == null ? 'From data' : `${formatOverlayValue(value)} (data)`);

  return (
    <div className="rounded border border-border/60 p-2 space-y-1.5" aria-label={`${channel.label} overlay`} role="group">
      <div className="flex items-center gap-1.5 text-xs">
        {hasColor && <input
          type="color"
          aria-label={`Video color for ${channel.label}`}
          title="Color on the video only. The graph keeps its own color."
          value={shownColor}
          onChange={(e) => onChange({ color: e.target.value })}
          className="h-5 w-5 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0"
        />}
        <span className="truncate text-muted-foreground flex-1">{channel.label}</span>
        {hasColor && setting.color && (
          <button
            type="button"
            onClick={() => onChange({ color: null })}
            title="Use the graph's color again"
            className="text-muted-foreground hover:text-foreground"
          >
            Graph color
          </button>
        )}
        <button type="button" onClick={onReset} className="text-muted-foreground hover:text-foreground">
          Reset
        </button>
      </div>
      <div className="flex gap-1.5">
        <input
          aria-label={`Name shown for ${channel.label}`}
          value={setting.name}
          placeholder={channel.label}
          onChange={(e) => onChange({ name: e.target.value })}
          className="flex-1 min-w-0 h-7 px-1.5 rounded-md bg-background border border-border text-xs text-foreground"
        />
        <select
          aria-label={`How ${channel.label} shows`}
          value={setting.style}
          title={hint}
          onChange={(e) => onChange({ style: e.target.value as OverlayStyle })}
          className={`${selectClass} !w-32`}
        >
          {OVERLAY_STYLES.map(({ style, label, hint: optionHint }) => (
            <option key={style} value={style} title={optionHint}>{label}</option>
          ))}
        </select>
      </div>
      {isRanged && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <NumberSettingInput
            label="Min"
            ariaLabel={`Min for ${channel.label}`}
            value={setting.min}
            placeholder={dataPlaceholder(fromData?.min)}
            onCommit={(min) => onChange({ min })}
          />
          <NumberSettingInput
            label="Max"
            ariaLabel={`Max for ${channel.label}`}
            value={setting.max}
            placeholder={dataPlaceholder(fromData?.max)}
            onCommit={(max) => onChange({ max })}
          />
        </div>
      )}
      {setting.style !== 'off' && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <NumberSettingInput
            label="Warn"
            ariaLabel={`Warning level for ${channel.label}`}
            value={setting.warn}
            placeholder="Never"
            onCommit={(warn) => onChange({ warn })}
          />
          <NumberSettingInput
            label="Critical"
            ariaLabel={`Critical level for ${channel.label}`}
            value={setting.crit}
            placeholder="Never"
            onCommit={(crit) => onChange({ crit })}
          />
        </div>
      )}
      {PEAK_STYLES.has(setting.style) && (
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" checked={setting.showPeak} onChange={(e) => onChange({ showPeak: e.target.checked })} />
          Mark the highest value so far
        </label>
      )}
    </div>
  );
}
