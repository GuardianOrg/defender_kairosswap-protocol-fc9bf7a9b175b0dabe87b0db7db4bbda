"use client";

import { type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode, type Ref, useEffect, useRef } from "react";

export type ChoiceGroupProps = {
  /** The radiogroup's accessible name: "Rate to trade", "Your side", "Term". */
  label: string;
  /**
   * An arrow key moved focus to the next (1) or previous (−1) enabled row: the caller chooses it (a move, which never
   * advances the flow). Without it the move clicks the row it lands on.
   */
  onMove?: (dir: 1 | -1) => void;
  /**
   * Type-to-search. `true`: the group finds the next row whose name starts with what was typed (a row's
   * `data-search`, else its text; typing one letter again cycles) and chooses it as an arrow key would. A function:
   * the caller gets each printable character typed while focus is on a row, and does its own search.
   */
  typeAhead?: boolean | ((ch: string) => void);
  children: ReactNode;
  className?: string;
};

/**
 * One row of a ChoiceGroup: a `role="radio"` button. Other button attributes pass through to it, so a step can mark
 * its checked row as the flow's focus target (`data-step-focus`), name it (`aria-label`, `aria-describedby`), give it
 * a search name (`data-search`), add classes (`ts-choice--flush` for a table row) or hold it (`ref`, to scroll it into
 * view).
 */
export type ChoiceRowProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "aria-checked" | "children" | "disabled" | "onClick" | "onSelect" | "role" | "tabIndex" | "type"
> & {
  selected: boolean;
  /** Not on offer right now: skipped by the arrow keys and not selectable. */
  disabled?: boolean;
  /** A tap, Enter or Space. */
  onSelect: () => void;
  /** Roving tab stop: 0 on the checked row (or the first enabled one when none is), −1 on the others. */
  tabIndex: 0 | -1;
  /** Up and Down rows take their side's tint when chosen; neutral rows (the default) the teal-to-blue ring. */
  tone?: "up" | "down" | "neutral";
  children: ReactNode;
  ref?: Ref<HTMLButtonElement>;
};

const arrowDir = (key: string): 1 | -1 | 0 =>
  key === "ArrowDown" || key === "ArrowRight" ? 1 : key === "ArrowUp" || key === "ArrowLeft" ? -1 : 0;

/** After this long without a key, type-to-search starts a new word. */
const TYPE_RESET_MS = 700;

const norm = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/**
 * Which row type-to-search lands on, or −1: the first, from `from` on and wrapping, whose name starts with the query,
 * else whose name has a word that does. A query of one letter typed again ("uu") cycles through that letter's rows,
 * starting after `from`. Pure; ported from the old rate wheel's search.
 */
export function matchTyped(names: readonly string[], query: string, from: number): number {
  const n = names.length;
  const q = norm(query);
  if (!n || !q) return -1;
  const repeated = q.split("").every(c => c === q[0]);
  const needle = repeated ? q[0] : q;
  const startAt = repeated ? from + 1 : from;
  const hay = names.map(norm);
  const tests = [
    (t: string) => t.startsWith(needle),
    (t: string) => t.split(/[\s\-_/.()·]+/).some(w => w.startsWith(needle)),
  ];
  for (const test of tests) {
    for (let k = 0; k < n; k++) {
      const i = (((startAt + k) % n) + n) % n;
      if (test(hay[i])) return i;
    }
  }
  return -1;
}

const enabledRows = (group: HTMLElement) =>
  Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]')).filter(
    r => !r.disabled && r.closest('[role="radiogroup"]') === group,
  );

/**
 * A radiogroup of rows (rate cards, side rows, term rows) with one tab stop (the caller's roving `tabIndex`): the
 * arrow keys move focus between the enabled rows, wrapping, and report the move; type-to-search when asked. It lays
 * nothing out: `className="ts-choices"` stacks rows 12px apart (10px on phones), a table card stacks them flush.
 */
export const ChoiceGroup = ({ label, onMove, typeAhead, children, className = "" }: ChoiceGroupProps) => {
  const typed = useRef<{ buffer: string; timer: ReturnType<typeof setTimeout> | undefined }>({
    buffer: "",
    timer: undefined,
  });
  useEffect(() => {
    const state = typed.current;
    return () => clearTimeout(state.timer);
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const rows = enabledRows(e.currentTarget);
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return; // focus is in something inside a row (a link), not on a row
    const dir = arrowDir(e.key);
    if (dir) {
      e.preventDefault();
      const next = rows[(at + dir + rows.length) % rows.length];
      if (next === rows[at]) return;
      next.focus();
      if (onMove) onMove(dir);
      else next.click();
      return;
    }
    if (!typeAhead || e.key.length !== 1) return;
    const state = typed.current;
    // Space on an untouched search is the radio's own key: it chooses the focused row.
    if (e.key === " " && state.buffer === "") return;
    e.preventDefault();
    if (typeof typeAhead === "function") {
      typeAhead(e.key);
      return;
    }
    clearTimeout(state.timer);
    state.buffer += e.key;
    state.timer = setTimeout(() => (state.buffer = ""), TYPE_RESET_MS);
    const names = rows.map(r => r.dataset.search ?? r.textContent ?? "");
    const i = matchTyped(names, state.buffer, at);
    if (i < 0 || rows[i] === rows[at]) return;
    rows[i].focus();
    rows[i].click();
  };

  return (
    <div role="radiogroup" aria-label={label} onKeyDown={onKeyDown} className={className || undefined}>
      {children}
    </div>
  );
};

/**
 * One choice in a ChoiceGroup (§3.3 rows): radius 16, 3% glass, 5% on hover. Chosen: the homepage's teal-to-blue ring
 * (neutral), or the side's tint and edge (Up, Down); `className="ts-choice--flush"` makes it a table row with a 3px
 * teal bar. Up stays teal and Down turns cyan for its ChoiceMark and focus ring; a neutral row keeps the scene's teal.
 */
export const ChoiceRow = ({
  selected,
  disabled,
  onSelect,
  tabIndex,
  tone = "neutral",
  children,
  ref,
  className = "",
  ...rest
}: ChoiceRowProps) => (
  <button
    {...rest}
    ref={ref}
    type="button"
    role="radio"
    aria-checked={selected}
    disabled={disabled}
    tabIndex={tabIndex}
    onClick={onSelect}
    data-tone={tone}
    className={`ts-choice ${tone === "neutral" ? "" : `ts-tone-${tone}`} ${className}`}
  >
    {children}
  </button>
);

/** The radio mark a row shows where its layout wants it: a ring, filled with the row's tone when chosen. */
export const ChoiceMark = ({ className = "" }: { className?: string }) => (
  <span className={`ts-radio ${className}`} aria-hidden="true" />
);
