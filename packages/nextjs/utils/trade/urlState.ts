/**
 * /get-started's URL and session draft (tasks/plan-guided-trade.md §6 "State"; the route is
 * tasks/plan-get-started.md §5.1).
 *
 * The URL carries only `rate` (a rate slug, see utils/trade/rateGroups), `term` (whole days), `step` and a
 * read-only `src`. Side, amount, the scenario and the acknowledgement NEVER go in the URL: a shared link must not
 * pre-fill a position. The tab's own draft (rate, term, side, amount) lives in sessionStorage instead, and every
 * access to it is wrapped, because storage can throw (private windows, blocked site data) or hold anything.
 *
 * Everything here is pure or takes its storage as an argument, so it runs under tsx.
 */

/** The flow's route. Its URLs carry the params below; history writes and popstate act only on this path. */
export const GET_STARTED_PATH = "/get-started";

/**
 * The intro's "seen" record (utils/onboarding/storage): `kairos:onboarding:get-started-intro:v1`. It lives here, not in
 * GetStartedIntro (which re-exports it), so a global reader such as the post-connect prompt never imports the intro.
 */
export const GET_STARTED_INTRO = { id: "get-started-intro", version: 1 } as const;

/**
 * Whether a pathname is the flow's page ("/get-started", with or without a trailing slash; never a longer path, and
 * case-sensitive like the router). Back can leave the page while the next route still loads, so the flow checks
 * this before it writes or reads history.
 */
export const isGetStartedPath = (pathname: string): boolean =>
  pathname === GET_STARTED_PATH || pathname === `${GET_STARTED_PATH}/`;

/** The flow's five steps (§10.2): the rate, the side, the term, the amount and the review. */
export const TRADE_STEPS = ["rate", "direction", "period", "amount", "ticket"] as const;
export type TradeStep = (typeof TRADE_STEPS)[number];

/**
 * How each step is spelled in the address bar: the screen's own name (build r2: the internal ids, kept for the draft,
 * analytics and the code, read as another app's flow in every shared link). The internal ids still read back, so
 * links written before keep landing where they meant to; only the URL is spelled this way.
 */
export const URL_STEP_NAMES: Readonly<Record<TradeStep, string>> = {
  rate: "rate",
  direction: "side",
  period: "term",
  amount: "amount",
  ticket: "review",
};

/**
 * Steps that are gone, read back as where they now land (§10.2): the old step 4 (`level`, spelled `target` in the
 * address bar) became the Amount step's what-if, so a link or draft from before lands on Amount. `clampStep` then
 * moves it to the first unanswered step, as for any other request. Never written.
 */
const LEGACY_STEPS: Readonly<Record<string, TradeStep>> = { level: "amount", target: "amount" };

/** A step's URL spelling (or a retired one), read back as its id (the first version's "review" is today's too). */
const URL_STEPS: Readonly<Record<string, TradeStep>> = {
  ...LEGACY_STEPS,
  ...Object.fromEntries(TRADE_STEPS.map(step => [URL_STEP_NAMES[step], step])),
};

/** `market.rateType`: 0 is Up (BUY_FIXED), 1 is Down (BUY_FLOATING). Same values as utils/trade/payoff's `Side`. */
export type TradeSide = 0 | 1;

/** What /get-started reads from its URL. Each field is undefined when absent or malformed. */
export type TradeUrlState = {
  rate?: string;
  /** Term length in whole days. */
  term?: number;
  step?: TradeStep;
  /** The hand-off source (`?src=`), for analytics only. Read, never written. */
  src?: string;
};

/**
 * A change to the URL. `undefined` (or a missing key) leaves that param as it is; `null` removes it. Writing step
 * "rate" removes `step` too, since the first step is the default. There is deliberately no way to write `src`,
 * side or amount.
 */
export type TradeUrlPatch = {
  rate?: string | null;
  term?: number | null;
  step?: TradeStep | null;
};

