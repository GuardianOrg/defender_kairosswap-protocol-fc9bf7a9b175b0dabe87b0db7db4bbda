/**
 * Regression guard for the /api/kx/track relay's payload check (relayBatch.ts). Runs via tsx with
 * the other analytics tests: `pnpm test:analytics` (from packages/nextjs). Exits non-zero on failure.
 *
 * A check that disagrees with the SDK would silently drop every real event, so the bodies it must
 * accept come from mixpanel-browser itself: the SDK runs here against a minimal browser shim with our
 * transport config, and every XHR and sendBeacon request it makes to /track is captured. An SDK
 * upgrade that changes the wire format fails here first.
 */
import { MAX_RELAY_EVENTS, validateRelayBatch } from "./relayBatch";
import type { Mixpanel } from "mixpanel-browser/dist/mixpanel-core.cjs";

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};

const TOKEN = "relay-test-token";
const ORIGIN = "https://kairosswap.com";
const FORM = "application/x-www-form-urlencoded";

// ---- Browser shim ---------------------------------------------------------------------------------

type SentRequest = { transport: "xhr" | "beacon"; contentType: string | null; body: string };

const sent: SentRequest[] = [];
const isTrack = (url: string) => new URL(url).pathname === "/api/kx/track";

class FakeXHR {
  withCredentials = false;
  readyState = 0;
  status = 0;
  responseText = "";
  onreadystatechange: (() => void) | null = null;
  private url = "";
  private contentType: string | null = null;
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    if (name.toLowerCase() === "content-type") this.contentType = value;
  }
  send(body: string) {
    if (isTrack(this.url)) sent.push({ transport: "xhr", contentType: this.contentType, body });
    setTimeout(() => {
      this.readyState = 4;
      this.status = 200;
      this.responseText = '{"status":1,"error":null}';
      this.onreadystatechange?.();
    });
  }
}

class MemoryStorage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, String(value));
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
}

const windowListeners = new Map<string, (() => void)[]>();
const location = new URL(`${ORIGIN}/markets`);
const document = { readyState: "complete", visibilityState: "visible", referrer: "", cookie: "", location };

Object.assign(globalThis, {
  XMLHttpRequest: FakeXHR,
  window: {
    location,
    document,
    navigator: {
      userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36",
      vendor: "Google Inc.",
      onLine: true,
      // The browser sends a string beacon body as text/plain;charset=UTF-8.
      sendBeacon: (url: string, body: string) => {
        if (isTrack(url)) sent.push({ transport: "beacon", contentType: "text/plain;charset=UTF-8", body });
        return true;
      },
    },
    screen: { width: 1440, height: 900 },
    localStorage: new MemoryStorage(),
    sessionStorage: new MemoryStorage(),
    crypto: globalThis.crypto,
    XMLHttpRequest: FakeXHR,
    CustomEvent: globalThis.CustomEvent,
    addEventListener: (type: string, listener: () => void) =>
      windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]),
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  },
});

