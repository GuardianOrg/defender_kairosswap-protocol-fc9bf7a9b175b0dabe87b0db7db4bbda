/**
 * Run: pnpm test:trade (or tsx components/trade/glass/glassMath.test.ts)
 *
 * The glass's pure maths (tasks/plan-get-started.md §3.4–§3.8, WP-A): geometry from the logo's ratio, the lower
 * bulb's scale, the term in the top bulb, label placement at 360, 390 and 1440, the line split, the outcome rows, the worked
 * example (against the exact WADs), the what-if's result (§10.3), today's clause, the model per step and the lock playing
 * once.
 */
import {
  GLASS_SIZES,
  type GlassDomain,
  LABEL_PRIORITY,
  MIN_TERM_DEPTH,
  TERM_TICK_PITCH,
  buildGlassModel,
  captionParts,
  compactMeta,
  compactRows,
  domainFromSummary,
  geometry,
  glassSizeFor,
  labelGap,
  lockPlay,
  markPlayed,
  outcomeRows,
  outlinePoints,
  placeLabels,
  rateToY,
  resolveLabels,
  retargetModel,
  rowBarLength,
  rowLayout,
  sandSurface,
  sandY,
  scaleTicks,
  sliderRange,
  snapTarget,
  splitLines,
  stepTarget,
  targetValueText,
  termDepth,
  termTicks,
  todayClause,
  todayClauseParts,
  todayRateText,
  wallAt,
  whatIfResult,
  whatIfValueText,
  workedExample,
  yToRate,
} from "./glassMath";
import type { GlassInput, GlassLock, GlassModel, GlassSize, GlassStep, PreviewReport } from "./types";
import { UNKNOWN_RATE_OWNER, money } from "~~/components/trade/labels";
import { LEVEL_STEP_WAD } from "~~/components/trade/levelMath";
import {
  POINT_WAD,
  type PayoffQuote,
  type Side,
  WAD,
  YEAR,
  payoffAtAverage,
  pnlForDisplay,
  previewQuote,
  summarize,
  thresholdForDisplay,
} from "~~/utils/trade/payoff";

let failures = 0;
const ok = (name: string, cond: boolean, detail = "") => {
  if (!cond) failures++;
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${!cond && detail ? `: ${detail}` : ""}`);
};
const eq = (name: string, got: unknown, want: unknown) =>
  ok(name, got === want, `got ${String(got)}, want ${String(want)}`);

const pct = (n: number) => BigInt(Math.round(n * 100)) * 10n ** 14n;
const USDC = 10n ** 6n;

// ── Fixtures ──
// The prototype's position: 42,984 USDC for 30 days, fixed 5.56%, a 0.01% fee (break-even 5.57% Up, 5.55% Down).
const base: PayoffQuote = {
  side: 0,
  notional: 42_984n * USDC,
  termSec: 2_592_000n,
  fixedLegWad: pct(5.56),
  protocolFeeRateWad: pct(0.01),
  buyerCollateral: 99_300_000n,
  bounty: 993_000n,
  protocolFee: 353_293n,
  totalIn: 99_300_000n + 993_000n + 353_293n,
  poolBacking: 92_155_000n,
  liqIncentiveWad: pct(1),
  rateFloorWad: 0n,
};
const up: PayoffQuote = base;
const down: PayoffQuote = { ...base, side: 1 };
const today = pct(5.1);
const fmt = { decimals: 6, symbol: "USDC" };

/** A preview-sized quote (the contract's own sizing) at any notional, for the identity sweep. */
const sized = (side: Side, notionalUsd: bigint, ownBase = 5.5) =>
  previewQuote({
    side,
    notional: notionalUsd * USDC,
    termSec: 2_592_000n,
    ownBaseWad: pct(ownBase),
    twinBaseWad: null,
    utilFeeWad: pct(0.04),
    riskPremiumWad: pct(0.02),
    protocolFeeRateWad: pct(0.01),
    leverageWad: 2n * WAD,
    liqIncentiveWad: pct(1),
    rateFloorWad: 0n,
  })!;

// ── Geometry (§3.4) ──
const LOGO: [number, number][] = [
  [30, 15],
  [70, 15],
  [50, 50],
  [70, 85],
  [30, 85],
  [50, 50],
];
for (const size of Object.keys(GLASS_SIZES) as GlassSize[]) {
  const g = geometry(size, 330);
  ok(`${size}: half-width is 20/70 of the height`, Math.abs(g.hw / g.h - 20 / 70) < 1e-12);
  eq(`${size}: neck at mid-height`, g.neck, g.top + g.h / 2);
  eq(`${size}: floor at the bottom bar`, g.floor, g.top + g.h);
  // The logo's outline, scaled by h/70 about its own neck point (50, 50), lands on the glass's points.
  const k = g.h / 70;
  const pts = outlinePoints(g);
  const same = LOGO.every(
    ([x, y], i) =>
      Math.abs((x - 50) * k + g.cx - pts[i][0]) < 1e-9 && Math.abs((y - 50) * k + g.neck - pts[i][1]) < 1e-9,
  );
  ok(`${size}: outline is the logo's, scaled`, same);
  eq(`${size}: wall is zero at the neck`, wallAt(g, g.neck), 0);
  ok(`${size}: wall is the half-width at the bars`, Math.abs(wallAt(g, g.floor) - g.hw) < 1e-9);
  ok(`${size}: no label text under 10 px is implied (phone gaps)`, g.minGap >= (g.phone ? 18 : 26));
}
eq(
  "desktop: one geometry (h 400, cx 142, top 20)",
  JSON.stringify([geometry("desktop", 556).h, geometry("desktop", 556).cx]),
  "[400,142]",
);
eq("rows at 390 keeps cx 96", geometry("rows", 328).cx, 96);
eq("rows at 360 moves cx to 90", geometry("rows", 298).cx, 90);
eq("rows at 360 narrows the bars", geometry("rows", 298).rowBarMax, 16);
eq("stamp is 132 wide whatever the container", geometry("stamp", 330).W, 132);
// Under 380 px (a container under 320) the strip, side and sealed glasses are shorter; 390 keeps the presets (build r2).
eq("strip at 390 keeps its height", geometry("strip", 330).H, GLASS_SIZES.strip.height);
ok("strip under 380 is shorter", geometry("strip", 300).H < GLASS_SIZES.strip.height);
ok("side under 380 is shorter", geometry("side", 300).H < GLASS_SIZES.side.height);
ok("sealed under 380 is shorter", geometry("sealed", 300).H < GLASS_SIZES.sealed.height);
eq("rows under 380 keeps its height", geometry("rows", 300).H, GLASS_SIZES.rows.height);
for (const size of ["strip", "side", "sealed"] as GlassSize[]) {
  const g = geometry(size, 300);
  ok(`${size} under 380: half-width is still 20/70 of the height`, Math.abs(g.hw / g.h - 20 / 70) < 1e-12);
  ok(`${size} under 380: the floor bar sits inside the SVG`, g.floor + g.barStroke / 2 <= g.H);
}
eq("slot size: amount on a phone", glassSizeFor("amount", true), "rows");
eq("slot size: locked on a phone", glassSizeFor("locked", true), "stamp");
eq("slot size: tablet takes desktop", glassSizeFor("amount", false), "desktop");
// §10.2: five steps, so no step-4 preset is left.
eq("presets: no target preset", Object.keys(GLASS_SIZES).includes("target"), false);

