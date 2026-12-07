import type { ComponentType, ReactNode, SVGProps } from "react";
import Image from "next/image";
import Link from "next/link";
import { MarketsView } from "~~/components/MarketsView";
import { SERIF } from "~~/components/guided/serif";
import { MARKET_PROTOCOL_QUERY_KEY, type MarketProtocol } from "~~/utils/marketProtocol";

export type ProtocolUseCase = {
  title: string;
  description: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
};

export type ProtocolLandingProps = {
  /** Must match the first word of the protocol's reference-oracle descriptions (utils/marketProtocol). */
  protocol: MarketProtocol;
  /** ?chain= token the page opens on when the URL has none; an explicit ?chain= still wins. */
  chain: string;
  logoSrc: string;
  badge: string;
  subtitle: string;
  useCases: ProtocolUseCase[];
  /** Optional protocol-specific section between the hero copy and the use-case cards. */
  highlight?: ReactNode;
};

// Literal class names so Tailwind sees them (one desktop column per card, up to four).
const LG_COLS: Record<number, string> = { 1: "lg:grid-cols-1", 2: "lg:grid-cols-2", 3: "lg:grid-cols-3" };

/**
 * Protocol landing page (/aave, /morpho): a pitch + use-case cards, then the markets table locked
 * to that protocol (the Market dropdown is hidden; the other filters still work and deep-link).
 */
export const ProtocolLanding = ({
  protocol,
  chain,
  logoSrc,
  badge,
  subtitle,
  useCases,
  highlight,
}: ProtocolLandingProps) => (
  <MarketsView
    lockedProtocol={protocol}
    defaultChain={chain}
    intro={
      <section className="relative overflow-hidden border-b border-base-300">
        {/* Atmosphere (decorative only) */}
        <div className="pointer-events-none absolute -top-32 -left-32 h-96 w-96 rounded-full bg-primary/15 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-40 right-0 h-96 w-96 rounded-full bg-accent/10 blur-3xl" />

        <div className="relative container mx-auto max-w-6xl px-4 pt-6 pb-10 lg:pt-14 lg:pb-14">
          <div className="flex flex-col items-center text-center">
            <span className="badge badge-outline badge-primary gap-2 py-3 font-mono uppercase tracking-widest">
              <span className="relative inline-block size-4">
                <Image src={logoSrc} alt="" fill sizes="16px" />
              </span>
              {badge}
            </span>
            <h1 className={`${SERIF} mt-5 text-4xl leading-[1.08] sm:text-5xl lg:text-6xl`}>
              Interest rate swaps for <em className="text-primary">{protocol.label}</em>
            </h1>
            <p className="mt-4 max-w-2xl text-base text-base-content/70 md:text-lg">{subtitle}</p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <a href="#markets" className="btn btn-primary">
                View {protocol.label} markets
              </a>
              <Link
                href={`/earn?chain=${chain}&${MARKET_PROTOCOL_QUERY_KEY}=${protocol.key}`}
                className="btn btn-outline"
              >
                Earn as an LP
              </Link>
            </div>
          </div>

          {highlight}

          <div className={`mt-10 grid gap-4 sm:grid-cols-2 ${LG_COLS[useCases.length] ?? "lg:grid-cols-4"}`}>
            {useCases.map(({ title, description, Icon }) => (
              <div key={title} className="card border border-base-content/10 bg-base-200/60">
                <div className="card-body p-5">
                  <Icon className="size-7 text-primary" aria-hidden="true" />
                  <h2 className="card-title text-lg">{title}</h2>
                  <p className="text-sm text-base-content/70">{description}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
    }
  />
);
