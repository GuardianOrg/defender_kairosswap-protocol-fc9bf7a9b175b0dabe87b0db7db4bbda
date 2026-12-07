"use client";

import { ErrorFallback } from "~~/components/ErrorFallback";

// Route-segment error boundary: catches a render/data error anywhere below the
// root layout, so the header, footer and providers stay up and `reset()` can
// re-render just the failed segment. Without this file the App Router falls
// back to a blank page.
export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <ErrorFallback error={error} reset={reset} />;
}
