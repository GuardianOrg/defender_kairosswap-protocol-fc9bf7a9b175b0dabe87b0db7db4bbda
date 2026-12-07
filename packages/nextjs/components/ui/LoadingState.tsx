import React from "react";

interface LoadingStateProps {
  text?: string;
  className?: string;
  /**
   * `page` (default) centres the loader in half the viewport, for a whole route that is loading.
   * `compact` is for a loader inside a card or section: below lg it hugs its content with modest
   * padding instead of reserving half the phone screen; desktop keeps the page height.
   */
  size?: "page" | "compact";
}

/**
 * Generic loading state component.
 * Each theme styles `.loading-state` differently via CSS:
 * - Blueprint: pulsing cyan bar + uppercase monospace text
 * - Other themes: DaisyUI spinner with text
 */
export const LoadingState: React.FC<LoadingStateProps> = ({ text = "Loading...", className, size = "page" }) => {
  const sizeClass = size === "compact" ? "min-h-[50vh] max-lg:min-h-0 max-lg:py-10" : "min-h-[50vh]";
  return (
    <div
      className={`loading-state flex items-center justify-center ${sizeClass} ${className ?? ""}`}
      aria-live="polite"
    >
      <div className="text-center">
        <div className="loading loading-spinner loading-lg max-lg:text-base-content/40!"></div>
        {/* Below lg it reads like a native activity indicator: spinner + a quiet secondary label, no
            themed progress bar or pulsing accent text. The `!` utilities outrank the theme's rules. */}
        <div className="loading-state__bar mt-4 mx-auto max-lg:hidden!" />
        <p className="loading-state__text mt-4 max-lg:mt-3 max-lg:animate-none! max-lg:text-[15px]! max-lg:font-normal! max-lg:text-base-content/60!">
          {text}
        </p>
      </div>
    </div>
  );
};
