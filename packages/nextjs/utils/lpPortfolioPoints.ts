/**
 * Pure builder for the LP Portfolio Performance chart's daily points. Kept free
 * of hooks, bigints and network so it can be reasoned about (and exercised)
 * in isolation; useLpPortfolioHistory feeds it token-unit numbers.
 *
 * The indexer only records a pool's fair share price when a value-moving event
 * fires, so between events the recorded price is a step function even though
 * the pool accrues continuously. To keep yield honest at daily granularity the
 * builder treats every fair price it knows about as an observation at a point
 * in time — each indexed day's close and (when supplied) the live on-chain
 * price at `now` — and interpolates the share price linearly between
 * observations. The LP's own deposits/withdrawals contribute their exact
 * timestamps and share deltas, not a price: the supply event's `sharePrice`
 * is the vesting-deducted burn mark and the withdrawal's is the burn price
 * (possibly capped at the entry price), neither of which is the fair midpoint
 * the daily rows and the live read carry, so feeding them into the same
 * timeline would print spurious dips and recoveries around every flow. Each
 * day's return is then a true time-weighted return: the whole portfolio is
 * revalued at every observation and flow time inside the day, the return
 * between consecutive valuations is taken on the shares actually held over
 * that segment, and the segments are chain-linked. So:
 *
 *   - a deposit or withdrawal never moves the return — the portfolio is valued
 *     just before and just after it, and shares that arrived at 23:00 only
 *     participate in the segment after 23:00. Within a day the fair price is
 *     interpolated, so the exact intra-day timing of a pool move relative to
 *     a flow is not known; a flow shares that day's move in proportion to the
 *     time it was held, which is the honest limit of daily observations;
 *   - growth that the indexer only surfaced on an event day, or only via the
 *     live price, is spread across the days it actually accrued over instead
 *     of landing as a lump in whichever window contains the observation;
 *   - token-price moves never register: both ends of a segment are priced at
 *     the same day's USD price, so only the share price can move a segment.
 *     Entry/exit spreads (mint above / burn below fair) are excluded from the
 *     return and show up in `valueUsd − suppliedUsd` instead.
 */

const DAY_SECONDS = 86_400;

export interface LpPortfolioPoint {
  /** UTC midnight of the day in unix seconds. */
  timestamp: number;
  /** Σ across positions of cumulative net deposits, re-priced at the day's USD close. */
  suppliedUsd: number;
  /** Σ across positions of mark-to-market value (shares × sharePrice × USD price) at the day's close. */
  valueUsd: number;
  /**
   * The day's time-weighted return across all positions (0.0012 = +0.12%):
   * portfolio-level returns between consecutive valuation times inside the
   * day, chain-linked. Today's point covers midnight → now. `null` when no
   * position held shares at any point in the day.
   */
  dayReturn: number | null;
  /**
   * Seconds of the day's period during which some position held shares —
   * the time `dayReturn` was actually earned over. A full day of holding is
   * 86 400; a position opened at 23:00 gives 3 600; a day with nothing open
   * gives 0. Annualize over the sum of these, not wall-clock time.
   */
  investedSeconds: number;
}

/**
 * One of the LP's own supply/withdraw events, in token units. Balances are
 * the running totals AFTER the event, accumulated exactly (as bigints) by the
 * caller and converted once: summing floating-point deltas here would leave a
 * residue after a full exit (0.1 + 0.2 − 0.3 ≠ 0) that reads as an open
 * position and keeps a closed pool's returns and idle time in the APY.
 */
export interface LpMarketFlow {
  timestamp: number;
  kind: "supply" | "withdraw";
  /** Shares held after this event. */
  sharesAfter: number;
  /** Cumulative net deposits after this event (deposits − withdrawals). */
  suppliedAfter: number;
  /**
   * The event's own `sharePrice`: the burn mark on supply, the (possibly
   * entry-price-capped) burn price on withdrawal — NOT the fair midpoint. Used
   * only as a last-resort price when a market has no indexed day-close price
   * and no live price at all, so its chart value is not blank.
   */
  sharePrice: number;
}

export interface LpMarketInput {
  marketId: string;
  /** Ascending by timestamp; at least one. */
  flows: LpMarketFlow[];
  /**
   * Indexed day-close fair share prices, ascending, only days that carry one.
   * `reset` marks the contract's empty-pool value: once the last LP leaves,
   * the pool prices at exactly 1.0 WAD and the indexer records that in the
   * day's row (it drops the zero totals, but not the price). That value is a
   * reset, not a point on the path the previous holders experienced, so the
   * price is carried flat up to it instead of interpolated toward it; the LP
   * holds nothing at that instant, so the jump costs nothing. A new regime
   * starts from it once the pool is re-seeded. The caller sets it from the
   * raw WAD string; a live pool never lands on exactly 1e18 after activity,
   * and a just-seeded or idle pool sitting at 1.0 has no earlier non-unit
   * observation, so flagging it there changes nothing.
   */
  dailySharePrices: { dayTimestamp: number; sharePrice: number; reset?: boolean }[];
  /** Indexed day-close implied USD token prices, ascending, only days that carry one. */
  dailyUsdPrices: { dayTimestamp: number; usdPrice: number }[];
  /** Current USD token price; prices today's point and backfills days with no indexed price. */
  currentUsdPrice: number | null;
  /** Live fair share price, observed at `now`. */
  liveSharePrice?: number;
}

