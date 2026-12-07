/**
 * The short explainer under the bet page's markets. Static: the numbers it quotes are the contract's constants (the fee is
 * per deployment, so each card shows its own).
 */
const STEPS: [string, string][] = [
  [
    "Pick a side before 12:00 UTC",
    "Betting on a round is open for the 24 hours before 12:00 UTC. Up says the next day's rate will be higher than the day before it; Down says lower.",
  ],
  [
    "Two days are measured",
    "Day 1 is the 24 hours after betting closes, Day 2 the 24 hours after that, so neither is known when you bet. Each day counts as the median of its 24 hourly Aave borrow rates, which shrugs off short spikes.",
  ],
  [
    "The result",
    "Up wins if Day 2's median is at least 0.01 percentage points (1 bp) above Day 1's, Down if at least that much below. Anything closer is a tie, and everyone gets their stake back.",
  ],
  [
    "The payout",
    "Winners share the whole pot in proportion to their stakes, after a small fee on the losing pool (shown on each card). The multiple moves with every bet (the lighter side pays more) and is final when betting closes.",
  ],
];

export const HowItWorks = () => (
  <section className="mt-16 border-t border-base-300 pt-12">
    <h2 className="text-2xl md:text-3xl font-semibold tracking-tight">How it works</h2>
    <ol className="mt-8 grid gap-8 md:grid-cols-2 lg:grid-cols-4">
      {STEPS.map(([title, body], i) => (
        <li key={title}>
          <span className="text-3xl font-mono text-primary leading-none">{i + 1}</span>
          <h3 className="font-semibold mt-3">{title}</h3>
          <p className="text-sm text-base-content/65 mt-1.5 leading-relaxed">{body}</p>
        </li>
      ))}
    </ol>
    <div className="mt-10 max-w-3xl space-y-3 text-xs text-base-content/55 leading-relaxed">
      <p>
        Everyone who uses the market keeps it up to date: a bet or a claim also records the hour&apos;s Aave rate if it
        is due. A keeper fills in the quiet hours and settles each round once its result is in, and claiming your
        winnings settles the round too if nobody has yet.
      </p>
      <p>
        If an hour is missed anyway, that hour counts at the average rate across the gap, which Aave&apos;s cumulative
        index gives exactly, so the round still resolves. Rounds refund only on a tie, if one side has no stake, if Aave
        changes the market&apos;s rate curve (or it can&apos;t be read) from about an hour before betting closes until
        the round&apos;s last reading, or if the rate source gives no reading at all for five days after the round ends.
      </p>
      <p>
        Kairos normally opens each round with a small stake on both sides, so there is someone on the other side of the
        first bet. The rate comes from Aave&apos;s cumulative borrow index, which can&apos;t be moved within a single
        transaction. These markets are not audited.
      </p>
    </div>
  </section>
);
