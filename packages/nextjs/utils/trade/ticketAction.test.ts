/**
 * Run: pnpm test:trade
 */
import { type AmountFault, type TicketState, continueAction, ticketAction } from "./ticketAction";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = got === want;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

/** Every gate passed: the button opens the position (rule 14). */
const READY: TicketState = {
  oracleInvalid: false,
  hasAmount: true,
  amountFault: null,
  solveFailed: false,
  quoteIsFresh: true,
  notionalSolveSettling: false,
  totalRequiredSettling: false,
  totalSolvePending: false,
  slippageQuoteMissing: false,
  awaitingTotalSeed: false,
  insufficientBalance: false,
  noEth: false,
  acknowledged: true,
  isAllowanceLoaded: true,
  isApproving: false,
  needsApproval: false,
  isBuying: false,
  submitLock: null,
  canSubmit: true,
  symbol: "USDC",
  side: 0,
  amountText: "100.00",
};

/** The change that makes each rule's condition hold. Rule 14 is READY itself. */
const TRIGGER: Record<number, Partial<TicketState>> = {
  1: { oracleInvalid: true },
  2: { hasAmount: false },
  3: { amountFault: "tooSmall" },
  4: { solveFailed: true },
  5: { quoteIsFresh: false },
  6: { insufficientBalance: true },
  7: { noEth: true },
  8: { acknowledged: false },
  9: { isAllowanceLoaded: false },
  10: { isApproving: true },
  11: { needsApproval: true },
  12: { isBuying: true },
  13: { submitLock: "queued" },
  15: { canSubmit: false },
};
const RULES = Object.keys(TRIGGER).map(Number);
/**
 * Precedence, first to last: §4 order, except that the wallet actions in flight (10, 12) and then the submit lock (13)
 * come first. Rule 14 is READY itself, so it has no place here; rule 15 is what is left when canSubmit is false.
 */
const ORDER = [10, 12, 13, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 15];
eq("ORDER lists every rule once", [...ORDER].sort((a, b) => a - b).join(","), RULES.join(","));
const before = (a: number, b: number) => ORDER.indexOf(a) < ORDER.indexOf(b);

const LABEL: Record<number, string> = {
  1: "Pricing paused for this term",
  2: "Enter an amount",
  3: "Amount too small",
  4: "Use the closest amount above",
  5: "Getting your quote…",
  6: "Not enough USDC",
  7: "Add ETH for the network fee",
  8: "Tick the box to continue",
  9: "Checking approval…",
  10: "Approve in your wallet…",
  11: "Allow USDC",
  12: "Opening your position…",
  13: "Sent to your Safe",
  14: "Open Up position · 100.00 USDC",
  15: "Getting your quote…",
};
const ENABLED = new Set([11, 14]);
const BUSY = new Set([5, 9, 10, 12]);
const APPROVE_HELPER = "Step 1 of 2 · Lets Kairos move USDC from your wallet. You do this once per token.";
const BUY_HELPER = "Step 2 of 2 · Opens the position. Your wallet also pays a small Ethereum network fee in ETH.";

/** Rule 5's six conditions, one at a time. */
function quotingConditions(): Partial<TicketState>[] {
  return [
    { quoteIsFresh: false },
    { notionalSolveSettling: true },
    { totalRequiredSettling: true },
    { totalSolvePending: true },
    { slippageQuoteMissing: true },
    { awaitingTotalSeed: true },
  ];
}

// ── Each rule on its own ──
const check = (rule: number, state: TicketState, name = `rule ${rule}`) => {
  const a = ticketAction(state);
  eq(`${name}: rule`, a.rule, rule);
  eq(`${name}: label`, a.label, LABEL[rule]);
  eq(`${name}: enabled`, a.enabled, ENABLED.has(rule));
  eq(`${name}: busy`, a.busy, BUSY.has(rule));
  eq(`${name}: action`, a.action, rule === 11 ? "approve" : rule === 14 ? "submit" : null);
  eq(`${name}: helper`, a.helper, rule === 11 ? APPROVE_HELPER : rule === 12 || rule === 14 ? BUY_HELPER : null);
};
check(14, READY);
for (const rule of RULES) check(rule, { ...READY, ...TRIGGER[rule] });

// ── Precedence: every pair, the earlier rule takes priority ──
for (const a of RULES) {
  for (const b of RULES) {
    if (a === b || !before(a, b)) continue;
    eq(`rule ${a} beats rule ${b}`, ticketAction({ ...READY, ...TRIGGER[b], ...TRIGGER[a] }).rule, a);
  }
}
// ── …and with every later condition holding at once ──
for (const rule of RULES) {
  const later = RULES.filter(r => before(rule, r)).reduce<Partial<TicketState>>(
    (s, r) => ({ ...s, ...TRIGGER[r] }),
    {},
  );
  eq(`rule ${rule} beats all later rules together`, ticketAction({ ...READY, ...later, ...TRIGGER[rule] }).rule, rule);
}

// ── A wallet action in flight keeps its label through every quote, balance, gas and acknowledgement change ──
// (The quote re-solves on new blocks while the wallet is open or the buy is mining, and the balance poll can read the
// post-trade balance before the receipt lands; neither may relabel a pending transaction.)
const midFlight: Partial<TicketState>[] = [
  { oracleInvalid: true },
  { hasAmount: false },
  { amountFault: "full" },
  { solveFailed: true },
  ...quotingConditions(),
  { insufficientBalance: true },
  { noEth: true },
  { acknowledged: false },
  { isAllowanceLoaded: false },
  { canSubmit: false },
];
for (const change of midFlight) {
  const what = Object.keys(change).join("+");
  check(12, { ...READY, isBuying: true, ...change }, `isBuying holds over ${what}`);
  check(10, { ...READY, isApproving: true, needsApproval: true, ...change }, `isApproving holds over ${what}`);
}