// ── Scale: monotonic, never flipped (§3.5) ──
{
  const s = summarize(up);
  const sd = summarize(down);
  const g = geometry("desktop", 556);
  for (const [name, d] of [
    ["Up", domainFromSummary(s, 0, 0n)],
    ["Down", domainFromSummary(sd, 1, 0n)],
  ] as const) {
    ok(`${name}: lo below hi`, d.loWad < d.hiWad);
    eq(`${name}: lo sits on the floor`, rateToY(g, d, d.loWad), g.floor);
    eq(`${name}: hi sits at the neck`, rateToY(g, d, d.hiWad), g.neck);
    let prev = Infinity;
    let mono = true;
    for (let r = d.loWad; r <= d.hiWad; r += POINT_WAD / 10n) {
      const y = rateToY(g, d, r);
      if (!(y < prev)) mono = false;
      prev = y;
    }
    ok(`${name}: a higher rate always sits higher`, mono);
    const back = yToRate(g, d, rateToY(g, d, today));
    ok(`${name}: yToRate inverts rateToY`, (back > today ? back - today : today - back) < 10n ** 12n);
  }
  const du = domainFromSummary(s, 0, 0n);
  eq("Up: floor is the loss edge (all lost)", du.loWad, s.lossEdgeWad);
  eq("Up: neck is the gain edge (gains capped)", du.hiWad, s.gainEdgeWad);
  const dd = domainFromSummary(sd, 1, 0n);
  eq("Down: floor is the gain edge", dd.loWad, sd.gainEdgeWad);
  eq("Down: neck is the loss edge", dd.hiWad, sd.lossEdgeWad);
  // Down cut off by Aave's 0% floor: the floor is the rate floor.
  const low: PayoffQuote = { ...down, fixedLegWad: pct(1), poolBacking: 300n * USDC };
  const sl = summarize(low);
  ok("fixture: Down's cap is out of reach", !sl.maxGainReachable);
  const dl = domainFromSummary(sl, 1, 0n);
  eq("!maxGainReachable: floor is the 0% floor", dl.loWad, 0n);
  ok("!maxGainReachable: flagged", dl.floorIsRateFloor);

  const ticks = scaleTicks(g, du);
  ok(
    "ticks: whole percents labelled on desktop",
    ticks
      .filter(t => t.label)
      .map(t => t.label)
      .join(",") === "3%,4%,5%,6%,7%",
  );
  ok(
    "ticks: halves on desktop",
    ticks.some(t => !t.major),
  );
  ok(
    "ticks: none within 8 px of the neck",
    ticks.every(t => t.y >= g.neck + 8),
  );
  const strip = scaleTicks(geometry("strip", 328), du);
  ok(
    "ticks: no halves on phones",
    strip.every(t => t.major),
  );
  // Phones label every tick, as the prototype's small cards do (7%…3%), while the 10 px labels stay apart.
  ok(
    "ticks: every percent on a phone strip at 10 px a point or more",
    strip.filter(t => t.label).length === strip.length,
  );
  // Round 4: the side card under 380 px (the short preset, about 10.5 px a point) labels every tick too.
  const shortSide = scaleTicks(geometry("side", 315), du);
  ok(
    "ticks: every percent on the short side card (315 px)",
    shortSide.length >= 4 && shortSide.every(t => t.label !== null),
    shortSide.map(t => `${t.pct}:${t.label ?? "-"}`).join(","),
  );
  const wide: GlassDomain = { loWad: pct(1), hiWad: pct(8), floorIsRateFloor: false };
  const crowded = scaleTicks(geometry("side", 300), wide);
  ok(
    "ticks: even percents only where a phone's ticks are under 10 px apart",
    crowded.some(t => !t.label) && crowded.filter(t => t.label).every(t => t.pct % 2 === 0),
  );
  for (const [size, width] of [
    ["strip", 358],
    ["side", 358],
    ["sealed", 358],
    ["strip", 300],
    ["side", 300],
    ["sealed", 300],
    ["rows", 328],
  ] as const) {
    const labelled = scaleTicks(geometry(size, width), du).filter(t => t.label);
    const gaps = labelled.slice(1).map((t, i) => labelled[i].y - t.y);
    ok(
      `ticks: ${size} at ${width}, labels at least 10 px apart`,
      gaps.every(gap => gap >= 10),
      gaps.join(","),
    );
  }
  const tg = scaleTicks(geometry("rows", 328), du);
  ok("ticks: every percent at 16 px a point or more", tg.filter(t => t.label).length === tg.length);
}

// ── Sand: the term's area (§3.4) ──
{
  for (const [days, max] of [
    [30, 90],
    [60, 90],
    [90, 90],
    [7, 30],
  ]) {
    const depth = sandSurface(days, max);
    // The top bulb is a triangle with its apex at the neck: the sand's area is depth² of the bulb's.
    ok(`term fill ${days}/${max}: area is days/maxDays`, Math.abs(depth * depth - days / max) < 1e-12);
    // The drawn depth keeps the identity above its floor (A5).
    if (depth >= MIN_TERM_DEPTH) {
      const drawn = termDepth(days / max);
      ok(
        `term depth ${days}/${max}: area is days/maxDays above the floor`,
        Math.abs(drawn * drawn - days / max) < 1e-12,
      );
    }
  }
  // A5: never shallower than 24% of the bulb, so a 1-day term's sand shows; no term, no sand.
  eq("term depth: 1/90 is floored at 0.24", termDepth(1 / 90), 0.24);
  eq("term depth: 1/3 is its square root", termDepth(1 / 3), Math.sqrt(1 / 3));
  eq("term depth: none for no term", termDepth(0), 0);
  eq("term fill: none for no term", sandSurface(0, 90), 0);
  eq("term fill: a full bulb for the longest", sandSurface(90, 90), 1);
  const g = geometry("desktop", 556);
  ok("term fill: a longer term stands higher", sandY(g, sandSurface(90, 90)) < sandY(g, sandSurface(30, 90)));
}

// ── placeLabels (§3.5) ──
{
  const opts = { minGap: 18, twoLineGap: 34, top: 6, bottom: 198, reserveOne: 12, reserveTwo: 20 };
  const items = [
    { key: "a", y: 100, lines: 1, priority: 30 },
    { key: "b", y: 101, lines: 2, priority: 60 },
    { key: "c", y: 103, lines: 1, priority: 40 },
  ];
  const { placed, dropped } = placeLabels(items, opts);
  eq("place: nothing dropped when it fits", dropped.length, 0);
  let gaps = true;
  for (let i = 1; i < placed.length; i++)
    if (placed[i].ly - placed[i - 1].ly < labelGap(placed[i - 1], placed[i], opts) - 1e-9) gaps = false;
  ok("place: every gap at least the minimum", gaps);
  // Too many for the room: the lowest priority goes first.
  const crowd = Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, y: 100 + i, lines: 1, priority: i }));
  const r = placeLabels(crowd, { ...opts, top: 90, bottom: 150 });
  ok(
    "place: drops by priority, lowest first",
    r.dropped.join(",") ===
      crowd
        .slice(0, r.dropped.length)
        .map(c => c.key)
        .join(","),
  );
  ok(
    "place: what is left fits",
    r.placed.every(p => p.ly >= 90 && p.ly <= 150),
  );
}

/** The prototype's fixtures as the flow would report them. */
const report = (q: PayoffQuote): PreviewReport => ({ quote: q, summary: summarize(q), status: "ready" });
const input = (over: Partial<GlassInput>): GlassInput => ({
  step: "rate",
  symbol: "USDC",
  rateOwner: "Aave",
  rateVenue: "Aave V3",
  chainName: "Ethereum Mainnet",
  todayWad: today,
  preview: { up: report(up), down: report(down) },
  previewQuote: null,
  quote: null,
  decimals: 6,
  termSec: 2_592_000,
  offeredTermSec: [2_592_000, 5_184_000, 7_776_000],
  endsAtSec: Date.UTC(2026, 10, 12, 14, 2, 9) / 1000,
  targetWad: null,
  status: null,
  lock: null,
  rateFloorWad: 0n,
  ...over,
});