const RATE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A symbol stem (16) plus the full oracle and token hex, the longest slug rateGroups can produce. */
const MAX_SLUG_LENGTH = 100;
/** Ten years: far past any listed term, short enough that `days × 86,400` stays exact. */
export const MAX_TERM_DAYS = 3650;
const SRC_TAG = /^[a-z0-9._-]{1,64}$/;
const HEX_RUN = /0x[0-9a-f]{6,}/i;

export const isTradeStep = (value: unknown): value is TradeStep =>
  typeof value === "string" && (TRADE_STEPS as readonly string[]).includes(value);

/**
 * A `?step=` value as a step: its URL spelling ("side"), an internal id ("direction"), or a retired step ("level",
 * "target": Amount); undefined otherwise.
 */
const parseStep = (raw: string | null): TradeStep | undefined =>
  isTradeStep(raw)
    ? raw
    : raw !== null && Object.prototype.hasOwnProperty.call(URL_STEPS, raw)
      ? URL_STEPS[raw]
      : undefined;

/** A `?rate=` value in canonical (lowercase) form, or undefined when it is not a well-formed slug. */
export const parseRateSlug = (raw: string | null | undefined): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const slug = raw.trim().toLowerCase();
  return slug.length <= MAX_SLUG_LENGTH && RATE_SLUG.test(slug) ? slug : undefined;
};

/** A `?term=` value as whole days (1 to `MAX_TERM_DAYS`), or undefined. "30", never "30d", "30.5" or "030". */
export const parseTermDays = (raw: string | number | null | undefined): number | undefined => {
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!/^[1-9]\d{0,3}$/.test(text)) return undefined;
  const days = Number(text);
  return days <= MAX_TERM_DAYS ? days : undefined;
};

/** A `?src=` tag, lowercased; "other" for anything that is not a plain tag (or looks like an address). Empty is absent. */
const parseSrc = (raw: string | null): string | undefined => {
  const tag = raw?.trim().toLowerCase();
  if (!tag) return undefined;
  return SRC_TAG.test(tag) && !HEX_RUN.test(tag) ? tag : "other";
};

/** Reads /get-started's params from a search string (`window.location.search`, with or without the "?"). */
export const parseTradeSearch = (search: string): TradeUrlState => {
  const params = new URLSearchParams(search);
  const step = parseStep(params.get("step"));
  const out: TradeUrlState = {};
  const rate = parseRateSlug(params.get("rate"));
  const term = parseTermDays(params.get("term"));
  const src = parseSrc(params.get("src"));
  if (rate !== undefined) out.rate = rate;
  if (term !== undefined) out.term = term;
  if (step !== undefined) out.step = step;
  if (src !== undefined) out.src = src;
  return out;
};

/**
 * Applies a patch to a search string and returns the new one ("?…", or "" when nothing is left). Every param the
 * patch does not name is kept as it was, including `src`, `chain` (useChainUrlSync) and any utm tags. A value that
 * would not parse back is removed rather than written. A step is written in its URL spelling (URL_STEP_NAMES).
 */
export const patchTradeSearch = (search: string, patch: TradeUrlPatch): string => {
  const params = new URLSearchParams(search);
  const put = (key: "rate" | "term" | "step", value: string | undefined) => {
    if (value === undefined) params.delete(key);
    else params.set(key, value);
  };
  if (patch.rate !== undefined) put("rate", patch.rate === null ? undefined : parseRateSlug(patch.rate));
  if (patch.term !== undefined) {
    const days = patch.term === null ? undefined : parseTermDays(patch.term);
    put("term", days === undefined ? undefined : String(days));
  }
  if (patch.step !== undefined) {
    put(
      "step",
      patch.step && patch.step !== "rate" && isTradeStep(patch.step) ? URL_STEP_NAMES[patch.step] : undefined,
    );
  }
  const out = params.toString();
  return out ? `?${out}` : "";
};

// ── Steps ──────────────────────────────────────────────────────────────────

