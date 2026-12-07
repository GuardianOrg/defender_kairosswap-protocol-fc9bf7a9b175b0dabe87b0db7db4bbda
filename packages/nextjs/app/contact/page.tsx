import type { Metadata } from "next";
import { ArrowsRightLeftIcon, ChartBarIcon, RocketLaunchIcon } from "@heroicons/react/24/outline";
import { AskAI } from "~~/components/contact/AskAI";
import { ContactForm } from "~~/components/contact/ContactForm";

export const metadata: Metadata = {
  title: "Contact Us | Kairos",
  description:
    "Connect with the Kairos team to launch interest rate markets, integrate swaps, or access yield strategies.",
};

export default function ContactPage() {
  return (
    <div className="container mx-auto px-4 py-10 sm:py-16 max-w-2xl">
      <h1 className="text-4xl sm:text-5xl font-bold mb-4">Connect with the Kairos Team</h1>
      <p className="text-lg sm:text-xl text-base-content/70 mb-6 sm:mb-8">Kairos can help you:</p>

      <ul className="space-y-4 sm:space-y-5 mb-10 sm:mb-12">
        <li className="flex items-start gap-3">
          <RocketLaunchIcon aria-hidden="true" className="h-7 w-7 text-primary shrink-0 mt-0.5" />
          <span className="text-base sm:text-lg text-base-content/80">
            Launch a market based on your protocol&apos;s underlying interest rate or yield
          </span>
        </li>
        <li className="flex items-start gap-3">
          <ArrowsRightLeftIcon aria-hidden="true" className="h-7 w-7 text-primary shrink-0 mt-0.5" />
          <span className="text-base sm:text-lg text-base-content/80">
            Integrate interest rate swap markets into your platform
          </span>
        </li>
        <li className="flex items-start gap-3">
          <ChartBarIcon aria-hidden="true" className="h-7 w-7 text-primary shrink-0 mt-0.5" />
          <span className="text-base sm:text-lg text-base-content/80">
            Access yield strategies through supplying liquidity to Kairos markets
          </span>
        </li>
      </ul>

      <AskAI />

      <div className="mt-8">
        <ContactForm />
      </div>

      <p className="text-center text-base-content/60 mt-8">
        Prefer email? Reach us at{" "}
        <a href="mailto:partnerships@kairosswap.com" className="link link-primary">
          partnerships@kairosswap.com
        </a>
      </p>
    </div>
  );
}
