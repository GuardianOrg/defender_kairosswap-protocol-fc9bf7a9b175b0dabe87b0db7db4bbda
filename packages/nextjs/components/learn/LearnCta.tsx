import Link from "next/link";
import { ArrowRightIcon } from "@heroicons/react/24/outline";
import { type CtaTarget, getUseCaseCta } from "~~/components/landing/useCases";

/**
 * An app button on Swaps 101. Labels and routes come from getUseCaseCta, so they match the homepage.
 */
export const LearnCta = ({ target, variant = "primary" }: { target: CtaTarget; variant?: "primary" | "outline" }) => {
  const cta = getUseCaseCta(target);
  return (
    <Link
      href={cta.href}
      prefetch={false}
      className={`btn ${variant === "primary" ? "btn-primary" : "btn-outline"} min-h-11 gap-2 max-sm:w-full`}
    >
      {cta.label}
      <ArrowRightIcon className="h-4 w-4" aria-hidden="true" />
    </Link>
  );
};
