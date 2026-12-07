"use client";

import type { CSSProperties, ComponentType, ReactNode } from "react";
import Link from "next/link";
import ScrollReveal from "./ScrollReveal";
import type { UseCase, UseCaseCta } from "./useCases";
import { MotionConfig } from "motion/react";
import { ArrowDownIcon, ArrowRightIcon, ArrowUpRightIcon } from "@heroicons/react/20/solid";

/**
 * Shared layout for the homepage sections below the hero (tasks/plan-homepage-use-cases.md §4). These sit outside
 * `.kairos-hero`, so they use DaisyUI and Tailwind with the `.landing-root` --l-* tokens, never kh-* classes.
 *
 * "use client": MotionConfig (React context) makes ScrollReveal honour prefers-reduced-motion.
 */

type Accent = UseCase["accentVar"];

/** Instrument Serif, the landing display face. Aurora sets it on h1–h3 anyway; this keeps weight and tracking. */
export const SERIF = "font-[family-name:var(--font-instrument-serif)] font-normal tracking-tight";

/**
 * Text tones from the .landing-root tokens (globals.landing.css), defined for light and dark. TEXT_3 reads
 * `--uc-text-3` first, which sectionVars sets on the alternate background.
 */
export const TEXT_1 = "text-[var(--l-text-1)]";
export const TEXT_2 = "text-[var(--l-text-2)]";
export const TEXT_3 = "text-[var(--uc-text-3,var(--l-text-3))]";

/** The alternate section background. Pair it with `sectionVars(accent, true)` so small text stays readable. */
export const ALT_BG = "bg-[var(--l-bg-alt)]";

/** Small uppercase label above a heading or inside a card. */
export const EYEBROW = `font-mono text-xs uppercase tracking-[0.14em] ${TEXT_3}`;

/**
 * Link text in the section's accent. `--uc-ink` is set by sectionVars; where it isn't set it falls back to
 * the page's teal ink. The important modifier beats aurora's unlayered `a:not(.btn)` colour rule. Kept as one
 * literal so Tailwind's scanner sees the class.
 */
const ACCENT_LINK = "text-[var(--uc-ink,var(--l-accent-ink))]!";

/** Pulls a text colour 15% toward --l-text-1. */
const onAlt = (color: string) => `color-mix(in srgb, ${color} 85%, var(--l-text-1))`;

/**
 * Custom properties a section sets inline:
 * - `--uc`: the use case's accent, for bars, borders and icons.
 * - `--uc-ink`: that accent as text. Light mode mixes it toward --l-text-1 (by --l-ink-mix), because the light
 *   accents are too pale for small text; dark mode uses the accent as it is.
 * - `--uc-text-3`: what TEXT_3 and EYEBROW use on the alternate background.
 * On --l-bg-alt, light mode puts --l-text-3 and the teal ink at about 4.2:1, under AA for small text, so `alt`
 * pulls both 15% toward --l-text-1 (about 5.2:1). Mixing token with token needs no theme selector: in dark mode,
 * where both already pass, the shift is slight. Without an accent the ink is the page's teal (--l-accent-ink).
 */
export const sectionVars = (accent: Accent | undefined, alt = false): CSSProperties => {
  const vars: Record<string, string> = {};
  if (accent) vars["--uc"] = `var(${accent})`;
  const ink = accent ? "color-mix(in srgb, var(--uc) var(--l-ink-mix), var(--l-text-1))" : "var(--l-accent-ink)";
  if (accent || alt) vars["--uc-ink"] = alt ? onAlt(ink) : ink;
  if (alt) vars["--uc-text-3"] = onAlt("var(--l-text-3)");
  return vars as CSSProperties;
};

/**
 * The primary button per accent. Teal and blue are DaisyUI's primary and secondary under Aurora (same values as
 * --l-accent and --l-accent-2 in both modes). Violet has no DaisyUI colour, so it feeds the button's own
 * variables: --l-bg is a readable ink in both modes (near-white on the light violet, near-black on the dark one).
 */
const CTA_BUTTON: Record<Accent, { className: string; style?: CSSProperties }> = {
  "--l-accent": { className: "btn-primary" },
  "--l-accent-2": { className: "btn-secondary" },
  "--l-accent-3": {
    className: "",
    style: { "--btn-color": "var(--l-accent-3)", "--btn-fg": "var(--l-bg)" } as CSSProperties,
  },
};

/** ScrollReveal entrance that drops the slide (keeping the fade) when the visitor prefers reduced motion. */
export const Reveal = ({ children, delay, className }: { children: ReactNode; delay?: number; className?: string }) => (
  <MotionConfig reducedMotion="user">
    <ScrollReveal delay={delay} className={className}>
      {children}
    </ScrollReveal>
  </MotionConfig>
);

/** Section label: a short accent bar, then mono uppercase text. */
export const Eyebrow = ({ children }: { children: ReactNode }) => (
  <p className={`flex items-center gap-3 ${EYEBROW}`}>
    <span aria-hidden="true" className="h-0.5 w-6 shrink-0 bg-[var(--uc,var(--l-text-4))]" />
    {children}
  </p>
);

/** A use case's main button. Label and route come from getUseCaseCta. */
export const PrimaryCta = ({ cta, useCase }: { cta: UseCaseCta; useCase: UseCase }) => {
  const button = CTA_BUTTON[useCase.accentVar];
  return (
    <Link
      href={cta.href}
      prefetch={false}
      className={`btn btn-lg gap-2 max-sm:w-full ${button.className}`}
      style={button.style}
      data-analytics="section_cta_click"
      data-use-case={useCase.id}
    >
      {cta.label}
      <ArrowRightIcon className="size-5" aria-hidden="true" />
    </Link>
  );
};