// Labels at 360, 390 and 1440 for every step and both sides: no overlap, every gap ≥ minGap, inside the glass.
{
  const lock: GlassLock = {
    phase: "mined",
    txHash: `0x${"cd".repeat(32)}`,
    blockNumber: 21_034_118n,
    blockTimeSec: 1_791_900_129,
    txUrl: null,
    positionId: "1284",
  };
  const steps: GlassStep[] = ["intro", "rate", "side", "term", "amount", "review", "opening", "locked"];
  const widths: [string, number][] = [
    ["360", 360 - 32 - 30],
    ["390", 390 - 32 - 30],
    ["1440", 556],
  ];
  for (const side of [0, 1] as Side[]) {
    for (const step of steps) {
      const q = side === 0 ? up : down;
      const model = buildGlassModel(
        input({
          step,
          side: step === "rate" || step === "intro" ? undefined : side,
          quote: q,
          previewQuote: q,
          lock: step === "locked" ? lock : null,
        }),
      );
      for (const [w, px] of widths) {
        const size: GlassSize = w === "1440" ? "desktop" : glassSizeFor(step, true);
        // The what-if's slider lies over the amount glass (GlassCard's `sliding`), so its labels start after the grip.
        const g = geometry(size, px, { grip: step === "amount" });
        const { labels, dropped } = resolveLabels(model, g);
        const o = { minGap: g.minGap, twoLineGap: g.twoLineGap };
        let gapsOk = true;
        for (let i = 1; i < labels.length; i++) {
          if (labels[i].ly - labels[i - 1].ly < labelGap(labels[i - 1], labels[i], o) - 1e-6) gapsOk = false;
        }
        ok(`labels ${side ? "Down" : "Up"} ${step} @${w}: gaps ≥ minGap`, gapsOk);
        ok(
          `labels ${side ? "Down" : "Up"} ${step} @${w}: inside the glass`,
          labels.every(l => l.ly >= 0 && l.ly <= g.H),
        );
        // A dropped label is always the lowest priority of what was there.
        const kept = Math.min(...labels.map(l => l.priority), Infinity);
        const droppedPri = model.labels.filter(l => dropped.includes(l.key)).map(l => l.priority);
        ok(
          `labels ${side ? "Down" : "Up"} ${step} @${w}: drops by priority`,
          droppedPri.every(p => p <= kept),
        );
        // The walls always survive (their numbers have nowhere else to go on the review card).
        const must = model.labels.filter(
          l => l.priority >= LABEL_PRIORITY.wall && labels.some(x => x.key === l.key) === false,
        );
        ok(
          `labels ${side ? "Down" : "Up"} ${step} @${w}: walls kept`,
          must.every(l => g.phone && (l.key === "avgSoFar" || l.key.startsWith("intro"))),
        );
      }
    }
  }
}

// ── splitLines (§3.5) ──
{
  const s = splitLines(
    [
      { key: "today", y: 100, kind: "today" },
      { key: "whatIf", y: 104, kind: "average" },
      { key: "fixed", y: 120, kind: "other" },
    ],
    6,
  );
  eq("split: today on the left", s.today, "left");
  eq("split: the average on the right", s.whatIf, "right");
  eq("split: others full", s.fixed, "full");
  const far = splitLines(
    [
      { key: "today", y: 100, kind: "today" },
      { key: "whatIf", y: 110, kind: "average" },
    ],
    8,
  );
  eq("split: apart, both full", `${far.today},${far.whatIf}`, "full,full");
  // The Down fixture: a what-if of 5.05% and today's 5.10% on a phone glass are closer than 6 px.
  const g = geometry("sealed", 328);
  const d = domainFromSummary(summarize(down), 1, 0n);
  const gap = Math.abs(rateToY(g, d, pct(5.05)) - rateToY(g, d, today));
  ok("split: the Down fixture needs the split on phones", gap < 6);
}

// ── Outcome rows (§3.8) ──
{
  const s = summarize(up);
  const rows = outcomeRows(s, up, today, pct(6.1), 0, fmt);
  eq("rows Up: neck to floor", rows.map(r => r.key).join(","), "gainsStop,jump,whatIf,breakEven,today,fall,allLost");
  eq("rows Up: the jump is 7.00%", rows.find(r => r.key === "jump")?.rateText, "7.00%");
  eq("rows Up: the fall is 4.00%", rows.find(r => r.key === "fall")?.rateText, "4.00%");
  eq("rows Up: break-even 5.57%", rows.find(r => r.key === "breakEven")?.rateText, "5.57%");
  eq("rows Up: today's caption is never a bare today", rows.find(r => r.key === "today")?.caption, "Today's rate");
  // §10.3: the what-if's own row, never called a target.
  eq("rows Up: the what-if row's caption", rows.find(r => r.key === "whatIf")?.caption, "What if");
  ok(
    "rows Up: no caption says target",
    rows.every(r => !/\btarget\b/i.test(r.caption)),
  );
  eq("rows Up: walls read ≥ / ≤", `${rows[0].rateText.slice(0, 1)}${rows[rows.length - 1].rateText.slice(0, 1)}`, "≥≤");
  // The whole order, rounded to the cent away from the buyer (a loss never reads smaller).
  eq("rows Up: all lost is the whole order", rows[rows.length - 1].pnlText, "−$100.65");
  ok(
    "rows Up: every result is payoffAtAverage's",
    rows.every(r => r.key === "gainsStop" || r.key === "allLost" || r.pnl <= payoffAtAverage(up, r.avgWad).pnl),
  );
  ok(
    "rows Up: bars within −1..1",
    rows.every(r => r.bar >= -1 && r.bar <= 1),
  );
  ok(
    "rows Up: gains right, losses left",
    rows.every(r => Math.sign(r.bar) === Math.sign(Number(r.pnl)) || r.pnl === 0n),
  );
  eq("rows Up: phones show five", compactRows(rows).length, 5);

  const sd = summarize(down);
  const rd = outcomeRows(sd, down, today, pct(5.05), 1, fmt);
  eq("rows Down: neck to floor", rd.map(r => r.key).join(","), "allLost,jump,breakEven,today,whatIf,fall,gainsStop");
  ok(
    "rows Down: today and the target 0.05 pt apart both stay",
    rd.some(r => r.key === "today") && rd.some(r => r.key === "whatIf"),
  );

  // A jump that lands within 0.25 pt of the target is dropped; the target never is.
  const near = outcomeRows(s, up, today, pct(7), 0, fmt);
  ok("rows: a jump on the target drops", !near.some(r => r.key === "jump") && near.some(r => r.key === "whatIf"));
  const onToday = outcomeRows(s, up, today, today, 0, fmt);
  ok("rows: target on today keeps both", onToday.filter(r => r.key === "whatIf" || r.key === "today").length === 2);

  // !maxGainReachable (Down cut off by 0%): the floor row is the best case at 0.00%.
  const low: PayoffQuote = { ...down, fixedLegWad: pct(1), poolBacking: 300n * USDC };
  const sl = summarize(low);
  const rl = outcomeRows(sl, low, pct(0.8), null, 1, fmt);
  const last = rl[rl.length - 1];
  eq("rows !maxGainReachable: floor is the best case", last.key, "bestCase");
  eq("rows !maxGainReachable: at 0.00%", last.rateText, "0.00%");
  eq("rows !maxGainReachable: its result is bestCaseGain", last.pnl, sl.bestCaseGain - (sl.bestCaseGain % 10_000n));
  // bestCaseGain above the most you can lose: the bars still stay within −1..1.
  const big: PayoffQuote = { ...up, poolBacking: 400n * USDC };
  const sb = summarize(big);
  ok("fixture: best gain beats the most you can lose", sb.bestCaseGain > sb.maxLoss);
  const rb = outcomeRows(sb, big, today, pct(6.1), 0, fmt);
  ok(
    "rows bestCaseGain > maxLoss: bars within −1..1",
    rb.every(r => r.bar >= -1 && r.bar <= 1),
  );
  ok("rows bestCaseGain > maxLoss: the top bar is full", rb[0].bar > 0.999);

  // !canProfit: a fee above the cap; break-even is out of reach and left out.
  const none: PayoffQuote = { ...up, poolBacking: 300_000n };
  const sn = summarize(none);
  ok("fixture: cannot profit", !sn.canProfit);
  const rn = outcomeRows(sn, none, today, pct(6.1), 0, fmt);
  eq("rows !canProfit: the top wall is the best case", rn[0].key, "bestCase");
  ok("rows !canProfit: no break-even row", !rn.some(r => r.key === "breakEven"));
  ok(
    "rows !canProfit: nothing reads as a gain",
    rn.every(r => r.pnl <= 0n),
  );

  const g = geometry("rows", 328);
  const ys = rowLayout(g, 5);
  eq("rows layout: phones start 14 px above the neck", ys[0], g.neck - 14);
  eq("rows layout: last on the floor", ys[4], g.floor);
  eq("bars: a tiny result still shows 6 px", rowBarLength(0.001, g), 6);
  eq("bars: none for $0.00", rowBarLength(0, g), 0);
  eq("bars: the longest is half the column minus 4", rowBarLength(-1, g), 25);
  eq("bars: desktop longest 26", rowBarLength(1, geometry("desktop", 556)), 26);
}

