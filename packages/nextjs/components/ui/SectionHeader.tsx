import React from "react";

interface SectionHeaderProps {
  title: string;
  /** Title shown below lg instead of `title`, e.g. the tab name when the desktop heading differs. */
  mobileTitle?: string;
  subtitle?: string;
  /** Extra classes for the subtitle; size utilities need `!` to outrank the theme's header rules. */
  subtitleClassName?: string;
  className?: string;
  /** Rendered under the subtitle (e.g. a status pill). */
  children?: React.ReactNode;
}

/**
 * Generic section header used across all pages.
 * Each theme styles `.page-section-header` differently via CSS:
 * - Blueprint: ── TITLE ── with flanking lines, monospace, uppercase
 * - Other themes: standard heading with subtitle
 *
 * Below lg it becomes an iOS-style large title: left-aligned on the 16px gutter, upright, no accent
 * bar, with a 15px muted subtitle. The `!` utilities outrank the theme's unlayered header rules.
 */
export const SectionHeader: React.FC<SectionHeaderProps> = ({
  title,
  mobileTitle,
  subtitle,
  subtitleClassName,
  className,
  children,
}) => {
  return (
    <div
      className={`page-section-header mb-8 max-lg:mx-0! max-lg:mb-4! max-lg:max-w-none! max-lg:px-0! max-lg:pt-2! max-lg:pb-0! max-lg:text-left! ${className ?? ""}`}
    >
      <h1 className="text-4xl font-bold text-center mb-4 max-lg:text-left max-lg:mb-1! max-lg:text-[34px]! max-lg:leading-[1.15]! max-lg:not-italic! max-lg:after:hidden!">
        {mobileTitle ? (
          <>
            <span className="lg:hidden">{mobileTitle}</span>
            <span className="max-lg:hidden">{title}</span>
          </>
        ) : (
          title
        )}
      </h1>
      {subtitle && (
        <p
          className={`text-center text-base-content/60 max-w-2xl mx-auto max-lg:mx-0! max-lg:max-w-none! max-lg:text-left max-lg:text-[15px]! max-lg:leading-snug! max-lg:text-base-content/60! ${subtitleClassName ?? ""}`}
        >
          {subtitle}
        </p>
      )}
      {children && <div className="max-lg:mt-3">{children}</div>}
    </div>
  );
};
