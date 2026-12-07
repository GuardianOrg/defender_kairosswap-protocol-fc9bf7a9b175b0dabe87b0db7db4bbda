import { useEffect, useState } from "react";

/**
 * The current unix time in whole seconds, refreshed every `periodMs`. Undefined until mounted, so the server render
 * and the first client render agree (no hydration mismatch); callers render a placeholder for undefined.
 */
export const useNowSeconds = (periodMs = 1000): number | undefined => {
  const [now, setNow] = useState<number | undefined>(undefined);
  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const id = setInterval(tick, periodMs);
    return () => clearInterval(id);
  }, [periodMs]);
  return now;
};