// ── Today's clause (G13) ──
{
  const cu = todayClause(up, today, summarize(up));
  eq("clause Up: a loss", cu?.tone, "loss");
  eq("clause Up: text", cu?.text, "If it stays at today's 5.10%, you lose about 17% of your amount.");
  const cd = todayClause(down, today, summarize(down));
  eq("clause Down: a gain", cd?.tone, "gain");
  eq("clause Down: text", cd?.text, "If it stays at today's 5.10%, you make about 15% on your amount.");
  eq("clause: hidden while today loads", todayClause(up, undefined, summarize(up)), null);
  eq("clause: hidden while the preview loads", todayClause(null, today, null), null);
  eq("clause: at break-even", todayClause(up, pct(5.57), summarize(up))?.tone, "even");
  ok(
    "clause: far below says how much of the amount",
    /you lose about \d+% of your amount\.$/.test(todayClause(up, pct(3.5), summarize(up))?.text ?? ""),
  );
  ok(
    "clause: far above says how much it makes",
    /you make about \d+% on your amount\.$/.test(todayClause(up, pct(7.5), summarize(up))?.text ?? ""),
  );
  // Never "a little": a share, rounded against the buyer (a loss up, a gain down).
  {
    const su = summarize(up);
    const loss = -payoffAtAverage(up, today).pnl;
    const share = Number((loss * 10_000n) / su.maxLoss) / 100;
    eq("clause: the loss share rounds up", cu?.text.includes(`about ${Math.ceil(share)}%`), true);
  }
  // One today's rate on the screen: both sides print it the same way (floored, as the rail and glass do), while
  // each side's result is still worked at today rounded against it.
  {
    const between = pct(5.09) + 5n * 10n ** 13n; // 5.095%
    eq("clause: Up prints today floored", todayClauseParts(up, between, summarize(up))?.rateText, "5.09%");
    eq("clause: Down prints the same today", todayClauseParts(down, between, summarize(down))?.rateText, "5.09%");
    eq("clause: todayRateText is the rail's figure", todayRateText(between), "5.09%");
  }
  const parts = todayClauseParts(up, today, summarize(up));
  eq("clause parts: today's rate alone, for amber", parts?.rateText, "5.10%");
  eq("clause parts: join to the text", parts ? `${parts.lead}${parts.rateText}${parts.tail}` : "", cu?.text);
}

// ── The worked example (§3.8) ──
{
  /** notional × (target − be) × T / YEAR, from the exact WADs (Down: be − target), floored to a base unit. */
  const exact = (q: PayoffQuote, target: bigint) => {
    const be = summarize(q).breakEvenWad;
    const spread = q.side === 0 ? target - be : be - target;
    const num = q.notional * spread * q.termSec;
    const den = YEAR * WAD;
    return num >= 0n ? num / den : -((-num + den - 1n) / den);
  };
  const cent2 = 20_000n; // $0.02 at 6 decimals
  let worst = 0n;
  let checked = 0;
  for (const side of [0, 1] as Side[]) {
    for (const n of [1_000n, 42_984n, 250_000n, 2_000_000n]) {
      const q = sized(side, n);
      const s = summarize(q);
      for (let t = s.breakEvenWad - 2n * POINT_WAD; t <= s.breakEvenWad + 2n * POINT_WAD; t += POINT_WAD / 20n) {
        const lo = s.lossEdgeWad < s.gainEdgeWad ? s.lossEdgeWad : s.gainEdgeWad;
        const hi = s.lossEdgeWad < s.gainEdgeWad ? s.gainEdgeWad : s.lossEdgeWad;
        if (t <= lo || t >= hi) continue;
        const diff = exact(q, t) - payoffAtAverage(q, t).pnl;
        const abs = diff < 0n ? -diff : diff;
        if (abs > worst) worst = abs;
        checked++;
      }
    }
  }
  ok(
    `worked: formula within $0.02 of payoffAtAverage (${checked} targets, worst ${worst} base units)`,
    checked > 100 && worst <= cent2,
  );

  const w = workedExample({
    quote: up,
    summary: summarize(up),
    targetWad: pct(6.1),
    todayWad: today,
    decimals: 6,
    symbol: "USDC",
  });
  eq("worked Up: notional", w?.notionalText, "42,984 USDC");
  eq("worked Up: target", w?.rateText, "6.10%");
  eq("worked Up: break-even", w?.breakEvenText, "5.57%");
  eq("worked Up: fixed for the key line", w?.fixedText, "5.56%");
  eq("worked Up: days", w?.days, 30);
  eq("worked Up: the result is payoffAtAverage's", w?.resultText, "+$18.72");
  eq("worked Up: not capped", w?.cappedText, null);
  eq(
    "worked Up: stays line",
    w?.staysLine,
    // The rates and the fee add up to the result: 42,984 × 0.46% × 30/365 ≈ $16.25, plus $0.36 (build r2).
    "If it just stays at 5.10%, you pay 5.56% and receive 5.10%, plus the $0.36 protocol fee, so you lose about $16.61.",
  );
  const wd = workedExample({
    quote: down,
    summary: summarize(down),
    targetWad: pct(5.05),
    todayWad: today,
    decimals: 6,
    symbol: "USDC",
  });
  eq("worked Down: break-even", wd?.breakEvenText, "5.55%");
  eq("worked Down: side", wd?.side, 1);
  eq(
    "worked Down: stays line",
    wd?.staysLine,
    "If it just stays at 5.10%, you receive 5.56% and pay 5.10%, plus the $0.36 protocol fee, so you make about $15.89.",
  );
  ok("worked Down: a gain", wd?.resultText.startsWith("+$") === true);
  // Capped: a target beyond the gain wall keeps the straight-line figure beside the capped result.
  const s = summarize(up);
  const wc = workedExample({
    quote: up,
    summary: s,
    targetWad: s.gainEdgeWad + POINT_WAD,
    todayWad: today,
    decimals: 6,
    symbol: "USDC",
  });
  eq("worked capped: result is the cap", wc?.resultText, "+$90.88");
  const uncapped = Number(wc?.cappedText?.replace(/[^0-9.]/g, "") ?? "0");
  ok("worked capped: the uncapped figure is larger", uncapped > 90.88, `got ${wc?.cappedText}`);
  const wl = workedExample({
    quote: up,
    summary: s,
    targetWad: s.lossEdgeWad - POINT_WAD,
    todayWad: today,
    decimals: 6,
    symbol: "USDC",
  });
  eq("worked beyond the loss wall: all lost", wl?.resultText, "−$100.65");
  ok("worked beyond the loss wall: capped text set", wl?.cappedText !== null);
  // !canProfit: worked at today's rate.
  const none: PayoffQuote = { ...up, poolBacking: 300_000n };
  const wn = workedExample({
    quote: none,
    summary: summarize(none),
    targetWad: pct(6.1),
    todayWad: today,
    decimals: 6,
    symbol: "USDC",
  });
  eq("worked !canProfit: today's mode", wn?.mode, "today");
  eq("worked !canProfit: titled at today", wn?.title, "If it stays at today's 5.10%");
  eq("worked !canProfit: rate is today's", wn?.rateText, "5.10%");
  eq(
    "worked: nothing without a target",
    workedExample({ quote: up, summary: s, targetWad: null, todayWad: today, decimals: 6, symbol: "USDC" }),
    null,
  );
  eq("worked: titled as Details' example", w?.title, "How it's worked out");
  eq("value text Up", targetValueText(pct(6.1), 0, s.breakEvenWad), "6.10%, above break-even 5.57%");
  eq("value text Down", targetValueText(pct(5.05), 1, summarize(down).breakEvenWad), "5.05%, below break-even 5.55%");
}

