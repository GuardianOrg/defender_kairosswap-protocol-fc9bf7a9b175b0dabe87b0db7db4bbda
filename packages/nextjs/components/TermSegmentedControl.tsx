import { KeyboardEvent, ReactNode } from "react";

export interface TermSegmentedOption {
  value: string;
  label: ReactNode;
}

interface TermSegmentedControlProps {
  options: TermSegmentedOption[];
  value: string | undefined;
  onChange: (value: string) => void;
  ariaLabel: string;
}

const NEXT_KEYS = new Set(["ArrowRight", "ArrowDown"]);
const PREV_KEYS = new Set(["ArrowLeft", "ArrowUp"]);

/**
 * Single-choice term picker. Below lg it is an iOS segmented control: equal-width segments that
 * fill the row, the active one raised on a recessed track. From lg up it keeps the chip row the
 * desktop layout was designed around. Only one of the two is displayed at a time, so assistive tech
 * sees a single radiogroup.
 */
export const TermSegmentedControl = ({ options, value, onChange, ariaLabel }: TermSegmentedControlProps) => {
  // ARIA radio pattern: the group is one tab stop (the checked radio, or the first when none is),
  // and arrow keys move focus and selection together, wrapping at the ends; Home/End jump.
  const checkedIndex = options.findIndex(o => o.value === value);
  const tabStop = checkedIndex === -1 ? 0 : checkedIndex;

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = options.length - 1;
    let next: number;
    if (NEXT_KEYS.has(e.key)) next = index === last ? 0 : index + 1;
    else if (PREV_KEYS.has(e.key)) next = index === 0 ? last : index - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    else return;
    e.preventDefault();
    const radios = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    radios?.[next]?.focus();
    if (options[next].value !== value) onChange(options[next].value);
  };

  return (
    <>
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        className={`lg:hidden grid gap-0.5 rounded-xl bg-base-content/[0.07] p-0.5 ${
          options.length <= 4 ? "grid-flow-col auto-cols-fr" : "grid-cols-3"
        }`}
      >
        {options.map((o, i) => {
          const active = o.value === value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={i === tabStop ? 0 : -1}
              onKeyDown={e => onKeyDown(e, i)}
              onClick={() => onChange(o.value)}
              className={`min-h-11 rounded-[10px] px-2 max-sm:px-1 text-sm max-sm:text-[13px] leading-tight whitespace-nowrap font-semibold transition-colors duration-200 motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary ${
                active
                  ? "bg-[var(--kv1-seg-thumb,var(--color-base-100))] text-base-content shadow-sm"
                  : "text-base-content/70 active:bg-base-content/[0.06]"
              }`}
            >
              {o.label}
            </button>
          );
        })}
      </div>
      <div role="radiogroup" aria-label={ariaLabel} className="hidden lg:flex flex-wrap gap-2">
        {options.map((o, i) => {
          const active = o.value === value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={i === tabStop ? 0 : -1}
              onKeyDown={e => onKeyDown(e, i)}
              className={`btn btn-sm ${active ? "btn-primary" : "btn-outline border-base-content/25"}`}
              onClick={() => onChange(o.value)}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </>
  );
};

export default TermSegmentedControl;
