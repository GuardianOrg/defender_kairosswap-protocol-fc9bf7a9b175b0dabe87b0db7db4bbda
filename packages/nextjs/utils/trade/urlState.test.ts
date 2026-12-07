/**
 * Run: pnpm test:trade
 */
import {
  DRAFT_KEY,
  type DraftStorage,
  GET_STARTED_PATH,
  type StepCompletion,
  TRADE_STEPS,
  type TradeUrlPatch,
  clampStep,
  firstIncompleteStep,
  isGetStartedPath,
  parseDraft,
  parseRateSlug,
  parseTermDays,
  parseTradeSearch,
  patchTradeSearch,
  readDraft,
  restorableFromDraft,
  sessionDraftStorage,
  settleDraftSubmit,
  writeDraft,
} from "./urlState";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  const ok = a === b;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${a}, want ${b}`);
};
const doesNotThrow = (name: string, fn: () => unknown) => {
  try {
    fn();
    eq(`${name} does not throw`, true, true);
  } catch (e) {
    eq(`${name} does not throw`, String(e), "no error");
  }
};

// ── Parsing the URL ──
eq("full link", parseTradeSearch("?rate=usdc&term=30&step=ticket&src=carry&chain=ethereum"), {
  rate: "usdc",
  term: 30,
  step: "ticket",
  src: "carry",
});
eq("without the leading ?", parseTradeSearch("rate=usdt&term=60"), { rate: "usdt", term: 60 });
eq("empty", parseTradeSearch(""), {});
eq(
  "side, amount, scenario and acknowledgement are never read",
  Object.keys(parseTradeSearch("?rate=usdc&term=30&side=1&amount=100&scenario=5.6&acknowledged=1&ack=true")),
  ["rate", "term"],
);
eq("rate is lowercased", parseTradeSearch("?rate=USDC").rate, "usdc");
eq("collision slug", parseTradeSearch("?rate=usdc-abcdef").rate, "usdc-abcdef");
eq("rate with a space", parseTradeSearch("?rate=us%20dc").rate, undefined);
eq("rate with markup", parseTradeSearch("?rate=%3Cscript%3E").rate, undefined);
eq("rate with a trailing dash", parseRateSlug("usdc-"), undefined);
eq("rate at the length limit", parseRateSlug("a".repeat(100)), "a".repeat(100));
eq("rate too long", parseRateSlug("a".repeat(101)), undefined);
eq("rate empty", parseRateSlug(""), undefined);
eq("rate null", parseRateSlug(null), undefined);
for (const [raw, want] of [
  ["30", 30],
  ["1", 1],
  ["3650", 3650],
  ["3651", undefined],
  ["0", undefined],
  ["-30", undefined],
  ["030", undefined],
  ["30.5", undefined],
  ["30d", undefined],
  ["1e2", undefined],
  ["", undefined],
  [" 30 ", 30],
] as const) {
  eq(`term ${JSON.stringify(raw)}`, parseTermDays(raw), want);
}
eq("term number", parseTermDays(90), 90);
eq("term non-integer number", parseTermDays(1.5), undefined);
eq("unknown step", parseTradeSearch("?step=confirm").step, undefined);
eq("step is case-sensitive", parseTradeSearch("?step=Ticket").step, undefined);
for (const step of ["rate", "direction", "period", "amount", "ticket"])
  eq(`step ${step}`, parseTradeSearch(`?step=${step}`).step, step);
// Build r2: the address bar spells each step by its screen; both spellings read back.
for (const [name, step] of [
  ["side", "direction"],
  ["term", "period"],
  ["review", "ticket"],
])
  eq(`step spelled ${name}`, parseTradeSearch(`?step=${name}`).step, step);
// §10.2: five steps; the old step 4, in both spellings ever written, lands on Amount.
eq("five steps", TRADE_STEPS.length, 5);
eq("the steps, in order", TRADE_STEPS.join(","), "rate,direction,period,amount,ticket");
eq("legacy ?step=level reads as amount", parseTradeSearch("?step=level").step, "amount");
eq("legacy ?step=target reads as amount", parseTradeSearch("?step=target").step, "amount");
eq("legacy step with rate and term", parseTradeSearch("?rate=usdc&term=30&step=target"), {
  rate: "usdc",
  term: 30,
  step: "amount",
});
eq("a legacy spelling is case-sensitive", parseTradeSearch("?step=Level").step, undefined);
eq("step review reads as ticket", parseTradeSearch("?step=review").step, "ticket");
eq("a step spelling is case-sensitive", parseTradeSearch("?step=Review").step, undefined);
eq("the term step and the term param coexist", parseTradeSearch("?term=30&step=term"), { term: 30, step: "period" });
eq("a prototype key is not a step", parseTradeSearch("?step=constructor").step, undefined);
eq("__proto__ is not a step", parseTradeSearch("?step=__proto__").step, undefined);
eq("src lowercased", parseTradeSearch("?src=Predict").src, "predict");
eq("src that is not a tag", parseTradeSearch("?src=hello%20world").src, "other");
eq("src holding an address", parseTradeSearch(`?src=0x${"ab".repeat(20)}`).src, "other");
eq("src empty is absent", parseTradeSearch("?src=").src, undefined);

// ── Writing the URL ──
eq("set rate and term", patchTradeSearch("", { rate: "usdc", term: 30 }), "?rate=usdc&term=30");
eq(
  "other params are kept, in place",
  patchTradeSearch("?chain=ethereum&src=carry&utm_source=x&rate=usdt", { rate: "usdc", term: 30, step: "amount" }),
  "?chain=ethereum&src=carry&utm_source=x&rate=usdc&term=30&step=amount",
);
eq(
  "undefined leaves a param",
  patchTradeSearch("?rate=usdc&term=30", { step: "direction" }),
  "?rate=usdc&term=30&step=side",
);
eq("null removes a param", patchTradeSearch("?rate=usdc&term=30&step=ticket", { step: null }), "?rate=usdc&term=30");
eq(
  "step rate is the default and is not written",
  patchTradeSearch("?rate=usdc&step=amount", { step: "rate" }),
  "?rate=usdc",
);
eq("an invalid rate is removed, not written", patchTradeSearch("?rate=usdc", { rate: "US DC" }), "");
eq("an invalid term is removed, not written", patchTradeSearch("?term=30", { term: 0 }), "");
eq("a fractional term is removed", patchTradeSearch("?term=30", { term: 0.5 }), "");
eq(
  "everything removed",
  patchTradeSearch("?rate=usdc&term=30&step=ticket", { rate: null, term: null, step: null }),
  "",
);
eq("rate is written lowercase", patchTradeSearch("", { rate: "USDT" }), "?rate=usdt");
const sneaky = { rate: "usdc", side: 1, amount: "100", scenario: "5.6", acknowledged: true } as TradeUrlPatch;
eq(
  "side, amount, scenario and acknowledgement are never written",
  patchTradeSearch("?chain=ethereum", sneaky),
  "?chain=ethereum&rate=usdc",
);
eq("round trip", parseTradeSearch(patchTradeSearch("?src=carry", { rate: "usdc-abcdef", term: 90, step: "ticket" })), {
  rate: "usdc-abcdef",
  term: 90,
  step: "ticket",
  src: "carry",
});
eq(
  "round trip: amount",
  parseTradeSearch(patchTradeSearch("", { rate: "usdc", term: 30, step: "amount" })).step,
  "amount",
);
eq(
  "an internal id is rewritten in its URL spelling",
  patchTradeSearch("?step=ticket", { step: "ticket" }),
  "?step=review",
);
for (const [step, name] of [
  ["direction", "side"],
  ["period", "term"],
  ["amount", "amount"],
  ["ticket", "review"],
] as const)
  eq(`writes ${step} as ${name}`, patchTradeSearch("", { step }), `?step=${name}`);
// §10.2: `level` and `target` are never written, whatever is passed (a stale caller, an old step id).
for (const old of ["level", "target"])
  eq(
    `never writes ${old}`,
    patchTradeSearch("?rate=usdc&step=amount", { step: old as TradeUrlPatch["step"] }),
    "?rate=usdc",
  );
eq(
  "an old step in the bar is rewritten on the next write",
  patchTradeSearch("?rate=usdc&term=30&step=target", { step: parseTradeSearch("?step=target").step }),
  "?rate=usdc&term=30&step=amount",
);
for (const step of TRADE_STEPS) {
  const written = patchTradeSearch("", { step });
  eq(`writing ${step} never spells level or target`, /step=(level|target)\b/.test(written), false);
}
eq("done screen: ?rate&term", patchTradeSearch("?rate=usdc&term=30&step=ticket", { step: null }), "?rate=usdc&term=30");

// ── Step clamping ──
const none: StepCompletion = { rate: false, side: false, term: false, amount: false };
const picked: StepCompletion = { rate: true, side: false, term: true, amount: false };
const sided: StepCompletion = { rate: true, side: true, term: true, amount: false };
const all: StepCompletion = { rate: true, side: true, term: true, amount: true };
const termless: StepCompletion = { rate: true, side: true, term: false, amount: true };
eq("first incomplete: nothing", firstIncompleteStep(none), "rate");
eq("first incomplete: rate and term", firstIncompleteStep(picked), "direction");
eq("first incomplete: side", firstIncompleteStep(sided), "amount");
eq("first incomplete: all", firstIncompleteStep(all), "ticket");
eq("first incomplete: side without rate", firstIncompleteStep({ ...all, rate: false }), "rate");
eq("first incomplete: a closed term", firstIncompleteStep(termless), "period");
eq("no request: first step", clampStep(undefined, all), "rate");
eq("ticket with nothing chosen", clampStep("ticket", none), "rate");
eq("ticket with no side", clampStep("ticket", picked), "direction");
eq("ticket with no amount", clampStep("ticket", sided), "amount");
eq("ticket with everything", clampStep("ticket", all), "ticket");
eq("ticket with a closed term", clampStep("ticket", termless), "period");
eq("amount with no side", clampStep("amount", picked), "direction");
eq("period with no side", clampStep("period", picked), "direction");
eq("period once the side is chosen", clampStep("period", sided), "period");
eq("amount with rate, side and term", clampStep("amount", sided), "amount");
eq("amount with a closed term", clampStep("amount", termless), "period");
// A link from before (?step=level or ?step=target) lands on Amount once rate, side and term are known, else on the
// first unanswered step.
eq("legacy link with everything chosen", clampStep(parseTradeSearch("?step=level").step, sided), "amount");
eq("legacy link with no side", clampStep(parseTradeSearch("?step=target").step, picked), "direction");
eq("legacy link with an amount too", clampStep(parseTradeSearch("?step=target").step, all), "amount");
eq("going back is always allowed", clampStep("rate", all), "rate");
eq("direction once rate is chosen", clampStep("direction", sided), "direction");
eq("direction with a closed term", clampStep("direction", termless), "direction");
eq("amount when it is the first incomplete", clampStep("amount", sided), "amount");

// ── Draft validation ──
eq("valid draft", parseDraft('{"rate":"usdc","term":30,"side":1,"amount":"100.5"}'), {
  rate: "usdc",
  term: 30,
  side: 1,
  amount: "100.5",
});
eq("rate and term only", parseDraft({ rate: "usdt", term: 60 }), { rate: "usdt", term: 60 });
eq("side 0 is kept (not a missing value)", parseDraft({ rate: "usdc", term: 30, side: 0 })?.side, 0);
eq("amount 0 is kept as typed", parseDraft({ rate: "usdc", term: 30, amount: "0" })?.amount, "0");
eq("mid-typing amount", parseDraft({ rate: "usdc", term: 30, amount: "12." })?.amount, "12.");
eq("malformed JSON", parseDraft("{rate:"), undefined);
eq("JSON null", parseDraft("null"), undefined);
eq("an array", parseDraft("[1,2]"), undefined);
eq("a number", parseDraft("42"), undefined);
eq("missing term", parseDraft({ rate: "usdc" }), undefined);
eq("term as a string", parseDraft({ rate: "usdc", term: "30" }), undefined);
eq("bad rate", parseDraft({ rate: "<b>", term: 30 }), undefined);
eq("bad side dropped alone", parseDraft({ rate: "usdc", term: 30, side: 2, amount: "5" }), {
  rate: "usdc",
  term: 30,
  amount: "5",
});
eq("side as a string dropped", parseDraft({ rate: "usdc", term: 30, side: "1" }), { rate: "usdc", term: 30 });
for (const amount of ["-5", "1e3", "1,000", "", " 5", "5 USDC", 100]) {
  eq(`bad amount ${JSON.stringify(amount)} dropped`, parseDraft({ rate: "usdc", term: 30, amount }), {
    rate: "usdc",
    term: 30,
  });
}
eq("extra fields are not carried", Object.keys(parseDraft({ rate: "usdc", term: 30, acknowledged: true }) ?? {}), [
  "rate",
  "term",
]);

// ── Draft storage ──
const memory = (): DraftStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
  };
};
const throwing: DraftStorage = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
};

const store = memory();
eq("empty storage", readDraft(store), undefined);
eq("write", writeDraft(store, { rate: "usdc", term: 30, side: 0, amount: "250" }), true);
eq("key", [...store.data.keys()], [DRAFT_KEY]);
eq("read back", readDraft(store), { rate: "usdc", term: 30, side: 0, amount: "250" });
const extra = { rate: "usdc", term: 30, side: 1, amount: "5", acknowledged: true, scenario: "5.6" } as Parameters<
  typeof writeDraft
>[1];
writeDraft(store, extra);
eq("only the four fields are stored", Object.keys(JSON.parse(store.data.get(DRAFT_KEY) ?? "{}")), [
  "rate",
  "term",
  "side",
  "amount",
]);
eq("a draft that would not read back is not stored", writeDraft(store, { rate: "", term: 30 }), false);
eq("…and the previous draft is untouched", readDraft(store)?.amount, "5");
writeDraft(store, { rate: "usdc", term: 30, side: 1 });
eq("clearing the amount (TradeDone)", readDraft(store), { rate: "usdc", term: 30, side: 1 });
store.data.set(DRAFT_KEY, "not json");
eq("garbage in storage", readDraft(store), undefined);

eq("no storage: read", readDraft(undefined), undefined);
eq("no storage: write", writeDraft(null, { rate: "usdc", term: 30 }), false);
doesNotThrow("throwing storage: read", () => readDraft(throwing));
eq("throwing storage: read gives nothing", readDraft(throwing), undefined);
doesNotThrow("throwing storage: write", () => writeDraft(throwing, { rate: "usdc", term: 30 }));
eq("throwing storage: write reports failure", writeDraft(throwing, { rate: "usdc", term: 30 }), false);

// sessionStorage itself: absent on the server, and its getter throws when site data is blocked.
eq("server: no sessionStorage", sessionDraftStorage(), undefined);
const g = globalThis as { window?: unknown };
g.window = {
  get sessionStorage() {
    throw new Error("SecurityError: The operation is insecure.");
  },
};
doesNotThrow("blocked sessionStorage getter", () => sessionDraftStorage());
eq("blocked sessionStorage: undefined", sessionDraftStorage(), undefined);
const browserStore = memory();
g.window = { sessionStorage: browserStore };
eq("browser: the session store", sessionDraftStorage() === browserStore, true);
delete g.window;

// ── Restoring side and amount ──
const draft = { rate: "usdc", term: 30, side: 1 as const, amount: "100" };
eq("same rate and term", restorableFromDraft(draft, "usdc", 30), { side: 1, amount: "100" });
eq("rate slug case does not matter", restorableFromDraft(draft, "USDC", 30), { side: 1, amount: "100" });
eq("other term", restorableFromDraft(draft, "usdc", 60), {});
eq("other rate", restorableFromDraft(draft, "usdt", 30), {});
eq("no draft", restorableFromDraft(undefined, "usdc", 30), {});
eq("rate unknown", restorableFromDraft(draft, undefined, 30), {});
eq("side 0 restores", restorableFromDraft({ rate: "usdc", term: 30, side: 0 }, "usdc", 30), { side: 0 });

// ── The submit lock rides in the draft, so leaving /get-started or reloading cannot re-offer a pending order ──
const MARKET = `0x${"97".repeat(32)}`;
const TX = `0x${"ab".repeat(32)}` as const;
const lock = { kind: "unconfirmed" as const, marketId: MARKET, amount: "100", txHash: TX };
const locked = { ...draft, lock };
eq("lock: parsed", parseDraft(JSON.stringify(locked))?.lock, lock);
eq(
  "lock: queued without a hash",
  parseDraft({ ...draft, lock: { kind: "queued", marketId: MARKET, amount: "100" } })?.lock,
  {
    kind: "queued",
    marketId: MARKET,
    amount: "100",
  },
);
eq("lock: a bad hash is dropped alone", parseDraft({ ...draft, lock: { ...lock, txHash: "0x12" } })?.lock, {
  kind: "unconfirmed",
  marketId: MARKET,
  amount: "100",
});
for (const [what, bad] of [
  ["unknown kind", { ...lock, kind: "done" }],
  ["short market id", { ...lock, marketId: "0x97" }],
  ["bad amount", { ...lock, amount: "1e3" }],
  ["not an object", "unconfirmed"],
  ["an array", [lock]],
] as const) {
  const parsed = parseDraft({ ...draft, lock: bad });
  eq(`lock: ${what} is dropped`, parsed?.lock, undefined);
  eq(`lock: ${what} keeps the rest`, parsed?.amount, "100");
}
const lockStore = memory();
eq("lock: written", writeDraft(lockStore, locked), true);
eq("lock: read back", readDraft(lockStore)?.lock, lock);
eq("lock: restored with its amount", restorableFromDraft(locked, "usdc", 30), { side: 1, amount: "100", lock });
eq("lock: not for another term", restorableFromDraft(locked, "usdc", 60), {});
eq("lock: not for another amount", restorableFromDraft({ ...locked, amount: "250" }, "usdc", 30), {
  side: 1,
  amount: "250",
});
eq("lock: not without an amount", restorableFromDraft({ ...locked, amount: undefined }, "usdc", 30), { side: 1 });

// ── A submit's progress goes straight to the stored draft, so an outcome after the page unmounted still lands ──
const sendingLock = { kind: "sending" as const, marketId: MARKET, amount: "100" };
eq("sending: parsed", parseDraft({ ...draft, lock: sendingLock })?.lock, sendingLock);
eq("sending: restored with its amount", restorableFromDraft({ ...draft, lock: sendingLock }, "usdc", 30), {
  side: 1,
  amount: "100",
  lock: sendingLock,
});
const sent = { rate: "usdc", term: 30, marketId: MARKET, amount: "100" };
const submitStore = memory();
writeDraft(submitStore, draft);
eq("submit: locked as it is sent", settleDraftSubmit(submitStore, sent, sendingLock), true);
eq("submit: the draft holds the sending lock", readDraft(submitStore)?.lock, sendingLock);
const queuedLock = { kind: "queued" as const, marketId: MARKET, amount: "100" };
eq("submit: queued replaces it", settleDraftSubmit(submitStore, sent, queuedLock), true);
eq("submit: the draft holds the queued lock", readDraft(submitStore)?.lock, queuedLock);
settleDraftSubmit(submitStore, sent, sendingLock);
eq("submit: a failure frees the order", settleDraftSubmit(submitStore, sent, null), true);
eq("submit: …keeping the amount", readDraft(submitStore), draft);
settleDraftSubmit(submitStore, sent, sendingLock);
eq("submit: a fill", settleDraftSubmit(submitStore, sent, null, true), true);
eq("submit: …leaves no amount and no lock", readDraft(submitStore), { rate: "usdc", term: 30, side: 1 });
eq("submit: …and nothing to restore but the side", restorableFromDraft(readDraft(submitStore), "usdc", 30), {
  side: 1,
});
// Never onto a trade the user has moved on to.
for (const [what, stored] of [
  ["another amount", { ...draft, amount: "250" }],
  ["another term", { ...draft, term: 60 }],
  ["another rate", { ...draft, rate: "usdt" }],
  ["no amount", { rate: "usdc", term: 30, side: 1 as const }],
  ["another market's lock", { ...draft, lock: { ...queuedLock, marketId: `0x${"12".repeat(32)}` } }],
] as const) {
  const store = memory();
  writeDraft(store, stored);
  const before = store.data.get(DRAFT_KEY);
  eq(`submit: not onto ${what}`, settleDraftSubmit(store, sent, null, true), false);
  eq(`submit: ${what} untouched`, store.data.get(DRAFT_KEY), before);
}
eq("submit: no draft", settleDraftSubmit(memory(), sent, sendingLock), false);
eq("submit: no storage", settleDraftSubmit(undefined, sent, sendingLock), false);
doesNotThrow("submit: throwing storage", () => settleDraftSubmit(throwing, sent, sendingLock));

// ── The what-if average rides in the draft under its old key, `target`, so a draft from before (and a reload)
// restores it into the Amount step's calculator ──
const T = "61000000000000000"; // 6.10%
eq("target: parsed", parseDraft({ ...draft, target: T })?.target, T);
eq("target: zero is a rate, not a missing value", parseDraft({ ...draft, target: "0" })?.target, "0");
eq("target: negative kept", parseDraft({ ...draft, target: "-5000000000000000" })?.target, "-5000000000000000");
for (const [what, bad] of [
  ["a number", 61000000000000000],
  ["a decimal", "6.1"],
  ["leading zeros", "061"],
  ["minus zero", "-0"],
  ["exponent", "6e16"],
  ["too long", "1".repeat(31)],
  ["empty", ""],
] as const) {
  const parsed = parseDraft({ ...draft, target: bad });
  eq(`target: ${what} is dropped`, parsed?.target, undefined);
  eq(`target: ${what} keeps the rest`, parsed?.amount, "100");
}
const targetStore = memory();
eq("target: written", writeDraft(targetStore, { ...draft, target: T }), true);
eq("target: read back", readDraft(targetStore)?.target, T);
eq("target: restored with its side", restorableFromDraft({ ...draft, target: T }, "usdc", 30), {
  side: 1,
  amount: "100",
  target: T,
});
eq("target: not without a side", restorableFromDraft({ rate: "usdc", term: 30, target: T }, "usdc", 30), {});
eq("target: not for another term", restorableFromDraft({ ...draft, target: T }, "usdc", 60), {});
// A draft written by the old flow (target set on step 4, no amount yet) parses and restores with its side.
const oldDraft = JSON.stringify({ rate: "usdc", term: 30, side: 0, target: T });
eq("old draft: parses", parseDraft(oldDraft), { rate: "usdc", term: 30, side: 0, target: T });
eq("old draft: restores the what-if with its side", restorableFromDraft(parseDraft(oldDraft), "usdc", 30), {
  side: 0,
  target: T,
});

// ── The flow's path: history writes and popstate act only on it ──
eq("path constant", GET_STARTED_PATH, "/get-started");
for (const [what, pathname, want] of [
  ["the page", "/get-started", true],
  ["a trailing slash", "/get-started/", true],
  ["the old route", "/trade", false],
  ["a longer segment", "/get-started-x", false],
  ["a sub-path", "/get-started/rate", false],
  ["two trailing slashes", "/get-started//", false],
  ["another case", "/Get-Started", false],
  ["no leading slash", "get-started", false],
  ["the root", "/", false],
  ["empty", "", false],
  ["Portfolio", "/portfolio", false],
] as const) {
  eq(`isGetStartedPath: ${what}`, isGetStartedPath(pathname), want);
}

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("All urlState tests passed");
