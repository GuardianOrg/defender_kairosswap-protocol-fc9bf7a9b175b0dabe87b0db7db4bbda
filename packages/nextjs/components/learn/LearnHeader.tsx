import Link from "next/link";
import { EYEBROW, SERIF, TEXT_1, TEXT_2 } from "./LearnSection";
import OrbCluster from "~~/components/landing/svg/OrbCluster";

/** The chapters below, in page order. Anchors match useCases.ts, which the homepage links to. */
export const LEARN_TOC = [
  { id: "fixed-rates", label: "Fixed-rate loans" },
  { id: "carry", label: "Carry trades" },
  { id: "predict", label: "Predict" },
  { id: "markets", label: "Markets" },
  { id: "risks", label: "Risks" },
  { id: "glossary", label: "Glossary" },
  { id: "faq", label: "FAQ" },
] as const;

/** One glow per use case, tinted from the landing tokens so both themes get their own palette. */
const ORBS = [
  { cx: "8%", cy: "10%", size: 360, color1: "color-mix(in srgb, var(--l-accent) 22%, transparent)", duration: 9 },
  {
    cx: "62%",
    cy: "-10%",
    size: 340,
    color1: "color-mix(in srgb, var(--l-accent-2) 20%, transparent)",
    delay: 2,
    duration: 11,
  },
  {
    cx: "38%",
    cy: "55%",
    size: 300,
    color1: "color-mix(in srgb, var(--l-accent-3) 16%, transparent)",
    delay: 4,
    duration: 13,
  },
];

/**
 * The h1's gradient words, built from ink rather than the raw brand gradient: each stop is mixed toward --l-text-1 by
 * --l-ink-mix, the same rule as --l-accent-ink (globals.landing.css). Light mode lands at about 4.6:1 (teal) and 5.7:1
 * (blue) on --l-bg, where the raw stops are 2.0:1 and 2.7:1; dark mode (--l-ink-mix 100%) keeps the brand gradient.
 */
const H1_GRADIENT =
  "from-[color-mix(in_srgb,var(--l-grad-from)_var(--l-ink-mix),var(--l-text-1))] to-[color-mix(in_srgb,var(--l-grad-to)_var(--l-ink-mix),var(--l-text-1))]";

/** Swaps 101 page header: the page's only h1, plus an on-page table of contents. */
export const LearnHeader = () => (
  <header className="relative overflow-hidden">
    <div className="pointer-events-none absolute inset-0" aria-hidden="true">
      <OrbCluster orbs={ORBS} />
    </div>
    <div className="landing-hero__grid-overlay" aria-hidden="true" />

    <div className="relative z-10 mx-auto max-w-4xl px-5 pt-16 pb-14 text-center md:px-8 md:pt-24 md:pb-20">
      <p className={EYEBROW}>Interest rate swaps. Onchain.</p>
      <h1 className={`${SERIF} mt-5 text-5xl leading-[1.05] md:text-7xl ${TEXT_1}`}>
        Swaps 101:{" "}
        <span className={`bg-gradient-to-br ${H1_GRADIENT} bg-clip-text italic text-transparent`}>
          how Kairos works
        </span>
      </h1>
      <p className={`mx-auto mt-6 max-w-2xl text-lg leading-relaxed md:text-xl ${TEXT_2}`}>
        How a fixed rate is built, what a carry trade locks and what it doesn&apos;t, how Up and Down pay out, who takes
        the other side, and what can go wrong.
      </p>

      <div className="mt-8 flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:items-center">
        <Link href="/" className="btn btn-primary min-h-11">
          Back to what you can do
        </Link>
        <a
          href="https://docs.kairosswap.com/"
          target="_blank"
          rel="noopener noreferrer"
          className="btn btn-outline min-h-11"
        >
          Read the docs
        </a>
      </div>

      <nav aria-label="On this page" className="mt-10">
        <ul className="flex flex-wrap justify-center gap-2">
          {LEARN_TOC.map(({ id, label }) => (
            <li key={id}>
              <a href={`#${id}`} className="btn btn-ghost btn-sm min-h-11 font-normal md:min-h-8">
                {label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  </header>
);
