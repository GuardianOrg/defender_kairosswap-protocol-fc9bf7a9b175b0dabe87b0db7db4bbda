"use client";

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { CheckIcon } from "@heroicons/react/24/solid";
import type { DayMark } from "~~/utils/quests/playbookProgress";

export const pointsFormat = new Intl.NumberFormat("en-US");
export const usdFormat = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

const compactFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
/** Points that fit a narrow figure: exact below 10,000, then "41.8K". */
export const shortPoints = (n: number) => (n > 9_999 ? compactFormat.format(n) : pointsFormat.format(n));

/** "1 day", "3 days". */
export const plural = (n: number, word: string) => `${pointsFormat.format(n)} ${word}${n === 1 ? "" : "s"}`;

/** Unix seconds, ticking every 30 s; null until mounted so the server and first client render agree. */
export const useNow = (): number | null => {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
};

/** Seconds from `now` until today's `hour:minute` UTC (hour 24 is the next midnight); negative once it has passed. */
export const secondsUntilUtc = (now: number, hour: number, minute: number): number => {
  const d = new Date(now * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, minute) / 1000 - now;
};

/** Readable on both themes: the brand teal, mixed toward the text colour (plain teal is ~2:1 on the light glass). */
export const TINT_TEXT = "text-[color-mix(in_oklab,var(--color-primary)_55%,var(--color-base-content))]";
/** TINT_TEXT for a link: Aurora colours links itself, unlayered, so this one has to be important. */
const TINT_LINK = "text-[color-mix(in_oklab,var(--color-primary)_55%,var(--color-base-content))]!";

/** A section's title, with an optional value on its right and one line under it. */
export const SectionTitle = ({
  id,
  children,
  trailing,
  subtitle,
}: {
  id: string;
  children: ReactNode;
  trailing?: ReactNode;
  subtitle?: ReactNode;
}) => (
  <div className="px-1 pb-4 pt-14">
    <div className="flex items-baseline justify-between gap-3">
      <h2
        id={id}
        className="m-0 text-[26px] font-semibold leading-tight [font-family:inherit]! tracking-[-0.01em]! lg:text-[28px]"
      >
        {children}
      </h2>
      {trailing}
    </div>
    {subtitle && <p className="m-0 mt-1.5 text-[15px] leading-snug text-base-content/60">{subtitle}</p>}
  </div>
);

/** An inset-grouped card: rows separated by hairlines that start after the leading icon, as on iOS. */
export const Group = ({ children, labelledBy }: { children: ReactNode; labelledBy?: string }) => (
  <div className="card p-0" role={labelledBy ? "list" : undefined} aria-labelledby={labelledBy}>
    {children}
  </div>
);

/** One grouped row: title and subtitle, and a trailing value. Every row after the first gets a hairline. */
export const Row = ({
  title,
  subtitle,
  trailing,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
}) => (
  <div role="listitem" className="pl-4">
    <div className="flex min-h-[64px] min-w-0 items-center gap-3 border-base-content/10 py-3 pr-4 [[role=listitem]:not(:first-child)>&]:border-t">
      <div className="min-w-0 flex-1">
        <p className="m-0 text-[17px] font-medium leading-snug">{title}</p>
        {subtitle && <p className="m-0 mt-0.5 text-[13px] leading-snug text-base-content/60">{subtitle}</p>}
      </div>
      {trailing}
    </div>
  </div>
);

/**
 * The one opportunity a section shows, stacked so it fits a phone: what it is, its headline number with its label, one
 * line of context, and one button that starts that trade. `loading` keeps the card's shape while its numbers arrive.
 */
export const OpportunityCard = ({
  eyebrow,
  title,
  detail,
  value,
  valueLabel,
  cta,
  onCta,
  loading,
  empty,
}: {
  eyebrow: string;
  title?: ReactNode;
  detail?: ReactNode;
  value?: ReactNode;
  valueLabel?: ReactNode;
  cta: string;
  onCta: () => void;
  loading?: boolean;
  /** Shown instead of the numbers when there is nothing to offer right now. */
  empty?: string;
}) => (
  <div className="card gap-5 p-5" aria-busy={loading}>
    <div className="min-w-0">
      <p className={`m-0 font-mono text-[11px] uppercase tracking-widest ${TINT_TEXT}`}>{eyebrow}</p>
      {loading ? (
        <>
          <div className="skeleton mt-2.5 h-5 w-48 max-w-full" />
          <div className="skeleton mt-4 h-8 w-28" />
          <div className="skeleton mt-3 h-3.5 w-40 max-w-full" />
        </>
      ) : (
        <>
          <p className="m-0 mt-1.5 text-[19px] font-semibold leading-snug">{title ?? empty}</p>
          {value !== undefined && (
            <p className="m-0 mt-3 flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="metric-value text-[32px] leading-none">{value}</span>
              {valueLabel && <span className="text-[13px] text-base-content/60">{valueLabel}</span>}
            </p>
          )}
          {detail && <p className="m-0 mt-2 text-[13px] leading-snug text-base-content/60">{detail}</p>}
        </>
      )}
    </div>
    <button
      type="button"
      className="btn btn-primary h-[50px] min-h-[50px] w-full rounded-full! text-[17px]"
      onClick={onCta}
      disabled={loading || (!!empty && title === undefined)}
    >
      {cta}
    </button>
  </div>
);

