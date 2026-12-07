import { Suspense } from "react";
import { ReferenceRatesSkeleton } from "./_components/ReferenceRatesSkeleton";
import { ReferenceRatesView } from "./_components/ReferenceRatesView";

/**
 * /reference-rates: every listed rate by tenor. The header is static, so it is in the server HTML; the view reads
 * `?tenor=` and `?range=` (useSearchParams), so it sits in its own Suspense boundary with a skeleton at its size.
 */
export default function ReferenceRatesPage() {
  return (
    <div className="container mx-auto max-w-6xl px-4 pt-6 pb-16 lg:pt-12">
      <header className="mb-8 lg:mb-10">
        <span className="badge badge-outline badge-primary font-mono text-[11px] uppercase tracking-widest">
          Reference rates
        </span>
        <h1 className="mt-4 text-4xl font-normal leading-[1.08] md:text-5xl">
          Every Kairos rate, <span className="rate-title-accent italic">by tenor</span>
        </h1>
        <p className="mt-3 max-w-2xl text-base text-base-content/70 md:text-lg">
          The fixed rate each market quotes to lock its term, charted against the floating rate it settles on. Pick a
          tenor to compare markets side by side.
        </p>
      </header>
      <Suspense fallback={<ReferenceRatesSkeleton />}>
        <ReferenceRatesView />
      </Suspense>
    </div>
  );
}
