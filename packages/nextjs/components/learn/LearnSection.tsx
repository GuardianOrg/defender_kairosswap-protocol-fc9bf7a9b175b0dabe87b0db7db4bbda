import type { ReactNode } from "react";
import type { UseCase } from "~~/components/landing/useCases";

type Accent = UseCase["accentVar"];

/** Instrument Serif, the landing display face, for section and card headings. */
export const SERIF = "font-[family-name:var(--font-instrument-serif)] font-normal tracking-tight";

/** Text tones from the .landing-root tokens (globals.landing.css), defined for light and dark. */
export const TEXT_1 = "text-[var(--l-text-1)]";
export const TEXT_2 = "text-[var(--l-text-2)]";
export const TEXT_3 = "text-[var(--l-text-3)]";

/** Small uppercase label above a heading or inside a card. */
export const EYEBROW = `font-mono text-xs uppercase tracking-[0.14em] ${TEXT_3}`;

// Static class strings so Tailwind can see them. Accents tint bars and borders only: the light-mode teal and blue
// are too pale for small text.
const ACCENT_BAR: Record<Accent, string> = {
  "--l-accent": "bg-[var(--l-accent)]",
  "--l-accent-2": "bg-[var(--l-accent-2)]",
  "--l-accent-3": "bg-[var(--l-accent-3)]",
};

// Important modifier: aurora's unlayered `.card { border: ... }` (globals.aurora.css) beats layered utilities.
const ACCENT_BORDER: Record<Accent, string> = {
  "--l-accent": "border-l-4! border-l-[var(--l-accent)]!",
  "--l-accent-2": "border-l-4! border-l-[var(--l-accent-2)]!",
  "--l-accent-3": "border-l-4! border-l-[var(--l-accent-3)]!",
};

/**
 * One Swaps 101 chapter. `id` is the anchor the homepage's "How … works" links point at (`/learn#<id>`), so it must
 * match useCases.ts. scroll-mt clears the sticky header on anchor jumps.
 */
export const LearnSection = ({
  id,
  eyebrow,
  title,
  lead,
  accent,
  children,
}: {
  id: string;
  eyebrow: string;
  title: ReactNode;
  lead?: ReactNode;
  accent?: Accent;
  children: ReactNode;
}) => (
  <section
    id={id}
    aria-labelledby={`${id}-title`}
    className="scroll-mt-24 border-t border-[var(--l-glass-border)] py-16 md:py-24"
  >
    <div className="mx-auto max-w-5xl px-5 md:px-8">
      <p className={`flex items-center gap-3 ${EYEBROW}`}>
        <span aria-hidden="true" className={`h-0.5 w-6 ${accent ? ACCENT_BAR[accent] : "bg-[var(--l-text-4)]"}`} />
        {eyebrow}
      </p>
      <h2 id={`${id}-title`} className={`${SERIF} mt-4 text-4xl leading-[1.1] md:text-5xl ${TEXT_1}`}>
        {title}
      </h2>
      {lead && <p className={`mt-5 max-w-3xl text-lg leading-relaxed ${TEXT_2}`}>{lead}</p>}
      <div className="mt-10">{children}</div>
    </div>
  </section>
);

/** A titled glass card (aurora restyles DaisyUI `card`; no bg or shadow utilities on top, per globals.aurora.css). */
export const LearnCard = ({
  title,
  children,
  accent,
  className = "",
}: {
  title?: ReactNode;
  children: ReactNode;
  accent?: Accent;
  className?: string;
}) => (
  <div className={`card ${accent ? ACCENT_BORDER[accent] : ""} ${className}`}>
    <div className="card-body gap-3 p-5 sm:p-6">
      {title && <h3 className={`text-lg font-semibold leading-snug ${TEXT_1}`}>{title}</h3>}
      <div className={`space-y-3 text-[15px] leading-relaxed ${TEXT_2}`}>{children}</div>
    </div>
  </div>
);

/** Small print under a section: assumptions, scope and access. */
export const LearnFootnote = ({ children }: { children: ReactNode }) => (
  <p className={`mt-8 max-w-3xl text-xs leading-relaxed ${TEXT_3}`}>{children}</p>
);
