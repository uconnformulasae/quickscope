import { useState } from 'react';
import { CHOICE_RULE, MAX_CHOICE_LENGTH, choiceError } from '../lib/detailValue';
import { sanitizeSearch } from '../lib/teamSearch';

const OWN = '__own__';          // never a real value: values start with a letter or number

interface ChoiceFieldProps {
  label: string;
  value: string;
  options: string[];
  /** The text of the empty choice. */
  blank: string;
  className: string;
  onChange: (value: string) => void;
}

/** A dropdown with "Add your own…", which opens a text field below it. */
export function ChoiceField({ label, value, options, blank, className, onChange }: ChoiceFieldProps) {
  const [own, setOwn] = useState(false);
  const ownLabel = `Your own ${label.toLowerCase()}`;
  return (
    <>
      <select
        aria-label={label}
        className={className}
        value={own ? OWN : value}
        onChange={e => {
          const picked = e.target.value;
          setOwn(picked === OWN);
          onChange(picked === OWN ? '' : picked);
        }}
      >
        <option value="">{blank}</option>
        {options.map(o => <option key={o} value={o}>{o}</option>)}
        <option value={OWN}>Add your own…</option>
      </select>
      {own && (
        <>
          <input
            aria-label={ownLabel}
            placeholder={ownLabel}
            className={`${className} mt-1.5`}
            value={value}
            maxLength={MAX_CHOICE_LENGTH}
            autoFocus
            // The same cleaning as search: no hidden characters, single spaces.
            onChange={e => onChange(sanitizeSearch(e.target.value))}
          />
          {choiceError(value) && <span role="alert" className="block mt-1 text-xs text-red-500">{CHOICE_RULE}</span>}
        </>
      )}
    </>
  );
}
