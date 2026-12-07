"use client";

import type { ReactNode } from "react";
import { track } from "~~/utils/analytics";
import { buildClaimIcs, claimIcsFileName } from "~~/utils/trade/calendar";

/** One beat of what happens next: done (a teal tick), now (a teal dot) or later (dim). */
export type TimelineBeat = {
  key: string;
  state: "done" | "now" | "later";
  /** "Today · Tue 13 Oct": mono caps over the title. */
  when: string;
  title: string;
  /** The beat's line under its title; none for a title alone (§10.4: "Opened"). */
  children?: ReactNode;
};

const Tick = () => (
  <svg viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true">
    <path d="M2.5 6.2 5 8.5l4.5-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/**
 * The success's "what happens next" (tasks/plan-get-started.md §4.9, §10.4, png/success-*): three dated beats on a
 * dotted vertical track, Opened (done), Follow the average (now) and Claim in Portfolio (later), each a title and at
 * most one short line. Dates only, never a countdown. The owner (SuccessStep) words each beat from the position as it
 * filled.
 */
export const NextTimeline = ({ beats, label = "What happens next" }: { beats: TimelineBeat[]; label?: string }) => (
  <ol className="tr-tl" aria-label={label}>
    {beats.map(b => (
      <li key={b.key} className="tr-tl__i" data-state={b.state}>
        <span className="tr-tl__n" aria-hidden="true">
          {b.state === "done" ? <Tick /> : null}
        </span>
        <div className="tr-tl__body">
          <p className="tr-tl__d">{b.when}</p>
          <p className="tr-tl__t">{b.title}</p>
          {b.children ? <div className="tr-tl__x">{b.children}</div> : null}
        </div>
      </li>
    ))}
  </ol>
);

/**
 * "Add a reminder" in the Claim beat: saves a calendar event at the moment it ends (utils/trade/calendar.ts), with no address and no amount in it, and logs `Get Started Reminder Added` (nothing else).
 */
export const ReminderLink = ({ endsAtSec }: { endsAtSec: number }) => {
  const save = () => {
    const text = buildClaimIcs({ endsAtSec, url: `${window.location.origin}/portfolio` });
    const href = URL.createObjectURL(new Blob([text], { type: "text/calendar;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = href;
    a.download = claimIcsFileName(endsAtSec);
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Some browsers read the URL after the click returns.
    setTimeout(() => URL.revokeObjectURL(href), 1000);
    track("Get Started Reminder Added");
  };
  return (
    <button type="button" className="ts-link" onClick={save}>
      Add a reminder
    </button>
  );
};