/**
 * Which answers the user has given. `amount` means a valid amount (§6), not merely a typed one. The Amount step's
 * what-if average is a scenario with a default, never an answer the order needs, so no step waits on it.
 */
export type StepCompletion = { rate: boolean; side: boolean; term: boolean; amount: boolean };

export const stepIndex = (step: TradeStep): number => TRADE_STEPS.indexOf(step);

/** The first step whose answer is missing; "ticket" when every answer is in. */
export const firstIncompleteStep = (done: StepCompletion): TradeStep =>
  !done.rate ? "rate" : !done.side ? "direction" : !done.term ? "period" : !done.amount ? "amount" : "ticket";

/**
 * The step to show for a requested one: the request itself when every step before it is answered, otherwise the
 * first unanswered step. No request means the first step.
 */
export const clampStep = (requested: TradeStep | undefined, done: StepCompletion): TradeStep => {
  const want = requested ?? "rate";
  const limit = firstIncompleteStep(done);
  return stepIndex(want) <= stepIndex(limit) ? want : limit;
};

// ── Session draft ──────────────────────────────────────────────────────────

export const DRAFT_KEY = "kairos:trade:draft:v1";

/**
 * A submit that may still open its position (the flow's submit lock, components/trade/types `SubmitLock`): one still
 * being sent, a Safe proposal queued, or a transaction sent and unconfirmed. Kept in the draft so a visit to
 * Portfolio, a reload or a remount does not offer the same order again.
 */
export type DraftLock = {
  kind: "sending" | "queued" | "unconfirmed";
  /** The market it was submitted on (bytes32 hex). */
  marketId: string;
  /** The canonical amount it was submitted with. */
  amount: string;
  /** The sent transaction (32-byte hex), when known. */
  txHash?: `0x${string}`;
};

/** The tab's unfinished trade. Side and amount only mean something for the rate and term they were chosen on. */
export type TradeDraft = {
  rate: string;
  /** Whole days. */
  term: number;
  side?: TradeSide;
  /** The typed amount, canonical (digits and an optional "." decimal, as LocaleNumberInput emits it). */
  amount?: string;
  lock?: DraftLock;
  /**
   * The Amount step's what-if average for `side` (§10.2: the key keeps the name of the old step 4's target, so a draft
   * from before restores into the calculator): a signed WAD as a decimal integer string ("61000000000000000" is
   * 6.10%; 0 and negatives are real rates). Only means something with the side it was picked for.
   */
  target?: string;
};

/** The slice of the Storage API the draft uses, so tests can pass a fake. */
export type DraftStorage = Pick<Storage, "getItem" | "setItem">;

const AMOUNT = /^\d{1,30}(?:\.\d{0,30})?$/;

const parseAmount = (raw: unknown): string | undefined =>
  typeof raw === "string" && AMOUNT.test(raw) ? raw : undefined;

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

/** A signed WAD as an integer string, at most ±10^30 (a billion times 100%): nothing else reads back as a what-if. */
const SIGNED_WAD = /^-?(?:0|[1-9]\d{0,29})$/;

const parseTarget = (raw: unknown): string | undefined =>
  typeof raw === "string" && SIGNED_WAD.test(raw) && raw !== "-0" ? raw : undefined;

/** A stored lock, validated; undefined when any required field is malformed (a malformed hash is dropped alone). */
const parseLock = (raw: unknown): DraftLock | undefined => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  const amount = parseAmount(v.amount);
  if (v.kind !== "sending" && v.kind !== "queued" && v.kind !== "unconfirmed") return undefined;
  if (typeof v.marketId !== "string") return undefined;
  if (!BYTES32.test(v.marketId) || amount === undefined) return undefined;
  const lock: DraftLock = { kind: v.kind, marketId: v.marketId, amount };
  if (typeof v.txHash === "string" && BYTES32.test(v.txHash)) lock.txHash = v.txHash as `0x${string}`;
  return lock;
};

/**
 * Validates a stored draft (the raw JSON string, or an already-parsed value). Undefined unless rate and term are
 * valid; a malformed side, amount or lock is dropped on its own.
 */
