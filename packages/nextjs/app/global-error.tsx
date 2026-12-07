"use client";

import { ErrorFallback } from "~~/components/ErrorFallback";
import { ThemeProvider } from "~~/components/ThemeProvider";
import "~~/styles/globals.aurora.css";
import "~~/styles/globals.css";

// Last-line boundary: only reached when the root layout itself throws, so it
// replaces the whole document and must supply <html>/<body> and its own styles.
// Mirrors app/layout.tsx's `data-style-theme` and ThemeProvider so the page
// keeps the user's colour scheme instead of flashing an unstyled white view.
// The next/font variables from the root layout are not available here; the
// theme CSS falls back to its system font stacks.
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html suppressHydrationWarning data-style-theme="aurora">
      <body className="bg-base-100 text-base-content min-h-screen flex flex-col">
        <ThemeProvider enableSystem>
          <ErrorFallback error={error} reset={reset} />
        </ThemeProvider>
      </body>
    </html>
  );
}
