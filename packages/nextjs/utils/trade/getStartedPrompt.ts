/**
 * The post-connect prompt (components/trade/GetStartedPrompt, tasks/plan-get-started.md §9.6): its constants, its
 * "already prompted" records and the pure verdict that decides, at each check, whether it opens, waits or gives up.
 *
 * localStorage `kairos:getStartedPrompt:v1:<address lowercased>` → ISO time it was shown to that wallet in this
 * browser; sessionStorage `kairos:getStartedPrompt:session` → "1" once it was shown in this tab session. The address
 * only ever appears in the key, never in analytics.
 * Dev reset: `localStorage.removeItem("kairos:getStartedPrompt:v1:0x…")` and
 * `sessionStorage.removeItem("kairos:getStartedPrompt:session")`.
 *
 * Every storage access is wrapped: storage throws in private windows and with site data blocked, and a throwing read
 * counts as "already prompted", so such a visitor is never prompted on every connect. Everything here is pure or takes
 * its storage as an argument, so it runs under tsx.
 */
import { isGetStartedPath } from "./urlState";

export const PROMPT_KEY_PREFIX = "kairos:getStartedPrompt:v1:";
export const PROMPT_SESSION_KEY = "kairos:getStartedPrompt:session";
/** After a "show" verdict: covers BottomSheet's 420 ms exit, RainbowKit's close animation and a closing wallet popup. */
export const SETTLE_MS = 700;
/** The re-check tick while waiting (it also reads the DOM for overlays no store reports). */
export const RECHECK_MS = 1_000;
/** How long after Ready the swap history may load before a slow answer reads as "newcomer". */
export const HISTORY_WAIT_MS = 3_000;
/** How long after Ready another overlay may stay up before the prompt gives up for this connection. */
export const CROWDED_MS = 3_000;

/** The slice of Web Storage these helpers use, so a test can pass a stub. */
export type PromptStorage = Pick<Storage, "getItem" | "setItem">;

/**
 * Paths where it never shows: the flow itself, and the leaderboard (its own first-swap modal opens there unasked).
 * A query or hash is ignored, so it takes a pathname or a full path.
 */
export const isPromptQuietPath = (path: string): boolean => {
  const p = path.split(/[?#]/)[0];
  return isGetStartedPath(p) || /^\/leaderboard(\/|$)/.test(p);
};

/** Whether this wallet was already prompted in this browser. No storage, or a throw, counts as prompted. */
export const promptedFor = (address: string, storage?: PromptStorage): boolean => {
  try {
    return (storage ?? window.localStorage).getItem(PROMPT_KEY_PREFIX + address.toLowerCase()) !== null;
  } catch {
    return true;
  }
};

/** Whether it was already shown in this tab session (a second wallet in one visit). A throw counts as shown. */
export const shownThisSession = (storage?: PromptStorage): boolean => {
  try {
    return (storage ?? window.sessionStorage).getItem(PROMPT_SESSION_KEY) !== null;
  } catch {
    return true;
  }
};

/** Records that it was shown to this wallet (localStorage) and in this tab session (sessionStorage). Never throws. */
export const markPrompted = (address: string, local?: PromptStorage, session?: PromptStorage): void => {
  try {
    (local ?? window.localStorage).setItem(PROMPT_KEY_PREFIX + address.toLowerCase(), new Date().toISOString());
  } catch {
    // Storage unavailable: the read above fails closed anyway.
  }
  try {
    (session ?? window.sessionStorage).setItem(PROMPT_SESSION_KEY, "1");
  } catch {
    // As above.
  }
};

export type PromptInput = {
  path: string;
  /** The active connector or any connection is a Safe (§9.6.2). */
  safe: boolean;
  /** `useConnectGate().screeningStatus === "clear"`: screened, and the Terms attestation signed. */
  ready: boolean;
  /** promptedFor(address) || shownThisSession() || the intro was seen || a guided trade's session draft exists. */
  seen: boolean;
  /** `useOpenBetCount().count`: the header's query, no extra request. Undefined (loading, off) never waits. */
  openBets: number | undefined;
  /** `useSwapHistoryCount`: swaps the wallet has ever opened. */
  history: "loading" | "error" | number;
  /** Time since Ready; 0 until then. */
  sinceReadyMs: number;
  /** Another overlay is up (§9.6.5): the reactive flags, plus the DOM check on the settle timer and the tick. */
  busy: boolean;
};

export type PromptVerdict =
  | "wait"
  | "show"
  | "skip:path"
  | "skip:safe"
  | "skip:seen"
  | "skip:has_positions"
  | "skip:crowded";

/**
 * In order: quiet path → skip:path; safe → skip:safe; not ready → wait (no limit before Ready); seen → skip:seen;
 * openBets > 0 → skip:has_positions (undefined never waits); history loading and sinceReady < HISTORY_WAIT_MS → wait;
 * history > 0 → skip:has_positions (an error or a slow answer reads as "newcomer");
 * busy → sinceReady > CROWDED_MS ? skip:crowded : wait; else show.
 */
export const promptVerdict = (i: PromptInput): PromptVerdict => {
  if (isPromptQuietPath(i.path)) return "skip:path";
  if (i.safe) return "skip:safe";
  if (!i.ready) return "wait";
  if (i.seen) return "skip:seen";
  if (i.openBets !== undefined && i.openBets > 0) return "skip:has_positions";
  if (i.history === "loading" && i.sinceReadyMs < HISTORY_WAIT_MS) return "wait";
  if (typeof i.history === "number" && i.history > 0) return "skip:has_positions";
  if (i.busy) return i.sinceReadyMs > CROWDED_MS ? "skip:crowded" : "wait";
  return "show";
};