/** Takes the SDK's next `count` requests to /track, waiting for them to be sent. */
async function nextRequests(count: number): Promise<SentRequest[]> {
  for (let waited = 0; sent.length < count; waited += 10) {
    if (waited > 5_000) throw new Error(`the SDK sent ${sent.length} of ${count} expected requests`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return sent.splice(0, count);
}

/** track(), resolved once the event is queued (or, unbatched, sent). */
const tracked = (sdk: Mixpanel, event: string, props: Record<string, unknown> = {}) =>
  new Promise<void>(resolve => sdk.track(event, props, {}, () => resolve()));

const hidePage = () => {
  document.visibilityState = "hidden";
  windowListeners.get("visibilitychange")?.forEach(listener => listener());
};

// The settings from utils/analytics/index.ts that shape requests; batching is the SDK default.
const TRANSPORT_CONFIG = {
  api_host: `${ORIGIN}/api/kx`,
  api_routes: { track: "track", engage: "engage", groups: "groups", flags: "flags" },
  persistence: "localStorage",
  ip: false,
} as const;

/** A body in the SDK's encoding, for payloads it never produces itself. */
const formBody = (payload: unknown) => `data=${encodeURIComponent(btoa(JSON.stringify(payload)))}`;
const event = (token: string) => ({ event: "Page Viewed", properties: { token } });

const check = (request: SentRequest) => validateRelayBatch(request.body, request.contentType, TOKEN);
const payloadOf = (request: SentRequest) => new URLSearchParams(request.body).get("data") ?? "";

async function main() {
  // Loaded after the shim: the SDK reads `window` when the module is evaluated.
  const { default: sdk } = await import("mixpanel-browser/dist/mixpanel-core.cjs");
  sdk.init(TOKEN, TRANSPORT_CONFIG);

  console.log("--- SDK batches ---");
  await tracked(sdk, "Page Viewed", { page: "/markets", note: "Ünïcode and an emoji 🚀" });
  await tracked(sdk, "Market Clicked", { market: "USDT 90d Fixed", position: 1 });
  hidePage();
  const [beacon] = await nextRequests(1);
  eq("hidden page flushes by sendBeacon", beacon.transport, "beacon");
  eq("beacon batch accepted", check(beacon), { ok: true, events: 2 });
  sdk.start_batch_senders();
  const [xhr] = await nextRequests(1);
  eq("then the same batch by XHR", [xhr.transport, xhr.contentType], ["xhr", FORM]);
  eq("XHR batch accepted", check(xhr), { ok: true, events: 2 });
  eq("payload is base64", /^[A-Za-z0-9+/]+=*$/.test(payloadOf(xhr)), true);

  for (let i = 0; i <= MAX_RELAY_EVENTS; i++) await tracked(sdk, "Market Clicked", { position: i });
  sdk.start_batch_senders();
  const [full, overflow] = await nextRequests(2);
  eq(`a full batch of ${MAX_RELAY_EVENTS} accepted`, check(full), { ok: true, events: MAX_RELAY_EVENTS });
  eq("the rest in the next batch", check(overflow), { ok: true, events: 1 });

  console.log("--- SDK single events (batcher skipped) ---");
  sdk.track("Sent Now", {}, { send_immediately: true });
  const [immediate] = await nextRequests(1);
  eq("send_immediately by XHR", [immediate.transport, check(immediate)], ["xhr", { ok: true, events: 1 }]);
  sdk.track("Left Page", {}, { transport: "sendBeacon", send_immediately: true });
  const [single] = await nextRequests(1);
  eq("single event by sendBeacon", [single.transport, check(single)], ["beacon", { ok: true, events: 1 }]);
  const json = sdk.init(TOKEN, { ...TRANSPORT_CONFIG, api_payload_format: "json", batch_requests: false }, "json");
  json.track("Page Viewed", { note: "é" });
  const [jsonRequest] = await nextRequests(1);
  eq("JSON payload format, unbatched", [payloadOf(jsonRequest)[0], check(jsonRequest)], ["{", { ok: true, events: 1 }]);

  console.log("--- rejected ---");
  const other = sdk.init("another-project", { ...TRANSPORT_CONFIG, batch_requests: false }, "other");
  other.track("Page Viewed");
  eq("another project's token", check((await nextRequests(1))[0]), { ok: false, reason: "token" });
  eq("one foreign event in a batch", validateRelayBatch(formBody([event(TOKEN), event("x")]), FORM, TOKEN), {
    ok: false,
    reason: "token",
  });
  eq("JSON request body", validateRelayBatch(xhr.body, "application/json", TOKEN), {
    ok: false,
    reason: "content_type",
  });
  eq("no Content-Type is read as a form", validateRelayBatch(xhr.body, null, TOKEN), { ok: true, events: 2 });
  eq("extra form field", validateRelayBatch(`${xhr.body}&ip=1`, FORM, TOKEN), { ok: false, reason: "form" });
  eq("repeated data field", validateRelayBatch(`${xhr.body}&${xhr.body}`, FORM, TOKEN), { ok: false, reason: "form" });
  eq("empty body", validateRelayBatch("", FORM, TOKEN), { ok: false, reason: "form" });
  eq("not base64", validateRelayBatch("data=%24%24%24", FORM, TOKEN), { ok: false, reason: "payload" });
  eq("base64 of non-JSON", validateRelayBatch(`data=${btoa("hello")}`, FORM, TOKEN), {
    ok: false,
    reason: "payload",
  });
  eq("no events", validateRelayBatch(formBody([]), FORM, TOKEN), { ok: false, reason: "count" });
  const tooMany = Array.from({ length: MAX_RELAY_EVENTS + 1 }, () => event(TOKEN));
  eq("more than a batch", validateRelayBatch(formBody(tooMany), FORM, TOKEN), { ok: false, reason: "count" });
  eq("null payload", validateRelayBatch(formBody(null), FORM, TOKEN), { ok: false, reason: "event" });
  eq("event without properties", validateRelayBatch(formBody([{ event: "x" }]), FORM, TOKEN), {
    ok: false,
    reason: "event",
  });
  eq("engage-style update", validateRelayBatch(formBody([{ $token: TOKEN, $set: {} }]), FORM, TOKEN), {
    ok: false,
    reason: "event",
  });

  if (failures > 0) {
    console.error(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log("\nall passed");
  // The SDK's batch timers would otherwise keep the process alive.
  process.exit(0);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
