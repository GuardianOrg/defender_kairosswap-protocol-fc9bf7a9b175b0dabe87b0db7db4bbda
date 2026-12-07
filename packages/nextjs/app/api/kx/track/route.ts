import { NextRequest, NextResponse } from "next/server";
import { enabledToken } from "~~/utils/analytics/pageContext";
import { validateRelayBatch } from "~~/utils/analytics/relayBatch";
import { isAllowedOrigin } from "~~/utils/isAllowedOrigin";
import { createRateLimiter } from "~~/utils/rateLimiter";
import { getClientIdentity } from "~~/utils/trustedClientIp";

/**
 * Same-origin relay for Mixpanel's event endpoint (see utils/analytics). Serving it from our own
 * domain keeps ad blockers from dropping most events, and it forwards only the event batch and a few
 * known query parameters: the visitor's cookies, Referer (which can hold ?rid= or an amount) and IP
 * never reach Mixpanel. Only /track is relayed, and only batches of this build's own events
 * (utils/analytics/relayBatch.ts), so this is not an open proxy to Mixpanel.
 */
const MIXPANEL_TRACK_URL = "https://api.mixpanel.com/track";

/** Inlined at build time, like the client's. A build without a token has no relay. */
const MIXPANEL_TOKEN = enabledToken(process.env.NEXT_PUBLIC_MIXPANEL_TOKEN);

/** A Mixpanel batch is at most 50 small events; anything far larger is not ours. */
const MAX_BODY_BYTES = 256 * 1024;

const UPSTREAM_TIMEOUT_MS = 5_000;

/** Query parameters the SDK sends that we pass on. `ip=0` is forced so Mixpanel never geolocates us. */
const FORWARDED_QUERY = ["_", "ver", "verbose"];

// A page sends a batch every few seconds at most; this only bounds abuse of the relay.
const rateLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });

/** The body as text, or null once it passes `limit` bytes (the rest is never read). */
async function readBodyUpTo(request: NextRequest, limit: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

export async function POST(request: NextRequest) {
  if (!MIXPANEL_TOKEN) {
    return new NextResponse(null, { status: 404 });
  }
  if (!isAllowedOrigin(request.headers.get("origin"), request.headers.get("referer"))) {
    return new NextResponse(null, { status: 403 });
  }
  if (rateLimiter.check(getClientIdentity(request.headers) ?? "unknown")) {
    return new NextResponse(null, { status: 429 });
  }
  // A length isn't required: nothing guarantees every hop in front of us passes one on, and the SDK
  // takes a 411 as delivered and drops the batch. A declared one over the cap is refused before reading; otherwise
  // the read stops at the cap. A 413 makes the SDK retry with smaller batches.
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
    return new NextResponse(null, { status: 413 });
  }
  const body = await readBodyUpTo(request, MAX_BODY_BYTES);
  if (body === null) {
    return new NextResponse(null, { status: 413 });
  }
  // The SDK drops a batch answered with a 4xx other than 413 or 429, which is right for anything
  // that isn't ours. What was checked is forwarded as is.
  if (!validateRelayBatch(body, request.headers.get("content-type"), MIXPANEL_TOKEN).ok) {
    return new NextResponse(null, { status: 400 });
  }

  const query = new URLSearchParams({ ip: "0" });
  for (const key of FORWARDED_QUERY) {
    const value = request.nextUrl.searchParams.get(key);
    if (value !== null) query.set(key, value);
  }

  try {
    const upstream = await fetch(`${MIXPANEL_TRACK_URL}?${query}`, {
      method: "POST",
      headers: { "Content-Type": request.headers.get("content-type") ?? "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      cache: "no-store",
    });
    const text = await upstream.text();
    // The SDK only retries 5xx/429 and otherwise gives up silently, so a rejection is logged here
    // (console.error survives removeConsole) for the hosting logs. Mixpanel's reply carries no
    // visitor data, only a status and an error message.
    if (!upstream.ok || text.includes('"status":0')) {
      console.error(`[kx/track] Mixpanel answered ${upstream.status}: ${text.slice(0, 300)}`);
    }
    return new NextResponse(text, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("content-type") ?? "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error(`[kx/track] Mixpanel unreachable: ${error instanceof Error ? error.name : "error"}`);
    // The SDK retries failed batches; an empty 502 tells it to.
    return new NextResponse(null, { status: 502 });
  }
}
