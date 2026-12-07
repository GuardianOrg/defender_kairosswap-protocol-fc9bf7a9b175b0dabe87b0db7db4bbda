"use client";

import Link from "next/link";

type ErrorFallbackProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

/**
 * Shared body for the App Router error boundaries (`app/error.tsx` and
 * `app/global-error.tsx`). Deliberately dependency-light: it must render when
 * providers, wallet state or data hooks are the thing that just threw.
 */
export const ErrorFallback = ({ error, reset }: ErrorFallbackProps) => {
  // A message is only ever useful to a developer; in production it can leak
  // internals (RPC URLs, contract addresses) and the digest is what support needs.
  const showDetails = process.env.NODE_ENV !== "production";

  return (
    <div className="flex flex-1 items-center justify-center px-4 py-16 min-h-[60vh]">
      <div className="card bg-base-200 w-full max-w-md">
        <div className="card-body items-center text-center gap-4">
          <h2 className="card-title font-mono uppercase tracking-wider">Something went wrong</h2>
          <p className="text-base-content/70">Something went wrong loading this view.</p>
          {showDetails && error.message ? (
            <pre className="w-full overflow-x-auto whitespace-pre-wrap break-words text-left text-xs bg-base-300 p-3">
              {error.message}
            </pre>
          ) : null}
          {error.digest ? <p className="font-mono text-xs text-base-content/50">ref {error.digest}</p> : null}
          <div className="card-actions justify-center w-full flex-col sm:flex-row">
            <button type="button" className="btn btn-primary w-full sm:w-auto" onClick={reset}>
              Retry
            </button>
            <Link href="/" className="btn btn-ghost w-full sm:w-auto">
              Back to home
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
};
