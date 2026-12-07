import manifest from "./manifest.data.json";

// Served from a route handler, not public/: Safe{Wallet} fetches `<app url>/manifest.json`
// cross-origin from app.safe.global to validate and list the app as a Safe App, so the response
// needs CORS headers. Amplify Hosting serves public/ files straight from its CDN, and the
// `headers()` entries in next.config.ts never reach those responses — the fetch failed CORS and
// Safe reported "The app doesn't support Safe App functionality". A handler's own headers
// travel with the response wherever it is served from. Dynamic so it is never prerendered back
// into a static asset.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json(manifest, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET",
      "Access-Control-Allow-Headers": "X-Requested-With, content-type, Authorization",
      "Cache-Control": "public, max-age=300",
    },
  });
}