/**
 * A secondary text link with a 44px tap target. `#id` hrefs stay on the page (SmoothScrollProvider scrolls them),
 * `external` opens a new tab, anything else is a next/link to a public page.
 */
export const TextLink = ({
  href,
  children,
  external = false,
}: {
  href: string;
  children: ReactNode;
  external?: boolean;
}) => {
  const className = `link link-hover inline-flex min-h-11 items-center gap-1.5 font-semibold ${ACCENT_LINK}`;
  if (external) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className={className}>
        {children}
        <ArrowUpRightIcon className="size-4 shrink-0" aria-hidden="true" />
      </a>
    );
  }
  if (href.startsWith("#")) {
    return (
      <a href={href} className={className}>
        {children}
        <ArrowDownIcon className="size-4 shrink-0" aria-hidden="true" />
      </a>
    );
  }
  return (
    <Link href={href} className={className}>
      {children}
      <ArrowRightIcon className="size-4 shrink-0" aria-hidden="true" />
    </Link>
  );
};

/** Key facts as a two-column definition list (wraps cleanly at 375px). */
export const FactList = ({ facts }: { facts: readonly { label: string; value: string }[] }) => (
  <dl className="mt-8 grid grid-cols-2 gap-x-6 gap-y-5 border-t border-[var(--l-glass-border)] pt-6">
    {facts.map(f => (
      <div key={f.label} className="min-w-0">
        <dt className={EYEBROW}>{f.label}</dt>
        <dd className={`mt-1.5 text-[15px] font-semibold leading-snug ${TEXT_1}`}>{f.value}</dd>
      </div>
    ))}
  </dl>
);

/**
 * Non-sequential points as glass cards, each topped with its icon or, without one, the section's accent bar. An
 * optional `link` sits under the body, wrapped so the card-body flex column doesn't stretch it across the card.
 */
export const PointCards = ({
  points,
}: {
  points: readonly {
    title: string;
    body: string;
    icon?: ComponentType<{ className?: string }>;
    link?: { href: string; label: ReactNode };
  }[];
}) => (
  <ul className="grid gap-4 md:grid-cols-3 md:gap-6">
    {points.map(({ title, body, icon: Icon, link }) => (
      <li key={title} className="card">
        <div className="card-body gap-3 p-5 sm:p-6">
          {Icon ? (
            <Icon className="size-6 text-[var(--uc-ink,var(--l-accent-ink))]" aria-hidden="true" />
          ) : (
            <span aria-hidden="true" className="h-0.5 w-8 bg-[var(--uc,var(--l-accent))]" />
          )}
          <h3 className={`${SERIF} text-[1.375rem] leading-snug ${TEXT_1}`}>{title}</h3>
          <p className={`text-[15px] leading-relaxed ${TEXT_2}`}>{body}</p>
          {link && (
            <div>
              <TextLink href={link.href}>{link.label}</TextLink>
            </div>
          )}
        </div>
      </li>
    ))}
  </ul>
);

/** Small print under a section: scope, risk and access. */
const Footnote = ({ children }: { children: ReactNode }) => (
  <p className={`mt-10 max-w-3xl text-xs leading-relaxed ${TEXT_3}`}>{children}</p>
);

/**
 * One use-case section (fixed rates, carry, predict): eyebrow, h2 and lead from the left column, a visual
 * (`aside`) beside it from lg, optional full-width content (`below`) and a footnote. The section id is the use
 * case's anchor, so the hero tiles and /learn links resolve to it; `.landing-root [id]` clears the sticky header.
 */
export default function UseCaseSection({
  useCase,
  title,
  lead,
  children,
  actions,
  aside,
  below,
  footnote,
  asideFirst = false,
  alt = false,
}: {
  useCase: UseCase;
  title: ReactNode;
  lead: ReactNode;
  /** Extra copy under the lead, in the left column. */
  children?: ReactNode;
  /** Buttons and links under the copy. */
  actions: ReactNode;
  aside?: ReactNode;
  below?: ReactNode;
  footnote?: ReactNode;
  /** Put the visual on the left from lg, to vary the rhythm down the page. */
  asideFirst?: boolean;
  /** Use the alternate background. */
  alt?: boolean;
}) {
  const titleId = `${useCase.anchor}-title`;
  return (
    <section
      id={useCase.anchor}
      aria-labelledby={titleId}
      style={sectionVars(useCase.accentVar, alt)}
      className={`border-t border-[var(--l-glass-border)] py-16 md:py-24 ${alt ? ALT_BG : ""}`}
    >
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="grid items-center gap-10 lg:grid-cols-2 lg:gap-16">
          <Reveal className="min-w-0">
            <Eyebrow>{useCase.eyebrow}</Eyebrow>
            <h2 id={titleId} className={`${SERIF} mt-4 text-4xl leading-[1.08] md:text-5xl ${TEXT_1}`}>
              {title}
            </h2>
            <p className={`mt-5 text-lg leading-relaxed ${TEXT_2}`}>{lead}</p>
            {children}
            <div className="mt-8 flex flex-col gap-x-6 gap-y-2 sm:flex-row sm:flex-wrap sm:items-center">{actions}</div>
          </Reveal>
          {aside && (
            <Reveal delay={0.1} className={`min-w-0 ${asideFirst ? "lg:order-first" : ""}`}>
              {aside}
            </Reveal>
          )}
        </div>
        {below && (
          <Reveal delay={0.05} className="mt-12 md:mt-16">
            {below}
          </Reveal>
        )}
        {footnote && <Footnote>{footnote}</Footnote>}
      </div>
    </section>
  );
}
