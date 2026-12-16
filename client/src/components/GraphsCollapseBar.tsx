import { ChevronDown, ChevronRight, LineChart } from 'lucide-react';

interface GraphsCollapseBarProps {
  isCollapsed: boolean;
  /** "Graphs" or "Table", whichever view sits under the video. */
  label: string;
  onToggle: () => void;
}

/** Header that hides the graphs under the video, so the video can take the whole view. */
export function GraphsCollapseBar({ isCollapsed, label, onToggle }: GraphsCollapseBarProps) {
  return (
    <div className="flex items-center gap-2 px-3 h-8 border-b border-border bg-card/40 flex-shrink-0">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!isCollapsed}
        title={isCollapsed ? `Show the ${label.toLowerCase()}` : `Hide the ${label.toLowerCase()} to make the video bigger`}
        className="flex items-center gap-1.5 text-xs font-medium text-foreground/80 hover:text-foreground"
      >
        {isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        <LineChart className="w-3.5 h-3.5 text-primary-text" />
        {label}
      </button>
      {isCollapsed && <span className="text-xs text-muted-foreground">Hidden. The video uses the full view.</span>}
    </div>
  );
}
