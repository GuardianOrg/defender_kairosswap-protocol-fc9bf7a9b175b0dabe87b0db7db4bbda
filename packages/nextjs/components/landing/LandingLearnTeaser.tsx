import Link from "next/link";
import { Eyebrow, Reveal, SERIF, TEXT_1, TEXT_2 } from "./UseCaseSection";
import { LEARN_PATH } from "./useCases";
import { ArrowRightIcon, ArrowUpRightIcon } from "@heroicons/react/20/solid";

const WHITEPAPER_URL = "https://docs.kairosswap.com/dev-docs/whitepaper";

/** Homepage §4.6: the way into Swaps 101 (/learn) and the whitepaper. */
export default function LandingLearnTeaser() {
  return (
    <section aria-labelledby="learn-teaser-title" className="py-16 md:py-24">
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <Reveal>
          <div className="card">
            <div className="card-body p-6 sm:p-8 md:p-10">
              <div className="flex flex-col gap-8 lg:flex-row lg:items-center lg:justify-between">
                <div className="max-w-2xl">
                  <Eyebrow>Swaps 101</Eyebrow>
                  <h2 id="learn-teaser-title" className={`${SERIF} mt-4 text-3xl leading-[1.1] md:text-4xl ${TEXT_1}`}>
                    New to rate swaps? Start with Swaps 101.
                  </h2>
                  <p className={`mt-4 leading-relaxed ${TEXT_2}`}>
                    How a fixed rate is built, who takes the other side, what can go wrong, and how each product works.
                  </p>
                </div>
                <div className="flex shrink-0 flex-col gap-3 sm:flex-row">
                  <Link href={LEARN_PATH} className="btn btn-primary btn-lg gap-2">
                    Read Swaps 101
                    <ArrowRightIcon className="size-5" aria-hidden="true" />
                  </Link>
                  <a
                    href={WHITEPAPER_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-outline btn-lg gap-2"
                  >
                    Read the whitepaper
                    <ArrowUpRightIcon className="size-5" aria-hidden="true" />
                  </a>
                </div>
              </div>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
}
