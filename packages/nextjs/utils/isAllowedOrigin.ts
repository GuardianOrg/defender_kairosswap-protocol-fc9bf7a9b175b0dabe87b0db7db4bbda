/**
 * Strict origin validation for API routes.
 * Checks that the origin hostname is exactly kairosswap.com or a subdomain.
 * Falls back to Referer header when Origin is absent (e.g. same-origin GET).
 * Bypassed in localhost mode for local development.
 */
export function isAllowedOrigin(origin: string | null, referer?: string | null): boolean {
  if (process.env.NEXT_PUBLIC_ENV === "localhost") return true;
  const urlString = origin || referer;
  if (!urlString) return false;
  try {
    const host = new URL(urlString).hostname;
    return host === "kairosswap.com" || host.endsWith(".kairosswap.com");
  } catch {
    return false;
  }
}