// ── The model per step (§3.6) and the display target (§3.8) ──
{
  const rate = buildGlassModel(input({ step: "rate" }));
  eq("rate: live chip", rate.chip.text, "Live on Ethereum Mainnet");
  eq("rate: no fixed line yet", rate.fixedWad, undefined);
  ok(
    "rate: today's label",
    rate.labels.some(l => l.key === "today" && l.value === "5.10%"),
  );
  eq("rate: no target", rate.targetWad, null);
  eq("rate: meta", rate.meta, "USDC · Aave V3");

  const side = buildGlassModel(input({ step: "side", side: 1 }));
  eq("side: chip", side.chip.text, "Your side · Down");
  eq("side: zones tappable", side.zones?.tappable, true);
  eq("side: chosen zone full", side.zones?.down, 1);
  ok("side: fee gap", side.zones?.feeGap === true);
  ok("side: zone labels", side.labels.some(l => l.key === "zoneUp") && side.labels.some(l => l.key === "zoneDown"));
  eq("side: Up's scale (no rescale on a zone tap)", side.domain.loWad, summarize(up).lossEdgeWad);
  // Before a side is chosen, each side's own fixed rate is named when the two differ (build r2).
  {
    const lower: PayoffQuote = { ...down, fixedLegWad: down.fixedLegWad - pct(0.7) };
    const none = buildGlassModel(input({ step: "side", preview: { up: report(up), down: report(lower) } }));
    const fixedUp = none.labels.find(l => l.key === "fixed");
    const fixedDown = none.labels.find(l => l.key === "fixedDown");
    eq("side, none chosen: Up's fixed named", fixedUp?.name, "Up's fixed · 30 days");
    eq("side, none chosen: Down's fixed named", fixedDown?.value, "4.86%");
    eq("side, none chosen: Down's fixed at its own rate", fixedDown?.atWad, lower.fixedLegWad);
    const chosen = buildGlassModel(input({ step: "side", side: 1, preview: { up: report(up), down: report(lower) } }));
    ok("side, Down chosen: one fixed label", !chosen.labels.some(l => l.key === "fixedDown"));
    const same = buildGlassModel(input({ step: "side" }));
    ok("side, none chosen, same rate: one fixed label", !same.labels.some(l => l.key === "fixedDown"));
  }

  const term = buildGlassModel(input({ step: "term", side: 0 }));
  eq("term: the top holds 30 of 90 days", term.term?.fraction, 1 / 3);
  eq("term: ends", term.term?.endsText, "Thu 12 Nov");
  eq("term: chip", term.chip.text, "Up · pay fixed");

  // No step before Amount draws the what-if (§10.2: the old step 4 is gone).
  for (const before of ["rate", "side", "term"] as GlassStep[]) {
    eq(`${before}: no what-if`, buildGlassModel(input({ step: before, side: 0, targetWad: pct(6.1) })).targetWad, null);
  }
  // The display what-if on Amount (§10.3, review r7): today's rate on the grid, rounded against the side (Up down, Down
  // up), the nothing-changes case, whether or not the side is priced yet …
  const pricing = buildGlassModel(input({ step: "amount", side: 0 }));
  eq("what-if: default is today's rate", pricing.targetWad, pct(5.1));
  const pricingDown = buildGlassModel(input({ step: "amount", side: 1 }));
  eq("what-if Down: default is today's rate", pricingDown.targetWad, pct(5.1));
  eq("what-if: no result before the order is quoted", pricing.whatIf, null);
  eq(
    "what-if Up: today off the grid rounds down",
    buildGlassModel(input({ step: "amount", side: 0, todayWad: pct(5.1337) })).targetWad,
    pct(5.1),
  );
  eq(
    "what-if Down: today off the grid rounds up",
    buildGlassModel(input({ step: "amount", side: 1, todayWad: pct(5.1337) })).targetWad,
    pct(5.15),
  );
  const unpriceable = buildGlassModel(
    input({ step: "amount", side: 0, preview: { up: { quote: null, summary: null, status: "unavailable" } } }),
  );
  eq("what-if unavailable: today's rate", unpriceable.targetWad, pct(5.1));
  // … and nothing while today's rate loads.
  eq(
    "what-if: none while today loads",
    buildGlassModel(input({ step: "amount", side: 0, todayWad: undefined })).targetWad,
    null,
  );
  // The user's own what-if wins, kept inside the slider's range (the walls pulled in to the grid), so a value restored
  // from an old link or draft after the rates moved sits on the scale the slider and −/+ use (review r7).
  eq(
    "what-if: the user's",
    buildGlassModel(input({ step: "amount", side: 0, targetWad: pct(6.5) })).targetWad,
    pct(6.5),
  );
  {
    const high = buildGlassModel(input({ step: "amount", side: 0, targetWad: pct(20) }));
    const low = buildGlassModel(input({ step: "amount", side: 0, targetWad: pct(0.5) }));
    const range = sliderRange(high.domain);
    eq("what-if: past the neck sits on the slider's top", high.targetWad, range.maxWad);
    eq("what-if: past the floor sits on the slider's bottom", low.targetWad, range.minWad);
    eq("what-if: the slider's top is the neck wall itself", high.targetWad, high.domain.hiWad);
    ok(
      "what-if: inside the walls",
      (high.targetWad ?? 0n) <= high.domain.hiWad && (low.targetWad ?? 0n) >= low.domain.loWad,
    );
    const quoted = buildGlassModel(input({ step: "amount", side: 0, quote: up, targetWad: pct(20) }));
    ok(
      "what-if: a restored value past the neck stays inside the slider's range once quoted",
      quoted.targetWad !== null &&
        quoted.targetWad <= sliderRange(quoted.domain).maxWad &&
        quoted.targetWad >= sliderRange(quoted.domain).minWad,
    );
  }

  // Amount: rows and the worked example from the order's quote, even with no target set (deep link).
  const amount = buildGlassModel(input({ step: "amount", side: 0, quote: up }));
  eq("amount: the default what-if is today's rate", amount.targetWad, pct(5.1));
  ok("amount: rows", (amount.rows?.length ?? 0) === 7);
  eq("amount: worked", amount.worked?.resultText, "−$16.61");
  // The first answer is the nothing-changes case (review r7: it once always opened on a gain).
  eq("amount: the what-if's result at the default", amount.whatIf?.text, "You'd lose about $17.");
  eq("amount: the caption asks what if", amount.caption, "Move the {avg:violet line} to ask what if.");
  eq("amount: meta names what the order takes", amount.meta, "USDC · Aave V3 · 30 days · $100.65");
  eq("amount: phone meta", compactMeta(amount.meta, "Aave V3"), "USDC · 30D · $100.65");
  eq("amount: no rows without a quote", buildGlassModel(input({ step: "amount", side: 0 })).rows, null);

  const review = buildGlassModel(input({ step: "review", side: 1, quote: down, quoteAgeText: "Quote 14:01 UTC" }));
  eq("review: sealed", review.seal, "sealed");
  eq("review: caption is the quote time", review.caption, "Quote 14:01 UTC");
  const neck = review.labels.find(l => l.key === "neck");
  const floor = review.labels.find(l => l.key === "floor");
  eq("review Down: the neck is the most you can lose", neck?.name, "most you can lose");
  eq("review Down: the floor is the most you can make", floor?.name, "most you can make");
  // Each wall says where it sits on the scale, as the amount rows do (build r2).
  eq("review Down: floor sub", floor?.sub?.startsWith("if it averages ≤ "), true);
  eq("review Down: neck sub", neck?.sub?.startsWith("if it averages ≥ "), true);
  eq("review: no rows", review.rows, null);
  // §10.3: never on review or success: no what-if line, label, worked example or result.
  for (const [name, m] of [
    ["review", review],
    [
      "review with a saved what-if",
      buildGlassModel(input({ step: "review", side: 0, quote: up, targetWad: pct(6.1) })),
    ],
    ["opening", buildGlassModel(input({ step: "opening", side: 0, quote: up, targetWad: pct(6.1) }))],
  ] as const) {
    eq(`${name}: no what-if`, m.targetWad, null);
    ok(
      `${name}: no target label`,
      !m.labels.some(l => l.key === "target" || /target/i.test(`${l.name} ${l.sub ?? ""}`)),
    );
    eq(`${name}: no worked example`, m.worked, null);
    eq(`${name}: no what-if result`, m.whatIf, null);
  }
  // One ceiling (build r2): with the order's margin for a price move, the most you can lose is the acknowledgement's.
  {
    const ceiling = (down.totalIn * 1005n) / 1000n;
    const capped = buildGlassModel(input({ step: "review", side: 1, quote: down, maxTotalIn: ceiling }));
    eq(
      "review: the most you can lose is the ceiling",
      capped.labels.find(l => l.key === "neck")?.value,
      money(pnlForDisplay(-ceiling, 6), 6, "floor", "USDC", { signed: true }),
    );
    const noCap = buildGlassModel(input({ step: "review", side: 1, quote: down, maxTotalIn: 2n ** 256n - 1n }));
    eq("review: no cap shows what it takes", noCap.labels.find(l => l.key === "neck")?.value, neck?.value);
  }
  // The teal line is break-even on review, as on the target and amount steps (newcomer review r1).
  ok(
    "review: labels break-even, not a bare fixed line",
    review.labels.some(l => l.key === "breakEven"),
  );
  ok("review: no fixed label", !review.labels.some(l => l.key === "fixed"));
  const reviewUp = buildGlassModel(input({ step: "review", side: 0, quote: up }));
  const beUp = reviewUp.labels.find(l => l.key === "breakEven");
  eq("review Up: break-even value", beUp?.value, "5.57%");
  eq("review Up: the fixed rate under it while fees move it", beUp?.sub, "fixed 5.56% + fee");
  const opening = buildGlassModel(
    input({ step: "opening", side: 0, quote: up, status: { text: "Opening", tone: "busy", spinner: true } }),
  );
  eq("opening: the order's chip", opening.chip.text, "Opening");
  eq("opening: still sealed", opening.seal, "sealed");

  const lock: GlassLock = {
    phase: "mined",
    txHash: `0x${"ab".repeat(32)}`,
    blockNumber: 21_034_118n,
    blockTimeSec: Date.UTC(2026, 9, 13, 14, 2, 9) / 1000,
    txUrl: null,
    positionId: "1284",
  };
  const locked = buildGlassModel(input({ step: "locked", side: 0, quote: up, targetWad: pct(6.1), lock }));
  eq("locked: open", locked.seal, "open");
  eq("locked: chip", locked.chip.text, "Fixed 5.56% locked");
  // §10.3: no what-if once open, even with one saved; Aave's average so far is Aave's rate, so amber (build r2).
  eq("locked: no what-if", locked.targetWad, null);
  ok(
    "locked: no lockedTarget or target label",
    !locked.labels.some(l => l.key === "lockedTarget" || l.key === "target" || /target/i.test(l.name)),
  );
  eq("locked: no worked example", locked.worked, null);
  eq("locked: Aave's average so far is amber", locked.labels.find(l => l.key === "avgSoFar")?.tone, "float");
  // Where fees part them, the break-even stays on the glass once open (build r2).
  const lockedBe = locked.labels.find(l => l.key === "breakEven");
  eq("locked: break-even kept where fees move it", lockedBe?.value, "5.57%");
  eq("locked: break-even says the fixed rate and fees", lockedBe?.sub, "fixed 5.56% + fees");
  const lockedSame = buildGlassModel(
    input({ step: "locked", side: 0, quote: { ...up, protocolFeeRateWad: 0n, protocolFee: 0n }, lock }),
  );
  ok(
    "locked: no break-even label where it reads as the fixed rate",
    !lockedSame.labels.some(l => l.key === "breakEven"),
  );
  eq("locked: meta names the side and position", locked.meta, "USDC · Aave V3 · 30 days · Up · #1,284");
  eq("locked: phone meta", compactMeta(locked.meta, "Aave V3"), "USDC · 30D · Up");
  eq("locked: settles from the block's time", locked.term?.endsText, "Thu 12 Nov");

  const intro = buildGlassModel(input({ step: "intro" }));
  eq("intro: five callouts", intro.labels.filter(l => l.key.startsWith("intro")).length, 5);
  ok(
    "intro: no live figure labelled",
    intro.labels.every(l => l.value === undefined),
  );

  // A live what-if redraws from the same figures.
  const live = retargetModel(amount, pct(7));
  eq("retarget: the row follows", live.rows?.find(r => r.key === "whatIf")?.rateText, "7.00%");
  eq("retarget: the worked example follows", live.worked?.rateText, "7.00%");
  eq("retarget: the what-if's result follows", live.whatIf?.text, whatIfResult(up, summarize(up), pct(7), fmt).text);
  eq("retarget: same target, same model", retargetModel(amount, null), amount);

  const range = sliderRange(amount.domain);
  ok("slider: the range is the walls", range.minWad === amount.domain.loWad && range.maxWad === amount.domain.hiWad);
  eq("slider: snaps to 0.05", snapTarget(pct(6.12), range), pct(6.1));
  eq("slider: clamps to the range", snapTarget(pct(30), range), range.maxWad);

  // Neo on #1460: a wall off the 0.05 grid stays reachable, so the row picked there answers for that outcome.
  {
    const wall = { minWad: pct(3.2), maxWad: pct(8.370697) };
    eq("slider: at the wall, the wall", snapTarget(pct(8.370697), wall), pct(8.370697));
    eq("slider: nearest grid step past the wall takes the wall", snapTarget(pct(8.38), wall), pct(8.370697));
    eq("slider: inside, the grid", snapTarget(pct(8.34), wall), pct(8.35));
    eq("slider: a step up from the grid", stepTarget(pct(8.35), 1n), pct(8.4));
    eq(
      "slider: a step down from an off-grid wall lands on the next grid line",
      stepTarget(pct(8.370697), -1n),
      pct(8.35),
    );
    eq("slider: a step up from an off-grid value lands on the next grid line", stepTarget(pct(3.21), 1n), pct(3.25));
    eq("slider: five steps down", stepTarget(pct(6.1), -5n), pct(5.85));

    const downAmount = buildGlassModel(input({ step: "amount", side: 1, quote: down }));
    const sd = summarize(down);
    const atLoss = buildGlassModel(input({ step: "amount", side: 1, quote: down, targetWad: sd.lossEdgeWad }));
    eq("what-if: Down, a value picked at the loss wall keeps the wall", atLoss.targetWad, sd.lossEdgeWad);
    eq("what-if: Down, the loss wall reads all lost", atLoss.whatIf?.kind, "allLost");
    eq("what-if: Down, the slider reaches the loss wall", sliderRange(downAmount.domain).maxWad, sd.lossEdgeWad);
  }
}

