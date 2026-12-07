import Link from "next/link";
import { RateLockSchematic } from "~~/components/RateLockSchematic";

/**
 * Splash banner for the markets page — sits above the markets table.
 * The rate-lock schematic is shared with /fix-rate (see RateLockSchematic).
 */
const FixedRateLoansBanner = () => {
  return (
    <section className="relative overflow-hidden bg-base-200 border border-primary/30 mb-8">
      {/* Atmosphere: directional wash + soft glows (decorative only) */}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-primary/15 via-transparent to-success/10" />
      <div className="pointer-events-none absolute -top-24 -right-24 h-72 w-72 rounded-full bg-primary/20 blur-3xl" />
      <div className="pointer-events-none absolute -bottom-32 -left-20 h-72 w-72 rounded-full bg-success/10 blur-3xl" />

      {/* Corner brackets — blueprint schematic frame */}
      <span className="pointer-events-none absolute top-0 left-0 h-4 w-4 border-t-2 border-l-2 border-primary/60" />
      <span className="pointer-events-none absolute top-0 right-0 h-4 w-4 border-t-2 border-r-2 border-primary/60" />
      <span className="pointer-events-none absolute bottom-0 left-0 h-4 w-4 border-b-2 border-l-2 border-primary/60" />
      <span className="pointer-events-none absolute bottom-0 right-0 h-4 w-4 border-b-2 border-r-2 border-primary/60" />

      <div className="relative flex flex-col lg:flex-row items-center justify-center gap-6 sm:gap-8 lg:gap-14 py-8 sm:py-12 px-5 sm:px-6 lg:px-12 max-w-5xl mx-auto">
        <div className="max-w-xl text-center lg:text-left">
          <span className="badge badge-outline badge-primary mb-4 font-mono uppercase tracking-widest">
            Variable → Fixed
          </span>
          <h2 className="text-[2rem] max-sm:leading-tight sm:text-4xl font-bold">Fixed Rate DeFi Loans</h2>
          <p className="py-4 sm:py-6 text-base-content/70">
            Lock in a fixed rate on your existing variable-rate DeFi loan.
          </p>
          <div className="flex flex-col sm:flex-row sm:flex-wrap gap-3 sm:gap-4 justify-center lg:justify-start">
            <Link href="/borrow" className="btn btn-primary btn-lg">
              Lock in Rate
            </Link>
            <a href="#markets" className="btn btn-outline btn-lg">
              View All Markets
            </a>
          </div>
        </div>

        {/* Rate-lock schematic */}
        <RateLockSchematic className="w-full max-w-md lg:max-w-lg" />
      </div>
    </section>
  );
};

export default FixedRateLoansBanner;