/** `boundary`: an empty-pool reset — never interpolate toward it. */
type Obs = { t: number; sp: number; boundary?: boolean };
type Balance = { shares: number; supplied: number };
const ZERO_BALANCE: Balance = { shares: 0, supplied: 0 };

/** Index of the last element with key ≤ t (−1 if none). */
function lastAtOrBefore<T>(arr: T[], key: (x: T) => number, t: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (key(arr[mid]) <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/**
 * Share price at t: linear between observations, flat beyond either end, and
 * flat up to a reset boundary (the pool emptied; its 1.0 is a new regime).
 * At the boundary instant itself the price is two-valued: a segment ENDING
 * there still belongs to the old regime (`leftLimit`), a segment starting
 * there to the new one.
 */
function sharePriceAt(obs: Obs[], t: number, leftLimit = false): number {
  if (obs.length === 0) return 0;
  if (t <= obs[0].t) return obs[0].sp;
  const last = obs[obs.length - 1];
  if (t > last.t) return last.sp;
  const i = lastAtOrBefore(obs, o => o.t, t);
  const a = obs[i];
  if (a.t === t) return leftLimit && a.boundary && i > 0 ? obs[i - 1].sp : a.sp;
  const b = obs[i + 1];
  if (b.boundary) return a.sp;
  return a.sp + ((b.sp - a.sp) * (t - a.t)) / (b.t - a.t);
}

export function buildLpPortfolioPoints(markets: LpMarketInput[], now: number): LpPortfolioPoint[] {
  const active = markets.filter(m => m.flows.length > 0);
  if (active.length === 0) return [];

  const dayOf = (ts: number) => Math.floor(ts / DAY_SECONDS) * DAY_SECONDS;
  const firstDay = Math.min(...active.map(m => dayOf(m.flows[0].timestamp)));
  // On chains whose block time has drifted ahead of real time (a hardhat node
  // mined past `now`) flows can sit in the future; extend the data horizon so
  // the grid always covers every flow.
  const endOfData = Math.max(now, ...active.map(m => m.flows[m.flows.length - 1].timestamp));
  const todayDay = dayOf(endOfData);

  const prepared = active.map(m => {
    // Sort by time and collapse equal times, keeping the later-pushed value;
    // a reset flag survives the collapse whichever side carried it.
    const collapse = (list: Obs[]): Obs[] => {
      list.sort((a, b) => a.t - b.t);
      const out: Obs[] = [];
      for (const o of list) {
        const prev = out[out.length - 1];
        if (prev && prev.t === o.t) out[out.length - 1] = { ...o, boundary: o.boundary || prev.boundary };
        else out.push(o);
      }
      return out;
    };

    // A daily row's sharePrice is the last value that day: observe it at the
    // day's close (capped at the data horizon for today's row).
    const daily: Obs[] = m.dailySharePrices.map(d => ({
      t: Math.min(d.dayTimestamp + DAY_SECONDS, endOfData),
      sp: d.sharePrice,
      boundary: d.reset === true,
    }));
    let obs = collapse(daily);
    // A reset is observed at the day's close, but the pool emptied earlier —
    // at this LP's own full exit if they were the last out — and may have been
    // re-seeded later the same day. Shares minted after the reset must live in
    // the new regime from the moment they exist, so pull the boundary back to
    // the first full exit (shares → 0) in the interval, else to the first
    // re-entry from zero. Both are safe: the LP holds nothing between the two.
    // Done before the live price joins: today's reset close and the live read
    // both sit at `now`, and the reset must not be lost in that collapse.
    for (let i = 1; i < obs.length; i++) {
      if (!obs[i].boundary) continue;
      const from = obs[i - 1].t;
      const to = obs[i].t;
      let exitAt: number | null = null;
      let reentryAt: number | null = null;
      for (let j = 0; j < m.flows.length; j++) {
        const f = m.flows[j];
        if (f.timestamp <= from) continue;
        if (f.timestamp > to) break;
        const before = j === 0 ? 0 : m.flows[j - 1].sharesAfter;
        if (exitAt == null && f.sharesAfter === 0 && before > 0) exitAt = f.timestamp;
        if (reentryAt == null && f.kind === "supply" && before === 0 && f.sharesAfter > 0) reentryAt = f.timestamp;
      }
      const at = exitAt ?? reentryAt;
      if (at != null && at < to) obs[i] = { ...obs[i], t: at };
    }
    if (m.liveSharePrice != null && m.liveSharePrice > 0) obs = collapse([...obs, { t: now, sp: m.liveSharePrice }]);
    // No fair observation at all (indexer snapshot never succeeded for this
    // market): fall back to the supply events' burn marks so the chart still
    // has a value line. Withdrawals are skipped — theirs can be entry-capped.
    if (obs.length === 0) {
      const marks: Obs[] = [];
      for (const f of m.flows)
        if (f.kind === "supply" && f.sharePrice > 0) marks.push({ t: f.timestamp, sp: f.sharePrice });
      obs = collapse(marks);
    }
    // Post-flow balances, parallel to `flows` (exact — see LpMarketFlow).
    const balances: Balance[] = m.flows.map(f => ({ shares: f.sharesAfter, supplied: f.suppliedAfter }));
    return { m, obs, balances };
  });

  const balanceAt = (p: (typeof prepared)[number], t: number, inclusive: boolean): Balance => {
    // Timestamps are whole seconds, so `t - 1` is the last instant strictly
    // before t (a sub-second epsilon would round away at this magnitude).
    const i = lastAtOrBefore(p.m.flows, f => f.timestamp, inclusive ? t : t - 1);
    return i < 0 ? ZERO_BALANCE : p.balances[i];
  };

  const points: LpPortfolioPoint[] = [];
  for (let day = firstDay; day <= todayDay; day += DAY_SECONDS) {
    const periodStart = day;
    const periodEnd = Math.min(day + DAY_SECONDS, endOfData);
    if (periodEnd <= periodStart) continue;

    // USD price per market for the day. Historical days use the indexer's
    // day-close price (carried forward); today prefers the current token price
    // so it matches the live on-chain value the chart patches in for the
    // rightmost point. Markets with no price are left out of the day entirely.
    const priced = prepared.map(p => {
      const di = lastAtOrBefore(p.m.dailyUsdPrices, d => d.dayTimestamp, day);
      const carried = di < 0 ? null : p.m.dailyUsdPrices[di].usdPrice;
      const usdPrice = day === todayDay ? (p.m.currentUsdPrice ?? carried) : (carried ?? p.m.currentUsdPrice);
      // A market with no share-price observation at all cannot be valued.
      return { p, usdPrice: p.obs.length === 0 ? null : usdPrice };
    });

    // Valuation times inside the period: every market's price observations
    // and flow times, merged.
    const times: number[] = [periodStart];
    for (const { p, usdPrice } of priced) {
      if (usdPrice == null) continue;
      let oi = lastAtOrBefore(p.obs, o => o.t, periodStart) + 1;
      for (; oi < p.obs.length && p.obs[oi].t < periodEnd; oi++) times.push(p.obs[oi].t);
      let fi = lastAtOrBefore(p.m.flows, f => f.timestamp, periodStart) + 1;
      for (; fi < p.m.flows.length && p.m.flows[fi].timestamp < periodEnd; fi++) times.push(p.m.flows[fi].timestamp);
    }
    times.push(periodEnd);
    times.sort((a, b) => a - b);

    // Chain-link the portfolio's return over each segment between valuations,
    // and count the time capital was actually deployed.
    let growth = 1;
    let investedSeconds = 0;
    for (let i = 0; i + 1 < times.length; i++) {
      const a = times[i];
      const b = times[i + 1];
      if (b <= a) continue;
      let gain = 0;
      let capital = 0;
      for (const { p, usdPrice } of priced) {
        if (usdPrice == null) continue;
        const held = balanceAt(p, a, true).shares;
        if (held <= 0) continue;
        const spA = sharePriceAt(p.obs, a);
        gain += held * (sharePriceAt(p.obs, b, true) - spA) * usdPrice;
        capital += held * spA * usdPrice;
      }
      if (capital <= 0) continue;
      growth *= 1 + gain / capital;
      investedSeconds += b - a;
    }

    // Close of the period for the chart. A flow exactly at the period end
    // belongs to the next day, except at the data horizon (nothing follows).
    let suppliedUsd = 0;
    let valueUsd = 0;
    for (const { p, usdPrice } of priced) {
      if (usdPrice == null) continue;
      const close = balanceAt(p, periodEnd, periodEnd === endOfData);
      if (close.shares === 0 && close.supplied === 0) continue;
      valueUsd += close.shares * sharePriceAt(p.obs, periodEnd) * usdPrice;
      suppliedUsd += close.supplied * usdPrice;
    }
    points.push({
      timestamp: day,
      suppliedUsd,
      valueUsd,
      dayReturn: investedSeconds > 0 ? growth - 1 : null,
      investedSeconds,
    });
  }
  return points;
}
