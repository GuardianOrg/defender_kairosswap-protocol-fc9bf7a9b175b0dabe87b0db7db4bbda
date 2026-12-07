/**
 * Payload check for the same-origin Mixpanel relay (app/api/kx/track/route.ts): only batches of our
 * own events are forwarded. Pure, so `pnpm test:analytics` runs it under tsx and a node script can
 * replay captured browser requests through it.
 *
 * What mixpanel-browser 2.83 sends to /track with our config (utils/analytics/index.ts), from its
 * source and checked by relayBatch.test.ts, which runs the SDK itself:
 * - a form body with one field, `data=<url-encoded payload>`, by XHR (Content-Type
 *   application/x-www-form-urlencoded) or, when the page is hidden, by sendBeacon with a string body
 *   (text/plain;charset=UTF-8);
 * - the payload is base64 of the event JSON, because api_host is not a *.mixpanel.com host
 *   (api_payload_format). Plain JSON, which the SDK sends if that format is set, is accepted too;
 * - the JSON is an array of up to batch_size (50) events from the batcher, or a single event object
 *   when a request skips it (send_immediately, or no localStorage);
 * - each event is `{ event, properties }`, and `properties.token` is the project token.
 */

/** The SDK's batch_size; the batcher only ever lowers it. */
export const MAX_RELAY_EVENTS = 50;

export type RelayBatchResult =
  | { ok: true; events: number }
  | { ok: false; reason: "content_type" | "form" | "payload" | "count" | "event" | "token" };

const FORM_MEDIA_TYPES: ReadonlySet<string> = new Set(["application/x-www-form-urlencoded", "text/plain"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The SDK's base64 is of its own UTF-8 encoding, which writes each half of an emoji's surrogate pair
 * as its own three bytes. A strict decoder would reject that, so invalid sequences become U+FFFD; the
 * fields checked here are plain ASCII either way.
 */
const textFromBase64 = (base64: string): string =>
  new TextDecoder().decode(Uint8Array.from(atob(base64), char => char.charCodeAt(0)));

/** The decoded `data` field, or undefined when it is neither base64 nor JSON. */
function decodePayload(data: string): unknown {
  try {
    // JSON starts with `[` or `{`, neither of which is a base64 character.
    return JSON.parse(/^\s*[[{]/.test(data) ? data : textFromBase64(data));
  } catch {
    return undefined;
  }
}

/**
 * Whether a request body is a Mixpanel /track batch of 1 to 50 events, all for `token`.
 * `contentType` is the request's Content-Type header (null when absent).
 */
export function validateRelayBatch(body: string, contentType: string | null, token: string): RelayBatchResult {
  const mediaType = contentType?.split(";")[0].trim().toLowerCase();
  if (mediaType !== undefined && !FORM_MEDIA_TYPES.has(mediaType)) return { ok: false, reason: "content_type" };

  // Exactly the one field the SDK sends, so nothing else in the body (an `ip`, say) reaches Mixpanel.
  const form = new URLSearchParams(body);
  const data = form.get("data");
  if (data === null || [...form.keys()].length !== 1) return { ok: false, reason: "form" };

  const payload = decodePayload(data);
  if (payload === undefined) return { ok: false, reason: "payload" };

  const events: unknown[] = Array.isArray(payload) ? payload : [payload];
  if (events.length < 1 || events.length > MAX_RELAY_EVENTS) return { ok: false, reason: "count" };
  for (const event of events) {
    if (!isRecord(event) || typeof event.event !== "string" || !isRecord(event.properties)) {
      return { ok: false, reason: "event" };
    }
    if (event.properties.token !== token) return { ok: false, reason: "token" };
  }
  return { ok: true, events: events.length };
}
