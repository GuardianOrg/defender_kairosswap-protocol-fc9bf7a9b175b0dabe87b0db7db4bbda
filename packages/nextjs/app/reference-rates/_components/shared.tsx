import Image from "next/image";
import { venueIcon } from "~~/components/landing/ratesBoard/labels";
import type { TradeRateGroup } from "~~/hooks/trade/useTradeCatalogue";
import { rateDetail, seriesSlot } from "~~/utils/referenceRates";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

/** What a rate is called on this page: its token, and the venue (plus paired asset) that tells it apart. */
export type RateLabel = { symbol: string; detail: string | undefined; description: string | null };

export const rateLabelOf = (group: TradeRateGroup): RateLabel => ({
  symbol: group.symbol ?? "Market",
  detail: rateDetail(group.rateVenue, group.rateDescription, group.symbol),
  description: group.rateDescription,
});

/** "USDC · Morpho Blue · cbBTC": the label in one line, for aria text. */
export const rateLabelText = ({ symbol, detail }: RateLabel) => (detail ? `${symbol} · ${detail}` : symbol);

/**
 * A rate's series colour, by its place in the catalogue (never its place on one chart), from the validated palette
 * in globals.aurora.css. Past the validated slots it draws in the neutral ink.
 */
export const seriesColor = (catalogueIndex: number) => {
  const slot = seriesSlot(catalogueIndex);
  return slot === null ? "var(--rate-series-other)" : `var(--rate-series-${slot})`;
};

/** Venue logo with the token badged on its corner, as on the homepage rates board and the /markets cards. */
export const RateIcon = ({ label, size = 32 }: { label: RateLabel; size?: number }) => {
  const venue = venueIcon(label.description);
  const token = TOKEN_IMAGES[label.symbol.toLowerCase()];
  return (
    <span className="relative shrink-0" style={{ width: size, height: size }} aria-hidden="true">
      {venue ? (
        <Image src={venue} alt="" width={size} height={size} className="rounded-lg" />
      ) : (
        <span className="block rounded-lg bg-base-300" style={{ width: size, height: size }} />
      )}
      {token && (
        <Image
          src={token}
          alt=""
          width={14}
          height={14}
          className="absolute -bottom-1 -right-1 rounded-full ring-2 ring-base-100"
        />
      )}
    </span>
  );
};

/** Token over venue, with the icon. Body text: Aurora sets headings in the display serif, so this is a span. */
export const RateName = ({ label, iconClassName = "" }: { label: RateLabel; iconClassName?: string }) => (
  <span className="flex min-w-0 items-center gap-3">
    <span className={iconClassName}>
      <RateIcon label={label} />
    </span>
    <span className="grid min-w-0 gap-0.5 text-left">
      <span className="truncate text-[15px] font-semibold leading-tight text-base-content">{label.symbol}</span>
      {label.detail && <span className="truncate text-xs leading-tight text-base-content/60">{label.detail}</span>}
    </span>
  </span>
);

/**
 * A small single-choice chip row (the chart's range, legs and line style). Toggle buttons, so each says whether it is
 * on. `value` may match none of them (the legs, once lines are switched one by one): then no chip is lit.
 */
export const ChoiceChips = <T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T | undefined;
  onChange: (value: T) => void;
}) => (
  <div className="flex flex-col gap-1.5">
    <span className="font-mono text-[11px] uppercase tracking-widest text-base-content/60">{label}</span>
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map(o => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(o.value)}
            className={`btn btn-sm min-h-11 px-3 lg:min-h-8 ${active ? "btn-primary" : "btn-outline border-base-content/25"}`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  </div>
);