export const parseDraft = (raw: unknown): TradeDraft | undefined => {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const rate = typeof v.rate === "string" ? parseRateSlug(v.rate) : undefined;
  const term = typeof v.term === "number" && Number.isInteger(v.term) ? parseTermDays(v.term) : undefined;
  if (rate === undefined || term === undefined) return undefined;
  const draft: TradeDraft = { rate, term };
  if (v.side === 0 || v.side === 1) draft.side = v.side;
  const amount = parseAmount(v.amount);
  if (amount !== undefined) draft.amount = amount;
  const lock = parseLock(v.lock);
  if (lock) draft.lock = lock;
  const target = parseTarget(v.target);
  if (target !== undefined) draft.target = target;
  return draft;
};

/** `window.sessionStorage`, or undefined on the server or wherever reading it throws (blocked site data). */
export const sessionDraftStorage = (): DraftStorage | undefined => {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
};

/** The stored draft, validated; undefined when there is none, it is malformed, or storage throws. */
export const readDraft = (storage: DraftStorage | null | undefined): TradeDraft | undefined => {
  if (!storage) return undefined;
  try {
    return parseDraft(storage.getItem(DRAFT_KEY));
  } catch {
    return undefined;
  }
};

/**
 * Stores the draft: its six fields only, validated the same way it will be read back. Returns false when nothing
 * was stored (no storage, a draft that would not read back, or storage threw, e.g. over quota).
 */
export const writeDraft = (storage: DraftStorage | null | undefined, draft: TradeDraft): boolean => {
  if (!storage) return false;
  const clean = parseDraft({
    rate: draft.rate,
    term: draft.term,
    side: draft.side,
    amount: draft.amount,
    lock: draft.lock,
    target: draft.target,
  });
  if (!clean) return false;
  try {
    storage.setItem(DRAFT_KEY, JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
};

/**
 * The side, amount, submit lock and what-if average (`target`) to restore: only when the draft was made on this rate
 * and term (§6 "Draft"), the lock only with the amount it was submitted with (the flow matches its market itself), and
 * the what-if only with the side it was picked for.
 */
export const restorableFromDraft = (
  draft: TradeDraft | undefined,
  rate: string | undefined,
  term: number | undefined,
): Pick<TradeDraft, "side" | "amount" | "lock" | "target"> => {
  if (!draft || rate === undefined || term === undefined) return {};
  if (draft.rate !== rate.toLowerCase() || draft.term !== term) return {};
  const out: Pick<TradeDraft, "side" | "amount" | "lock" | "target"> = {};
  if (draft.side !== undefined) out.side = draft.side;
  if (draft.amount !== undefined) out.amount = draft.amount;
  if (draft.lock !== undefined && draft.amount !== undefined && draft.lock.amount === draft.amount) {
    out.lock = draft.lock;
  }
  if (draft.side !== undefined && draft.target !== undefined) out.target = draft.target;
  return out;
};

/**
 * A submit's progress, written straight to the stored draft: the next lock (or none), and after a fill no amount.
 * The flow's own draft write does the same while it is mounted; this also reaches the draft when the buy settles
 * after /get-started unmounted (a visit to Portfolio mid-send). Only while the stored draft is still that order (same
 * rate, term and amount, and no lock for another market), so it never touches a trade the user has moved on to.
 * Returns whether it wrote.
 */
export const settleDraftSubmit = (
  storage: DraftStorage | null | undefined,
  order: { rate: string; term: number; marketId: string; amount: string },
  next: DraftLock | null,
  filled = false,
): boolean => {
  const draft = readDraft(storage);
  if (!draft || draft.rate !== order.rate.toLowerCase() || draft.term !== order.term) return false;
  if (draft.amount !== order.amount || (draft.lock && draft.lock.marketId !== order.marketId)) return false;
  return writeDraft(storage, { ...draft, lock: next ?? undefined, amount: filled ? undefined : draft.amount });
};
