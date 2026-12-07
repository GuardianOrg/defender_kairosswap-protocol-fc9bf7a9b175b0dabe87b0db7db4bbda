/** Run: pnpm test:trade */
import {
  PROMPT_KEY_PREFIX,
  PROMPT_SESSION_KEY,
  type PromptInput,
  type PromptStorage,
  isPromptQuietPath,
  markPrompted,
  promptVerdict,
  promptedFor,
  shownThisSession,
} from "./getStartedPrompt";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

// ---- quiet paths ----
for (const path of ["/get-started", "/get-started/", "/get-started?step=rate", "/get-started#x", "/leaderboard"]) {
  eq(`quiet: ${path}`, isPromptQuietPath(path), true);
}
eq("quiet: /leaderboard/x", isPromptQuietPath("/leaderboard/x"), true);
for (const path of ["/get-started-x", "/markets", "/", "/leaderboards", "/portfolio?x=/get-started"]) {
  eq(`not quiet: ${path}`, isPromptQuietPath(path), false);
}

// ---- the verdict, one row per branch ----
const base: PromptInput = {
  path: "/",
  safe: false,
  ready: true,
  seen: false,
  openBets: 0,
  history: 0,
  sinceReadyMs: 800,
  busy: false,
};
const v = (over: Partial<PromptInput>) => promptVerdict({ ...base, ...over });

eq("show", v({}), "show");
eq("quiet path /get-started?step=rate", v({ path: "/get-started?step=rate" }), "skip:path");
eq("quiet path /leaderboard/x", v({ path: "/leaderboard/x" }), "skip:path");
eq("a quiet path wins over not ready", v({ path: "/get-started", ready: false }), "skip:path");
eq("/markets is not quiet", v({ path: "/markets" }), "show");
eq("safe", v({ safe: true }), "skip:safe");
eq("safe wins over not ready", v({ safe: true, ready: false }), "skip:safe");
eq("not ready waits", v({ ready: false, sinceReadyMs: 0 }), "wait");
eq("not ready waits however busy", v({ ready: false, busy: true, sinceReadyMs: 0 }), "wait");
eq("seen", v({ seen: true }), "skip:seen");
eq("seen wins over history", v({ seen: true, history: 4 }), "skip:seen");
eq(
  "openBets 1 while history loads skips at once",
  v({ openBets: 1, history: "loading", sinceReadyMs: 0 }),
  "skip:has_positions",
);
eq("openBets undefined does not wait", v({ openBets: undefined }), "show");
eq("history loading at 0 ms waits", v({ history: "loading", sinceReadyMs: 0 }), "wait");
eq("history loading at 2999 ms waits", v({ history: "loading", sinceReadyMs: 2_999 }), "wait");
eq("history loading at 3001 ms reads as newcomer", v({ history: "loading", sinceReadyMs: 3_001 }), "show");
eq("history 0", v({ history: 0 }), "show");
eq("history 1", v({ history: 1 }), "skip:has_positions");
eq("history error reads as newcomer", v({ history: "error" }), "show");
eq("busy at 2.9 s waits", v({ busy: true, sinceReadyMs: 2_900 }), "wait");
eq("busy at 3.001 s is crowded", v({ busy: true, sinceReadyMs: 3_001 }), "skip:crowded");
eq("history 1 wins over busy", v({ history: 1, busy: true, sinceReadyMs: 3_001 }), "skip:has_positions");

// ---- storage ----
const memory = (): PromptStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
};
const throwing: PromptStorage = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
};
const ADDR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

eq("promptedFor: a throwing storage counts as prompted", promptedFor(ADDR, throwing), true);
eq("shownThisSession: a throwing storage counts as shown", shownThisSession(throwing), true);
eq("promptedFor: no window (tsx) counts as prompted", promptedFor(ADDR), true);
eq("shownThisSession: no window (tsx) counts as shown", shownThisSession(), true);

const local = memory();
const session = memory();
eq("promptedFor: empty storage", promptedFor(ADDR, local), false);
eq("shownThisSession: empty storage", shownThisSession(session), false);
markPrompted(ADDR, local, session);
eq("markPrompted writes the lowercased key", [...local.data.keys()], [PROMPT_KEY_PREFIX + ADDR.toLowerCase()]);
eq("markPrompted stores an ISO time", !Number.isNaN(Date.parse(local.data.values().next().value ?? "")), true);
eq("markPrompted writes the session flag", session.data.get(PROMPT_SESSION_KEY), "1");
eq("promptedFor: after marking, any case", promptedFor(ADDR.toUpperCase().replace("0X", "0x"), local), true);
eq("promptedFor: another wallet", promptedFor("0x" + "ab".repeat(20), local), false);
eq("shownThisSession: after marking", shownThisSession(session), true);

let threw = false;
try {
  markPrompted(ADDR, throwing, throwing);
  markPrompted(ADDR);
} catch {
  threw = true;
}
eq("markPrompted swallows storage errors", threw, false);
const halfSession = memory();
markPrompted(ADDR, throwing, halfSession);
eq(
  "markPrompted still writes the session flag when localStorage throws",
  halfSession.data.get(PROMPT_SESSION_KEY),
  "1",
);

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("all getStartedPrompt tests passed");
