import type { OnboardingSeries } from "./types";

/**
 * "Seen" persistence for onboarding series.
 *
 * localStorage key: `kairos:onboarding:<series.id>:v<series.version>` → ISO timestamp of when the
 * user closed or completed the series. Keyed on the version so a rewritten series can be re-shown.
 * Dev reset: `localStorage.removeItem("kairos:onboarding:market-first-swap:v1")`.
 *
 * Every access is try/catch'd: localStorage throws in private windows and with site data blocked,
 * and a tour must never take the page down. A throwing read counts as "seen" so a user whose
 * storage is unavailable is not shown the tour on every navigation.
 */
const storageKey = (series: Pick<OnboardingSeries, "id" | "version">) =>
  `kairos:onboarding:${series.id}:v${series.version}`;

export const hasSeenOnboarding = (series: Pick<OnboardingSeries, "id" | "version">): boolean => {
  if (typeof window === "undefined") return true;
  try {
    return localStorage.getItem(storageKey(series)) !== null;
  } catch {
    return true;
  }
};

export const markOnboardingSeen = (series: Pick<OnboardingSeries, "id" | "version">): void => {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(storageKey(series), new Date().toISOString());
  } catch {
    // Storage unavailable — the tour simply shows again next visit.
  }
};
