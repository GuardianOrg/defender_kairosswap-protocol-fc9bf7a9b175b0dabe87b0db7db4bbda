import type { ReactNode } from "react";
import { SERIF } from "~~/components/guided/serif";

/**
 * One question in a guided flow: a bold word, then the question in a quieter tone ("Term. How long…?").
 *
 * @param word     The bold lead word, with its full stop ("Term.").
 * @param children The question itself, rendered muted.
 * @param helper   Optional line under the question. The heading's bottom margin tightens so the two read as one
 *                 block; without it the markup is exactly `/borrow`'s.
 * @param id       Optional heading id, e.g. for a group's `aria-labelledby` or to move focus on a step change.
 */
export const Question = ({
  word,
  children,
  helper,
  id,
}: {
  word: string;
  children: ReactNode;
  helper?: ReactNode;
  id?: string;
}) => {
  const heading = (
    <h2
      id={id}
      className={`${SERIF} text-3xl md:text-[2.5rem] leading-tight tracking-tight ${helper ? "mb-2" : "mb-5"}`}
    >
      {word} <span className="text-base-content/45">{children}</span>
    </h2>
  );
  if (!helper) return heading;
  return (
    <>
      {heading}
      <p className="mb-5 text-sm md:text-base leading-relaxed text-base-content/60">{helper}</p>
    </>
  );
};
