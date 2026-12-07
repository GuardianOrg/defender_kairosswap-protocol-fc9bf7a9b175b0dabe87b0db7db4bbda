"use client";

export type StepRailColumn = {
  /** "Side". */
  label: string;
  /** A done step's answer: "Up · pay fixed" (set in mono caps; desktop only, phones show names only). In intro mode,
   * what the step decides: "pay or receive fixed". */
  value?: string;
  /** The answer in a word, for the jump button's name: "Change side: Up". Defaults to `value`. */
  short?: string;
  /** The answer's colour: teal, or cyan for Down. */
  tone?: "up" | "down";
};

export type StepRailProps = {
  columns: StepRailColumn[];
  /** The current column (0-based), or "done" once the position is open. */
  active: number | "done";
  /** A done column was pressed: jump back to it. Leave it out while a transaction is pending (nothing jumps). */
  onJump?: (i: number) => void;
  mode: "intro" | "steps" | "done";
  /** "← Back" in the phone rail's header: the word only ("Back", "Intro"); the arrow is drawn. */
  back?: { label: string; onClick?: () => void; disabled?: boolean };
};

type ColumnState = "done" | "now" | "todo";

/**
 * The labelled step rail (G8, §2 row 2, §3.10): the stepper and the recap in one.
 *
 * From 761px: five ruled columns (§10.2), `1 RATE · 2 SIDE · …`. A finished column's rule fills in muted teal and its answer
 * shows under the name in teal mono (cyan for Down); it is a button that jumps back ("Change side: Up"). The current
 * column has the teal-to-blue rule and the name in full ink, never a white marker. Upcoming columns are dim. In intro
 * mode every column is upcoming and shows what its step decides.
 *
 * Phones: "← Back" and "2 of 5 · Side" over five short segments labelled with the step names only. Never the answers:
 * a row of answers would rebuild a sentence of pills; they live in the glass card's meta line and chip. The intro has
 * no phone rail.
 */
export const StepRail = ({ columns, active, onJump, mode, back }: StepRailProps) => {
  const n = columns.length;
  const finished = mode === "done" || active === "done";
  const at = typeof active === "number" ? Math.min(Math.max(active, 0), n - 1) : n;
  const stateOf = (i: number): ColumnState =>
    mode === "intro" ? "todo" : finished || i < at ? "done" : i === at ? "now" : "todo";
  const current = finished ? undefined : columns[at];

  return (
    <nav aria-label="Steps">
      <ol className="ts-rail" data-mode={mode}>
        {columns.map((column, i) => {
          const state = stateOf(i);
          const now = state === "now";
          const body = (
            <>
              <span className="ts-rail__k" aria-hidden={now || undefined}>
                <b>{i + 1}</b>
                {column.label}
              </span>
              <span className="ts-rail__v" data-tone={column.tone} aria-hidden={now || undefined}>
                {now ? "now" : state === "done" || mode === "intro" ? column.value : null}
              </span>
              {now && <span className="sr-only">{`Step ${i + 1} of ${n}: ${column.label}`}</span>}
            </>
          );
          return (
            <li key={column.label} className="ts-rail__s" data-state={state} aria-current={now ? "step" : undefined}>
              {state === "done" && onJump ? (
                <button
                  type="button"
                  className="ts-rail__hit"
                  aria-label={
                    column.short || column.value
                      ? `Change ${column.label.toLowerCase()}: ${column.short ?? column.value}`
                      : `Change ${column.label.toLowerCase()}`
                  }
                  onClick={() => onJump(i)}
                >
                  {body}
                </button>
              ) : (
                <div className="ts-rail__hit">{body}</div>
              )}
            </li>
          );
        })}
      </ol>

      {mode !== "intro" && (
        <div className="ts-mrail">
          <div className="ts-mrail__top">
            {back && (
              <button type="button" className="ts-back-link" onClick={back.onClick} disabled={back.disabled}>
                <span aria-hidden="true">←</span>
                {back.label}
              </button>
            )}
            <span className="ts-mrail__count">
              {finished ? (
                <>
                  <b>Done</b> · {n} of {n}
                </>
              ) : (
                <>
                  <b>
                    {at + 1} of {n}
                  </b>{" "}
                  · {current?.label}
                </>
              )}
            </span>
          </div>
          <ol className="ts-mrail__segs" aria-hidden="true">
            {columns.map((column, i) => (
              <li key={column.label} className="ts-mrail__seg" data-state={stateOf(i)}>
                <i />
                <span>{column.label}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </nav>
  );
};
