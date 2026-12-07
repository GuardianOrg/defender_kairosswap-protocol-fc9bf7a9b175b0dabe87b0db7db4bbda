import type { CSSProperties } from "react";
import Link from "next/link";
import { ArrowRightIcon, ChevronRightIcon } from "@heroicons/react/20/solid";
import type { HeroTile, UseCaseCta } from "~~/components/landing/useCases";

/**
 * One hero "door": a use case's eyebrow and title with an arrow. The details live in that use case's own
 * section further down the homepage.
 *
 * - The whole tile is clickable: the title link is stretched over it with `::after`, so there is exactly one
 *   anchor and nothing nests inside it. The CTA label is visually hidden and is that link's accessible
 *   description, so a screen reader hears the title, then where the link goes (e.g. "Get a fixed-rate loan").
 * - From `md` the three tiles sit side by side with an arrow; below `md` each is a row with a chevron, and
 *   below `sm` a compact ~88px row (styles/globals.landing.css, "HERO DOORS").
 * - Tinted by the use case's accent token through `--uc` (border, eyebrow, arrow, hover and focus ring).
 * - `data-analytics` / `data-use-case` mark the click: the delegated listener in components/analytics/Analytics.tsx
 *   sends it as `CTA Clicked` (`cta`, `use_case`).
 */
export default function HeroUseCaseTile({ useCase, cta }: { useCase: HeroTile; cta: UseCaseCta }) {
  const ctaId = `hero-door-${useCase.id}-cta`;
  const accent = { "--uc": `var(${useCase.accentVar})` } as CSSProperties;

  return (
    <div className="landing-door" style={accent}>
      <div className="landing-door__body">
        <p className="landing-door__eyebrow">{useCase.eyebrow}</p>
        <h2 className="landing-door__title">
          <Link
            href={cta.href}
            prefetch={false}
            className="landing-door__link"
            aria-describedby={ctaId}
            data-analytics="hero_tile_click"
            data-use-case={useCase.id}
          >
            {useCase.title}
          </Link>
        </h2>
        <span id={ctaId} className="sr-only">
          {cta.label}
        </span>
      </div>
      <ArrowRightIcon className="landing-door__arrow" aria-hidden="true" />
      <ChevronRightIcon className="landing-door__chevron" aria-hidden="true" />
    </div>
  );
}