// ── The lock plays once per hash (§6.2) ──
{
  const played = new Set<string>();
  const mined: GlassLock = {
    phase: "mined",
    txHash: `0x${"AB".repeat(32)}`,
    blockNumber: 1n,
    blockTimeSec: 1,
    txUrl: null,
    positionId: null,
  };
  eq("lock: nothing before it is mined", lockPlay({ ...mined, phase: "sending" }, played), "none");
  eq("lock: plays the first time", lockPlay(mined, played), "play");
  markPlayed(mined, played);
  eq("lock: settled after it played", lockPlay(mined, played), "settled");
  eq(
    "lock: the hash's case does not matter",
    lockPlay({ ...mined, txHash: `0x${"ab".repeat(32)}` }, played),
    "settled",
  );
  eq("lock: another hash plays", lockPlay({ ...mined, txHash: `0x${"cd".repeat(32)}` }, played), "play");
  eq("lock: no hash never plays", lockPlay({ ...mined, txHash: null }, played), "settled");
  eq("lock: none", lockPlay(null, played), "none");
}

// ── Copy helpers ──
{
  const parts = captionParts("This line is where Aave's rate is {float:right now}, not where it will average.");
  eq("caption: three runs", parts.length, 3);
  eq("caption: the coloured run", JSON.stringify(parts[1]), JSON.stringify({ text: "right now", tone: "float" }));
  eq("caption: a line break", captionParts("a\nb").length, 3);
  eq("meta: rate step keeps the market", compactMeta("USDC · Aave V3", "Aave V3"), "USDC · Aave V3");
  // §10.4: the desktop captions, shorter; none of them, nor any label, says target.
  for (const [step, want] of [
    ["rate", "This line is Aave's rate {float:right now}."],
    ["side", "{fixed:Up} is ahead above the {fixed:fixed line}, {cyan:Down} below it."],
    ["term", "The {fixed:term} starts at the block you open in."],
    // Review r7: the success's desktop foot is its key alone (the stamp's sentence was chrome).
    ["locked", null],
  ] as const) {
    eq(`caption: ${step}`, buildGlassModel(input({ step, side: step === "rate" ? undefined : 0 })).caption, want);
  }
}

