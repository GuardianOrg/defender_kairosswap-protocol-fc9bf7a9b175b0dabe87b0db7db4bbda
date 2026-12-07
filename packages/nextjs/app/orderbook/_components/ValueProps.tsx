import { ArrowsUpDownIcon, QueueListIcon, ScaleIcon } from "@heroicons/react/24/outline";

const PROPS = [
  {
    icon: ArrowsUpDownIcon,
    title: "Trade rate moves",
    body: "Pay fixed if you expect the rate to rise, receive fixed if you expect it to fall.",
  },
  // Notional over margin at a series' open on the ±1.5% books: 1M × 1.5% ÷ 365 ≈ $41 per 1M.
  {
    icon: ScaleIcon,
    title: "Up to 24,000x leverage",
    body: "Margin covers only the worst case inside the series' rate band: about $41 per 1M notional.",
  },
  {
    icon: QueueListIcon,
    title: "Take or make",
    body: "Take the best rate on the book straight away, or post a limit order at your rate and let others fill it.",
  },
];

/** The order book's key value props, under the page header. */
export const ValueProps = () => (
  <div className="mx-auto mb-6 grid max-w-5xl grid-cols-1 gap-3 sm:grid-cols-3">
    {PROPS.map(({ icon: Icon, title, body }) => (
      <div key={title} className="rounded-box border border-base-content/10 bg-base-200/60 p-4">
        <div className="flex items-center gap-2">
          <Icon className="h-5 w-5 shrink-0 text-primary" aria-hidden />
          <span className="text-[17px] font-medium text-base-content">{title}</span>
        </div>
        <p className="m-0 mt-1.5 text-[15px] leading-snug text-base-content/60">{body}</p>
      </div>
    ))}
  </div>
);
