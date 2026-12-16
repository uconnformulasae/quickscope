import { useId, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import type { LocalSession } from '../lib/api';
import { applySuggestion, sanitizeSearch, suggest, type Suggestion } from '../lib/teamSearch';

interface TeamSearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  /** Where the suggested values come from. */
  sessions: LocalSession[];
}

/** The team database search field, with values to choose while typing. */
export function TeamSearchBox({ value, onChange, sessions }: TeamSearchBoxProps) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const options = useMemo(() => suggest(sessions, value), [sessions, value]);
  const shown = open && options.length > 0;

  const type = (next: string) => {
    onChange(sanitizeSearch(next));
    setOpen(true);
    setActive(-1);
  };
  const choose = (option: Suggestion) => {
    onChange(applySuggestion(value, option.value));
    setOpen(false);
    setActive(-1);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!shown) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive(i => (i < 0 && step < 0 ? options.length - 1 : (i + step + options.length) % options.length));
    } else if (e.key === 'Enter' && options[active]) {
      e.preventDefault();
      choose(options[active]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div className="relative">
      <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
      <input
        role="combobox"
        aria-label="Search the team database"
        aria-expanded={shown}
        aria-controls={listId}
        aria-activedescendant={shown && active >= 0 ? `${listId}-${active}` : undefined}
        autoComplete="off"
        placeholder="Search name, event, track, date…"
        value={value}
        onChange={e => type(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => setOpen(false)}
        className="pl-8 pr-3 h-8 w-72 rounded-lg text-[13px] bg-muted/60 border border-transparent text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary/50"
      />
      {shown && (
        <ul id={listId} role="listbox" className="absolute left-0 top-full mt-1 z-30 w-full rounded-md border border-border bg-card py-1 shadow-lg">
          {options.map((o, i) => (
            <li
              key={`${o.field}-${o.value}`}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              // Keeps the input focused, so blur doesn't close the list before the click lands.
              onMouseDown={e => e.preventDefault()}
              onClick={() => choose(o)}
              className={`px-3 py-1.5 text-xs cursor-pointer truncate ${i === active ? 'bg-muted' : 'hover:bg-muted/50'}`}
            >
              {o.value} <span className="text-muted-foreground">— {o.field}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