// ── The submit lock: one label per kind, and it holds through every later change until the order changes ──
// (A buy that did go through spends the balance and its quote re-solves, and the box is cleared when the lock is set;
// none of that may put "Open … position" back on a submit that may already have opened it.)
eq("rule 13 queued", ticketAction({ ...READY, submitLock: "queued" }).label, "Sent to your Safe");
eq("rule 13 unconfirmed", ticketAction({ ...READY, submitLock: "unconfirmed" }).label, "Check Portfolio first");
eq("rule 13 sending (restored)", ticketAction({ ...READY, submitLock: "sending" }).label, "Check Portfolio first");
// The submit in flight on this very mount holds its own `sending` lock: the button still says it is opening.
eq("sending lock while buying: rule", ticketAction({ ...READY, isBuying: true, submitLock: "sending" }).rule, 12);
for (const lock of ["sending", "queued", "unconfirmed"] as const) {
  for (const change of [...midFlight, { needsApproval: true }]) {
    const a = ticketAction({ ...READY, submitLock: lock, ...change });
    const what = Object.keys(change).join("+");
    eq(`${lock} lock holds over ${what}: rule`, a.rule, 13);
    eq(`${lock} lock holds over ${what}: disabled`, a.enabled, false);
    eq(`${lock} lock holds over ${what}: no action`, a.action, null);
    eq(`${lock} lock holds over ${what}: no helper`, a.helper, null);
  }
}

// ── Rule 3: one label per fault ──
const faults: [AmountFault, string][] = [
  ["tooSmall", "Amount too small"],
  ["tooLarge", "More than this term can take"],
  ["full", "This term is full"],
];
for (const [fault, label] of faults) eq(`rule 3 ${fault}`, ticketAction({ ...READY, amountFault: fault }).label, label);

// ── Rule 5: each of its six conditions ──
for (const q of quotingConditions()) check(5, { ...READY, ...q }, `rule 5 via ${Object.keys(q)[0]}`);

// ── Wording follows the side, token and amount ──
eq(
  "rule 14 Down in USDT",
  ticketAction({ ...READY, side: 1, symbol: "USDT", amountText: "2,500.00" }).label,
  "Open Down position · 2,500.00 USDT",
);
eq(
  "rule 6 names the token",
  ticketAction({ ...READY, symbol: "USDT", insufficientBalance: true }).label,
  "Not enough USDT",
);
eq("rule 11 names the token", ticketAction({ ...READY, symbol: "USDT", needsApproval: true }).label, "Allow USDT");

// ── Only 11 and 14 are ever pressable, across every single-rule state ──
for (const rule of RULES) {
  const a = ticketAction({ ...READY, ...TRIGGER[rule] });
  eq(`rule ${rule}: enabled iff it has an action`, a.enabled, a.action !== null);
}

// ── The amount step's Continue: ticketAction's rules 1-3, same order, same labels ──
type ContinueCase = Parameters<typeof continueAction>[0];
const GO: ContinueCase = { oracleInvalid: false, hasAmount: true, boundsReady: true, amountFault: null };
const go = continueAction(GO);
eq("continue: ready", go.label, "Continue");
eq("continue: ready is enabled", go.enabled, true);
eq("continue: ready is not busy", go.busy, false);
const CONTINUE_TRIGGER: [string, Partial<ContinueCase>, number | null][] = [
  ["oracle paused", { oracleInvalid: true }, 1],
  ["no amount", { hasAmount: false }, 2],
  ["bounds unread", { boundsReady: false }, null],
  ["too small", { amountFault: "tooSmall" }, 3],
];
for (const [name, change, rule] of CONTINUE_TRIGGER) {
  const c = continueAction({ ...GO, ...change });
  eq(`continue: ${name} is disabled`, c.enabled, false);
  eq(`continue: ${name} busy`, c.busy, rule === null);
  if (rule !== null) {
    eq(`continue: ${name} reads as ticketAction rule ${rule}`, c.label, LABEL[rule]);
    eq(`continue: ${name} = ticketAction's label`, c.label, ticketAction({ ...READY, ...TRIGGER[rule] }).label);
  } else {
    eq("continue: bounds unread", c.label, "Checking limits…");
  }
}
// Precedence: each earlier case wins over every later one at once (ticketAction's order, the bounds read before rule 3).
for (let i = 0; i < CONTINUE_TRIGGER.length; i++) {
  const later = CONTINUE_TRIGGER.slice(i + 1).reduce<Partial<ContinueCase>>((s, [, c]) => ({ ...s, ...c }), {});
  const [name, change] = CONTINUE_TRIGGER[i];
  eq(
    `continue: ${name} beats all later cases`,
    continueAction({ ...GO, ...later, ...change }).label,
    continueAction({ ...GO, ...change }).label,
  );
}
for (const [fault, label] of faults) {
  eq(`continue: ${fault}`, continueAction({ ...GO, amountFault: fault }).label, label);
}

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("All ticketAction tests passed");