/**
 * One quest, as a checklist row: a ring with its number that fills with a check once done, its name and points, one
 * line on what to do and where it stands, then one button that opens its trade under it (mounted only once opened, so
 * a closed quest reads nothing) and a quiet "See all". The button is the page's primary action while the quest is
 * `active` (until it is done, by default), then steps back.
 */
export const QuestItem = ({
  id,
  step,
  title,
  done,
  active = !done,
  score,
  what,
  status,
  more,
  closed = false,
  action,
  seeAllHref,
  footer,
  children,
}: {
  id: string;
  /** Its number in the list. */
  step: number;
  title: string;
  /** Fills the ring with a check. */
  done: boolean;
  /**
   * Still something to do now: its button leads. Defaults to `!done`. Done and no longer active tints the status; the
   * daily quest stays active until today's prediction is in.
   */
  active?: boolean;
  /** Right of the title: the points it has earned, or "Done". */
  score?: string;
  /** What to do, in one line. */
  what: ReactNode;
  /** Where it stands: days held, the streak, a countdown. */
  status?: string;
  /** Once done: that more earns more points ("Every extra 30-day swap earns more points…"). */
  more?: string;
  /** Before the start or after the end: trades wouldn't count, so no trade button, only "See all". */
  closed?: boolean;
  /** The button that opens the trade: "Open a 30-day swap". */
  action: string;
  seeAllHref: string;
  /** Under the status line, always shown: the daily quest's day boxes. */
  footer?: ReactNode;
  children: ReactNode;
}) => {
  const [open, setOpen] = useState(false);
  return (
    // Not clipped: the Predict card's "New" sticker sits above its corner.
    <section aria-labelledby={id} className={`card overflow-visible p-5 sm:p-6 ${done ? "border-primary/50!" : ""}`}>
      <div className="flex gap-3.5">
        <span
          className={`mt-px flex size-7 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold ${
            done ? "bg-primary text-primary-content" : "border-2 border-base-content/20 text-base-content/60"
          }`}
          aria-hidden="true"
        >
          {done ? <CheckIcon className="size-4" /> : step}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-3">
            <h3 id={id} className="m-0 text-[19px] font-semibold leading-snug [font-family:inherit]! tracking-normal!">
              {title}
              {done && <span className="sr-only"> (done)</span>}
            </h3>
            {score && <span className={`metric-value shrink-0 text-[15px] ${TINT_TEXT}`}>{score}</span>}
          </div>
          <p className="m-0 mt-1 text-[15px] leading-snug text-base-content/70">{what}</p>
          {status && (
            <p
              className={`m-0 mt-2 text-[13px] tabular-nums ${done && !active ? `font-medium ${TINT_TEXT}` : "text-base-content/60"}`}
            >
              {status}
            </p>
          )}
          {more && <p className={`m-0 mt-2 text-[14px] font-medium leading-snug ${TINT_TEXT}`}>{more}</p>}
          {footer}
        </div>
      </div>
      <div className="mt-5 flex items-center gap-2 sm:pl-[42px]">
        {!closed && (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`${id}-panel`}
            onClick={() => setOpen(o => !o)}
            className={`btn h-11 min-h-11 flex-1 rounded-full! px-6 text-[15px] sm:flex-none ${
              open || !active ? "btn-outline" : "btn-primary"
            }`}
          >
            {open ? "Hide" : action}
          </button>
        )}
        <Link
          href={seeAllHref}
          className={`inline-flex min-h-11 shrink-0 items-center rounded-full px-3 text-[15px] ${TINT_LINK}`}
        >
          See all
        </Link>
      </div>
      {open && !closed && (
        <div id={`${id}-panel`} className="mt-5">
          {children}
        </div>
      )}
    </section>
  );
};

const DAY_STYLE: Record<DayMark, string> = {
  done: "bg-primary text-primary-content",
  missed: "bg-base-content/5 text-base-content/25",
  today: "border-2 border-primary text-base-content",
  upcoming: "border border-base-content/15 text-base-content/50",
};
const DAY_LABEL: Record<DayMark, string> = {
  done: "prediction made",
  missed: "missed",
  today: "today",
  upcoming: "to come",
};

/**
 * The daily quest's days, one box per quest day (1 to the quest's length): a check once that day's 24h prediction is
 * in, grey for a day that passed without one (it can't be made up), today outlined, later days empty.
 */
export const DayBoxes = ({ days }: { days: readonly DayMark[] }) => (
  <ol aria-label="Your daily predictions" className="m-0 mt-3 grid list-none grid-cols-7 gap-1.5 p-0">
    {days.map((mark, i) => (
      <li
        key={i}
        aria-label={`Day ${i + 1}: ${DAY_LABEL[mark]}`}
        className={`flex aspect-square items-center justify-center rounded-lg text-[13px] font-semibold tabular-nums ${DAY_STYLE[mark]}`}
      >
        {mark === "done" ? <CheckIcon className="size-4" aria-hidden="true" /> : i + 1}
      </li>
    ))}
  </ol>
);