// ── The what-if's result (§10.3): rounded against the user, in whole units ──
{
  const su = summarize(up);
  const at = (wad: bigint, q: PayoffQuote = up, f = fmt) => whatIfResult(q, summarize(q), wad, f);
  // A gain rounds down to whole dollars: +$18.72 reads +$18.
  const gain = at(pct(6.1));
  eq("what-if gain: kind", gain.kind, "gain");
  eq("what-if gain: rounded down", gain.text, "You'd make about +$18.");
  eq("what-if gain: the bold figure", gain.figure, "+$18");
  eq("what-if gain: parts join to the text", `${gain.lead}${gain.figure}${gain.tail}`, gain.text);
  // A loss rounds up: at today's 5.10% Up loses $16.61, which reads $17.
  const loss = at(today);
  eq("what-if loss: kind", loss.kind, "loss");
  eq("what-if loss: rounded up", loss.text, "You'd lose about $17.");
  eq("what-if loss: no sign on the figure", loss.figure, "$17");
  // Under a unit either way: about break even (5.57% is Up's break-even, a few cents off).
  const even = at(su.breakEvenWad);
  eq("what-if at break-even: kind", even.kind, "even");
  eq("what-if at break-even: text", even.text, "You'd about break even.");
  eq("what-if at break-even: no figure", even.figure, "");
  // At or past the gain edge: the most it can make.
  const capped = at(su.gainEdgeWad + POINT_WAD);
  eq("what-if past the gain edge: kind", capped.kind, "capped");
  eq("what-if past the gain edge: text", capped.text, "You'd make about +$90, the most it can make.");
  // The walls as printed (review r7): rounded against the buyer, the printed gain edge sits just past the true one.
  const printedGain = thresholdForDisplay(0, su.gainEdgeWad);
  eq("what-if at the printed gain edge: capped", at(printedGain).kind, "capped");
  eq("what-if between the true and the printed gain edge: the cap's figure, plainly", at(su.gainEdgeWad).kind, "gain");
  eq("what-if between the edges: the cap's figure", at(su.gainEdgeWad).figure, capped.figure);
  // At or past the all-lost edge: the whole order, to the cent, rounded up.
  const lost = at(su.lossEdgeWad - POINT_WAD);
  eq("what-if past the all-lost edge: kind", lost.kind, "allLost");
  eq("what-if past the all-lost edge: text", lost.text, "You'd lose all $100.65.");
  // With the order's ceiling (what the buy may pull), all lost names it, as the acknowledgement does (review r7).
  const ceiling = (up.totalIn * 1005n) / 1000n;
  eq(
    "what-if all lost names the ceiling",
    whatIfResult(up, su, su.lossEdgeWad - POINT_WAD, fmt, ceiling).text,
    `You'd lose all ${money(ceiling, 6, "ceil", "USDC")}.`,
  );
  // The printed all-lost edge sits inside the true one: a what-if on it reads all lost, as the wall's row does.
  const printedLoss = thresholdForDisplay(0, su.lossEdgeWad);
  ok("the printed loss edge is inside the true one (Up)", printedLoss >= su.lossEdgeWad);
  eq("what-if at the printed all-lost edge: all lost", at(printedLoss).kind, "allLost");
  {
    const sd = summarize(down);
    const edge = thresholdForDisplay(1, sd.lossEdgeWad);
    eq("what-if Down at the printed all-lost edge: all lost", at(edge, down).kind, "allLost");
    const rows = outcomeRows(sd, down, today, edge, 1, fmt, ceiling);
    const row = rows.find(r => r.key === "whatIf");
    const wall = rows.find(r => r.key === "allLost");
    eq("rows Down: the what-if on the printed edge reads the wall's figure", row?.pnlText, wall?.pnlText);
    eq("rows: all lost names the ceiling", wall?.pnlText, money(-ceiling, 6, "floor", "USDC", { signed: true }));
    const inside = outcomeRows(sd, down, today, edge - LEVEL_STEP_WAD, 1, fmt, ceiling).find(r => r.key === "whatIf");
    ok("rows Down: a step inside the edge is a smaller loss", (inside?.pnl ?? 0n) > (wall?.pnl ?? 0n));
  }
  // Down: a fall is a gain.
  eq("what-if Down at 5.05%: a gain", at(pct(5.05), down).kind, "gain");
  // Down cut off by Aave's floor: the floor is its best case, so it reads as the most it can make.
  const low: PayoffQuote = { ...down, fixedLegWad: pct(1), poolBacking: 300n * USDC };
  eq("what-if Down at the floor: the most it can make", at(0n, low).kind, "capped");
  // Never a gain where none is possible (!canProfit): the cap reads as a loss.
  const none: PayoffQuote = { ...up, poolBacking: 300_000n };
  ok("what-if !canProfit: never a gain", ["loss", "even", "allLost"].includes(at(su.gainEdgeWad, none).kind));
  // A token without a dollar sign keeps two decimals.
  eq("what-if in WETH: two decimals", at(pct(6.1), up, { decimals: 6, symbol: "WETH" }).figure, "+18.72 WETH");
  // The slider's value text (§10.3).
  eq("what-if value text", whatIfValueText(pct(6.1), gain), "6.10%, you'd make about +$18");
  eq("what-if value text at break-even", whatIfValueText(su.breakEvenWad, even), "5.57%, you'd about break even");
  ok(
    "what-if: no word the spec bans",
    [gain, loss, even, capped, lost].every(r => !/\b(target|limit|stop|trigger)\b/i.test(r.text)),
  );
}

