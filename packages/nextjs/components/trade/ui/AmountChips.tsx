"use client";

import { amountToBase, baseToInput, typedMoney } from "~~/components/trade/labels";
import type { AmountBounds } from "~~/components/trade/steps/AmountStep";

/** The quick amounts (§4.7): not the reference app's ruler labels. Only those inside the term's bounds are offered. */
export const QUICK_AMOUNTS = [100, 250, 500] as const;

export type QuickChip = { key: string; label: string; input: string };

/**
 * The chips a term offers right now (pure): each quick amount inside `[minBase, maxBase]`, then Max = min(wallet,
 * term max) when the wallet's spend is known and it reaches the term's minimum. Max types its cents rounded down, so
 * it never asks for more than the wallet or the term allows. Nothing while the bounds are unknown.
 */
export const quickChips = (
  bounds: AmountBounds | null,
  maxSpendBase: bigint | null | undefined,
  decimals: number,
  symbol: string,
): QuickChip[] => {
  if (!bounds) return [];
  const out: QuickChip[] = [];
  for (const v of QUICK_AMOUNTS) {
    const base = amountToBase(String(v), decimals);
    if (base !== null && base >= bounds.minBase && base <= bounds.maxBase) {
      out.push({ key: String(v), label: typedMoney(String(v), symbol), input: String(v) });
    }
  }
  if (maxSpendBase !== null && maxSpendBase !== undefined && maxSpendBase > 0n) {
    const cap = maxSpendBase < bounds.maxBase ? maxSpendBase : bounds.maxBase;
    const input = baseToInput(cap, decimals, "floor");
    const base = amountToBase(input, decimals);
    if (base !== null && base >= bounds.minBase && base <= cap) out.push({ key: "max", label: "Max", input });
  }
  return out;
};

/** Whether a typed amount is a chip's (both canonical decimals: "100" and "100.0" are the same amount). */
const sameAmount = (a: string, b: string) => a !== "" && b !== "" && Number(a) === Number(b);

/**
 * The quick-amount chips inline with the amount field (§4.7): `$100 · $250 · $500 · Max`, in-bounds only; a tap types
 * the amount. While the term's bounds are still being read the three quick amounts wait, disabled, in their places.
 * On phones they fill one row in equal widths.
 */
export const AmountChips = ({
  amount,
  onAmount,
  decimals,
  symbol,
  bounds,
  maxSpendBase,
  checking,
}: {
  amount: string;
  onAmount: (amount: string) => void;
  decimals: number | undefined;
  symbol: string;
  bounds: AmountBounds | null;
  /** The most the wallet can spend, base units; null while unknown or disconnected (no Max). */
  maxSpendBase?: bigint | null;
  /** The bounds are still being read. */
  checking: boolean;
}) => {
  const chips = quickChips(bounds, maxSpendBase, decimals ?? 6, symbol);
  if (chips.length === 0 && !(checking && !bounds)) return null;
  const waiting = !bounds;
  const shown: QuickChip[] = waiting
    ? QUICK_AMOUNTS.map(v => ({ key: String(v), label: typedMoney(String(v), symbol), input: String(v) }))
    : chips;
  return (
    <div className="ts-chips" role="group" aria-label="Quick amounts">
      {shown.map(c => {
        const on = !waiting && sameAmount(amount, c.input);
        return (
          <button
            key={c.key}
            type="button"
            className={`ts-qchip ts-num ${on ? "ts-qchip--on" : ""}`}
            aria-pressed={on}
            aria-label={c.key === "max" ? `Max, ${typedMoney(c.input, symbol)}` : undefined}
            disabled={waiting}
            onClick={() => !on && onAmount(c.input)}
          >
            {c.label}
          </button>
        );
      })}
    </div>
  );
};
