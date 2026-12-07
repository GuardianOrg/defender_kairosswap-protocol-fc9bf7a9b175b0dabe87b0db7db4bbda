"use client";

import Link from "next/link";
import { Reveal, SERIF, TEXT_1, TEXT_2, TEXT_3, TextLink } from "./UseCaseSection";
import { getUseCaseCta } from "./useCases";
import { ArrowRightIcon, ArrowUpRightIcon } from "@heroicons/react/20/solid";

const DOCS_URL = "https://docs.kairosswap.com";
const X_URL = "https://x.com/kairosswap";
const BASE_BETA_URL = "https://beta.kairosswap.com";
const markets = getUseCaseCta("markets");

/**
 * Homepage §4.7: the closing call to action and the page's disclosure line. Rewritten in DaisyUI: it sits outside
 * `.kairos-hero`, where kh-btn has no styles.
 */
export default function LandingFooterCTA() {
  return (
    <section
      aria-labelledby="landing-footer-title"
      className="border-t border-[var(--l-glass-border)] pt-16 pb-12 md:pt-24 md:pb-16"
    >
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="grid gap-10 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:items-center lg:gap-16">
          <Reveal className="min-w-0">
            <h2 id="landing-footer-title" className={`${SERIF} text-5xl leading-[1.05] md:text-6xl ${TEXT_1}`}>
              Your rate, your call.
            </h2>
            <div className="mt-6">
              <TextLink href="/contact">Fixing a large loan or treasury position? Talk to the team</TextLink>
              <p className={`mt-1 text-sm ${TEXT_3}`}>
                Not available to U.S. persons, including U.S.-organised entities.
              </p>
            </div>
          </Reveal>

          <Reveal delay={0.1} className="min-w-0">
            <div className="flex flex-col gap-3 sm:max-lg:flex-row sm:max-lg:flex-wrap">
              <Link
                href={markets.href}
                prefetch={false}
                className="btn btn-primary btn-lg gap-2"
                data-analytics="footer_cta_click"
              >
                {markets.label}
                <ArrowRightIcon className="size-5" aria-hidden="true" />
              </Link>
              <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className="btn btn-outline btn-lg gap-2">
                Read the docs
                <ArrowUpRightIcon className="size-5" aria-hidden="true" />
              </a>
              <a href={X_URL} target="_blank" rel="noopener noreferrer" className="btn btn-outline btn-lg gap-2">
                Follow on X
                <ArrowUpRightIcon className="size-5" aria-hidden="true" />
              </a>
            </div>
            <p className={`mt-6 text-sm ${TEXT_2}`}>
              Looking for the Base beta?{" "}
              <TextLink href={BASE_BETA_URL} external>
                Go here
              </TextLink>
            </p>
          </Reveal>
        </div>

        <p className={`mt-14 border-t border-[var(--l-glass-border)] pt-6 text-xs leading-relaxed md:mt-20 ${TEXT_3}`}>
          Rates shown are indicative and exclude the protocol fee unless stated. Fixed rates hold within a protected
          range. Leveraged positions can be liquidated, and you can lose the collateral, liquidation bounty and protocol
          fee you post. Not available to U.S. persons or in other restricted regions. Not investment advice. See the{" "}
          {/* Padded to a 44px tap target both ways; the negative margins keep the line where it was. */}
          <Link
            href="/terms"
            className="link -mx-1 -my-3.5 inline-block px-1 py-3.5 font-semibold text-[var(--l-text-2)]!"
          >
            Terms
          </Link>
          .
        </p>
      </div>
    </section>
  );
}