// ── The 1-day term (§9.2.5): 1, 30, 60 and 90 days on offer, 8x on the 1-day markets ──
{
  const DAY = 86_400;
  const days = [1, 30, 60, 90];
  const offeredTermSec = days.map(d => d * DAY);
  // 14:05 UTC on Thu 15 Oct 2026, a day after a 14:05 open.
  const ends1d = Date.UTC(2026, 9, 15, 14, 5, 0) / 1000;

  // Ticks rise with the term, the chosen term's label is always drawn, and drawn labels keep the 10 px pitch.
  for (const [w, px] of [
    ["360", 360 - 32 - 30],
    ["390", 390 - 32 - 30],
  ] as const) {
    const g = geometry("side", px);
    for (const chosen of days) {
      const ticks = termTicks(g, { days: chosen, fraction: chosen / 90, offeredDays: days });
      ok(
        `term ticks @${w}, ${chosen}D chosen: strictly rising`,
        ticks.every((t, i) => i === 0 || t.y < ticks[i - 1].y),
      );
      ok(`term ticks @${w}, ${chosen}D chosen: its label is drawn`, ticks.find(t => t.d === chosen)?.label === true);
      const drawn = ticks.filter(t => t.label);
      ok(
        `term ticks @${w}, ${chosen}D chosen: drawn labels at least ${TERM_TICK_PITCH} px apart`,
        drawn.every((a, i) => drawn.every((b, j) => i === j || Math.abs(a.y - b.y) >= TERM_TICK_PITCH)),
      );
      ok(
        `term ticks @${w}, ${chosen}D chosen: the 1D tick clears the neck`,
        g.neck - (ticks.find(t => t.d === 1)?.y ?? g.neck) >= 10,
      );
    }
  }
  // Under 380 the 60D-90D gap is under 10 px, so the unchosen one of them loses its label (its tick stays).
  const short30 = termTicks(geometry("side", 360 - 32 - 30), { days: 30, fraction: 1 / 3, offeredDays: days });
  eq("term ticks @360, 30D chosen: four ticks", short30.length, 4);
  eq("term ticks @360, 30D chosen: 90D unlabelled", short30.find(t => t.d === 90)?.label, false);

  // The term step: the label's sub names the end's UTC time, and the phone form drops the weekday and year.
  const termModel = (side: Side) =>
    buildGlassModel(
      input({ step: "term", side, termSec: DAY, offeredTermSec, endsAtSec: ends1d, quote: null, previewQuote: null }),
    );
  eq("1-day term label sub", termModel(0).labels.find(l => l.key === "term")?.sub, "ends thu 15 oct 2026 · 14:05 utc");
  eq("1-day term label: the glass key's end", termModel(0).term?.endsText, "Thu 15 Oct · 14:05 UTC");
  eq("1-day term: a 1/90 fraction (drawn at the depth floor)", termModel(0).term?.fraction, 1 / 90);
  for (const [w, px] of [
    ["360", 360 - 32 - 30],
    ["390", 390 - 32 - 30],
  ] as const) {
    for (const side of [0, 1] as Side[]) {
      const g = geometry(glassSizeFor("term", true), px);
      eq(`term step on phones uses the side preset @${w}`, g.size, "side");
      const { labels } = resolveLabels(termModel(side), g);
      eq(
        `1-day term label phone form @${w} ${side ? "Down" : "Up"}`,
        labels.find(l => l.key === "term")?.sub,
        "ends 15 oct · 14:05 utc",
      );
      const o = { minGap: g.minGap, twoLineGap: g.twoLineGap };
      ok(
        `1-day term labels @${w} ${side ? "Down" : "Up"}: gaps ≥ minGap`,
        labels.every((l, i) => i === 0 || l.ly - labels[i - 1].ly >= labelGap(labels[i - 1], l, o) - 1e-6),
      );
      ok(
        `1-day term labels @${w} ${side ? "Down" : "Up"}: inside the glass`,
        labels.every(l => l.ly >= 0 && l.ly <= g.H),
      );
    }
  }
  // A 30-day term keeps its sub without a time.
  eq(
    "30-day term label sub has no time",
    buildGlassModel(input({ step: "term", side: 0, offeredTermSec })).labels.find(l => l.key === "term")?.sub,
    "ends thu 12 nov 2026",
  );

  // The success: the average so far counts hours on a 1-day term.
  const lock1d: GlassLock = {
    phase: "mined",
    txHash: `0x${"ab".repeat(32)}`,
    blockNumber: 21_034_118n,
    blockTimeSec: ends1d - DAY,
    txUrl: null,
    positionId: "1285",
  };
  const q1d = { ...up, termSec: BigInt(DAY) };
  const locked = buildGlassModel(
    input({ step: "locked", side: 0, termSec: DAY, offeredTermSec, quote: q1d, previewQuote: q1d, lock: lock1d }),
  );
  eq("1-day success: hour 0 of 24", locked.labels.find(l => l.key === "avgSoFar")?.sub, "hour 0 of 24");
  eq("1-day success: the key's end has its time", locked.term?.endsText, "Thu 15 Oct · 14:05 UTC");
  eq(
    "30-day success: day 0 of 30",
    buildGlassModel(input({ step: "locked", side: 0, quote: up, previewQuote: up, lock: lock1d })).labels.find(
      l => l.key === "avgSoFar",
    )?.sub,
    "day 0 of 30",
  );

  // The intro's callout 5 names the terms on offer, or how long it runs while none are known.
  const intro5 = (offered: number[]) =>
    buildGlassModel(input({ step: "intro", side: undefined, offeredTermSec: offered })).labels.find(
      l => l.key === "intro5",
    )?.name;
  eq("intro5 with 1, 30, 60, 90", intro5(offeredTermSec), "The term: 1, 30, 60 or 90 days, in the top");
  eq("intro5 with none", intro5([]), "The term: how long it runs, in the top");

  // A 1-day 8x position: the outcome rows keep today and the target, and the formula reads × 1/365.
  const oneDay = (side: Side) =>
    previewQuote({
      side,
      notional: 1_000n * USDC,
      termSec: BigInt(DAY),
      ownBaseWad: pct(5.4),
      twinBaseWad: null,
      utilFeeWad: pct(0.04),
      riskPremiumWad: pct(0.02),
      protocolFeeRateWad: 0n,
      leverageWad: 8n * WAD,
      liqIncentiveWad: pct(1),
      rateFloorWad: 0n,
    })!;
  for (const side of [0, 1] as Side[]) {
    const q = oneDay(side);
    const s1 = summarize(q);
    const target = side === 0 ? s1.breakEvenWad + pct(0.15) : s1.breakEvenWad - pct(0.15);
    const now = q.fixedLegWad + (side === 0 ? -pct(0.1) : pct(0.1));
    const rows1 = outcomeRows(s1, q, now, target, side, fmt);
    const name = side === 0 ? "Up" : "Down";
    ok(`1-day 8x rows ${name}: at least 5`, rows1.length >= 5, `got ${rows1.length}`);
    ok(
      `1-day 8x rows ${name}: today kept`,
      rows1.some(r => r.key === "today"),
    );
    ok(
      `1-day 8x rows ${name}: target kept`,
      rows1.some(r => r.key === "whatIf"),
    );
    const w1 = workedExample({ quote: q, summary: s1, targetWad: target, todayWad: now, decimals: 6, symbol: "USDC" });
    eq(`1-day worked ${name}: the formula reads × 1/365`, `× ${w1?.days}/365`, "× 1/365");
  }
}

{
  // The glass names the rate's own protocol: a Morpho rate never reads as Aave's, at any step.
  const morpho = (over: Partial<GlassInput>) =>
    buildGlassModel(input({ rateOwner: "Morpho", rateVenue: "Morpho Blue", ...over }));
  const words = (m: GlassModel) => [m.meta, m.caption ?? "", ...m.labels.map(l => l.name ?? "")].join(" | ");
  const models: [string, GlassModel][] = [
    ["intro", morpho({ step: "intro" })],
    ["rate", morpho({ step: "rate" })],
    ["side", morpho({ step: "side", side: 0 })],
    ["term", morpho({ step: "term", side: 0 })],
    ["amount", morpho({ step: "amount", side: 0, quote: up })],
    ["review", morpho({ step: "review", side: 0, quote: up })],
    ["opening", morpho({ step: "opening", side: 0, quote: up })],
    ["locked", morpho({ step: "locked", side: 0, quote: up })],
  ];
  for (const [step, model] of models) eq(`morpho: ${step} never says Aave`, /aave/i.test(words(model)), false);

  const rate = morpho({ step: "rate" });
  eq("morpho: meta", rate.meta, "USDC · Morpho Blue");
  eq("morpho: today's label", rate.labels.find(l => l.key === "today")?.name, "Morpho's rate now");
  eq("morpho: caption", rate.caption, "This line is Morpho's rate {float:right now}.");
  const amount = morpho({ step: "amount", side: 0, quote: up });
  eq("morpho: amount meta", amount.meta, "USDC · Morpho Blue · 30 days · $100.65");
  eq("morpho: phone meta drops the owner with a term", compactMeta(amount.meta, "Morpho Blue"), "USDC · 30D · $100.65");

  // No readable description: the copy names no protocol at all.
  const unknown = buildGlassModel(input({ step: "rate", rateOwner: UNKNOWN_RATE_OWNER, rateVenue: null }));
  eq("unknown: meta leaves the owner out", unknown.meta, "USDC");
  eq("unknown: label starts a sentence", unknown.labels.find(l => l.key === "today")?.name, "The market's rate now");
  eq("unknown: caption reads mid-sentence", unknown.caption, "This line is the market's rate {float:right now}.");
}

if (failures > 0) {
  console.error(`\n${failures} glass maths test(s) FAILED`);
  process.exit(1);
}
console.log("\nAll glass maths tests passed");
