"use client";

import { ChangeEvent, InputHTMLAttributes, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

/**
 * A numeric text input that displays the entered amount with the user's locale grouping (e.g.
 * "1,234,567.89" in en-US, "1.234.567,89" in de-DE) while keeping `value` a canonical,
 * machine-parseable string: digits with an optional "." decimal and no grouping separators, and with
 * `allowNegative` an optional leading "-". Callers can therefore feed `value` straight into `Number()` /
 * viem's `parseUnits` unchanged.
 *
 * `type="number"` cannot render grouping separators, so this is a controlled `type="text"` field that
 * reformats on every keystroke and restores the caret so separators don't make it jump.
 */

type Separators = { group: string; decimal: string };

const FALLBACK: Separators = { group: ",", decimal: "." };

const getLocaleSeparators = (locale: string): Separators => {
  try {
    // Force Latin digits: locales like ar-EG/fa-IR otherwise format with non-ASCII numerals, which the
    // ASCII-only parser below (and viem's parseUnits) can't read. Must match toDisplay's numbering system.
    const parts = new Intl.NumberFormat(locale, { numberingSystem: "latn" }).formatToParts(11111.1);
    return {
      group: parts.find(p => p.type === "group")?.value ?? FALLBACK.group,
      decimal: parts.find(p => p.type === "decimal")?.value ?? FALLBACK.decimal,
    };
  } catch {
    return FALLBACK;
  }
};

// A "." counts as the decimal point unless this locale uses it for grouping (e.g. de-DE).
const isDecimalChar = (ch: string, sep: Separators): boolean => ch === sep.decimal || (ch === "." && sep.group !== ".");

/**
 * Strip everything but digits and a single decimal point; normalize to a canonical "."-decimal string.
 * With `allowNegative`, a "-" before the first digit makes it negative ("-" alone while one is typed).
 * `keepLeadingZeros` leaves them in, for the display of an edit that deleted the digit before them.
 */
const toCanonical = (raw: string, sep: Separators, allowNegative = false, keepLeadingZeros = false): string => {
  let intPart = "";
  let fracPart = "";
  let seenDecimal = false;
  let negative = false;
  for (const ch of raw) {
    if (ch === "-" && allowNegative && intPart === "" && fracPart === "" && !seenDecimal) {
      negative = true;
    } else if (ch >= "0" && ch <= "9") {
      if (seenDecimal) fracPart += ch;
      else intPart += ch;
    } else if (!seenDecimal && isDecimalChar(ch, sep)) {
      seenDecimal = true;
    }
    // anything else (group separators, spaces, currency, letters, any other '-') is dropped
  }
  const sign = negative ? "-" : "";
  const normInt = keepLeadingZeros ? intPart : intPart.replace(/^0+(?=\d)/, ""); // drop leading zeros, keep a lone "0"
  if (!seenDecimal) return sign + normInt;
  return `${sign}${normInt === "" ? "0" : normInt}.${fracPart}`;
};

/**
 * Truncate (never round) a canonical value to at most `maxDecimals` fraction digits, so the displayed
 * amount always equals what `parseUnits(value, decimals)` will submit. A no-op when `maxDecimals` is
 * undefined/NaN (e.g. token decimals still loading); `maxDecimals === 0` drops the fraction entirely.
 */
const clampFraction = (canonical: string, maxDecimals?: number): string => {
  if (maxDecimals === undefined || !Number.isInteger(maxDecimals) || maxDecimals < 0) return canonical;
  if (!canonical.includes(".")) return canonical;
  const [int, frac] = canonical.split(".");
  if (maxDecimals === 0) return int;
  return frac.length > maxDecimals ? `${int}.${frac.slice(0, maxDecimals)}` : canonical;
};

/**
 * Render the canonical value with locale grouping, preserving a trailing "." and fractional zeros as typed.
 * Leading zeros, which only an edit in progress carries, are shown ahead of the grouped digits.
 */
const toDisplay = (canonical: string, locale: string, sep: Separators): string => {
  if (canonical === "") return "";
  if (canonical.startsWith("-")) return `-${toDisplay(canonical.slice(1), locale, sep)}`;
  const hasDecimal = canonical.includes(".");
  const [intRaw, fracRaw = ""] = canonical.split(".");
  const zeros = intRaw.length > 1 ? (intRaw.match(/^0+/)?.[0] ?? "") : "";
  const intDigits = intRaw.slice(zeros.length);
  let grouped: string;
  try {
    // numberingSystem: "latn" keeps digits ASCII (see getLocaleSeparators) so the value round-trips
    // through the ASCII-only parser instead of being silently dropped on the next keystroke.
    grouped =
      intDigits === ""
        ? ""
        : new Intl.NumberFormat(locale, {
            useGrouping: true,
            maximumFractionDigits: 0,
            numberingSystem: "latn",
          }).format(BigInt(intDigits));
  } catch {
    grouped = intDigits;
  }
  return hasDecimal ? `${zeros}${grouped}${sep.decimal}${fracRaw}` : `${zeros}${grouped}`;
};

/**
 * Count caret-significant characters — digits, the (first) decimal separator and a sign. Grouping
 * separators are the only "noise" the caret should skip, so a typed "." stays anchored (the caret lands
 * to its right, not its left).
 */
const countSignificant = (s: string, sep: Separators): number => {
  let n = 0;
  let seenDecimal = false;
  for (const ch of s) {
    if ((ch >= "0" && ch <= "9") || ch === "-") n++;
    else if (!seenDecimal && isDecimalChar(ch, sep)) {
      seenDecimal = true;
      n++;
    }
  }
  return n;
};

/** Index in `display` just after the n-th significant char (digit or decimal sep) — keeps the caret put. */
const caretAfterNSignificant = (display: string, n: number, decimal: string): number => {
  if (n <= 0) return 0;
  let count = 0;
  for (let i = 0; i < display.length; i++) {
    const ch = display[i];
    if (((ch >= "0" && ch <= "9") || ch === decimal || ch === "-") && ++count === n) return i + 1;
  }
  return display.length;
};

// useLayoutEffect warns during SSR; fall back to useEffect on the server.
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface LocaleNumberInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type"> {
  /** Canonical value: digits with an optional "." decimal, no grouping (safe for Number()/parseUnits). */
  value: string;
  /** Receives the canonical value on every edit. */
  onValueChange: (value: string) => void;
  /** Max fraction digits to allow (typically the token's decimals). Omit/NaN = unlimited. */
  maxDecimals?: number;
  /** Override the display locale; defaults to the browser locale. */
  locale?: string;
  /** Accept a leading "-" (e.g. a funding rate, which can be negative). */
  allowNegative?: boolean;
}

export const LocaleNumberInput = ({
  value,
  onValueChange,
  maxDecimals,
  locale: localeProp,
  allowNegative = false,
  ...rest
}: LocaleNumberInputProps) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const caretRef = useRef<number | null>(null);

  // en-US for the server + first client render (no hydration mismatch since value starts ""), then
  // adopt the browser locale on the client.
  const [locale, setLocale] = useState(localeProp ?? "en-US");
  useEffect(() => {
    if (localeProp || typeof navigator === "undefined" || !navigator.language) return;
    try {
      new Intl.NumberFormat(navigator.language); // validate before adopting
      setLocale(navigator.language);
    } catch {
      // keep the en-US fallback for a malformed locale tag
    }
  }, [localeProp]);

  const sep = useMemo(() => getLocaleSeparators(locale), [locale]);
  // The value we actually render: clamped to maxDecimals so display always matches what we'd submit.
  const safeValue = useMemo(() => clampFraction(value, maxDecimals), [value, maxDecimals]);
  const [display, setDisplay] = useState(() => toDisplay(safeValue, locale, sep));

  // If an externally-supplied value carries more fraction digits than the token allows (e.g. after
  // switching to a lower-decimals asset), clamp it and push the correction back up so the parent never
  // holds a value parseUnits would silently round.
  useEffect(() => {
    if (safeValue !== value) onValueChange(safeValue);
  }, [safeValue, value, onValueChange]);

  // Bumped on every edit, so the sync below also runs when the parent answers an edit with the value it
  // already held (an amount clamped to a cap it was already at): the box then shows that value, not the
  // one typed.
  const [edits, setEdits] = useState(0);

  // Sync external value changes (parent reset, locale switch, a clamp) without clobbering an in-progress
  // edit whose canonical value already matches.
  useEffect(() => {
    setDisplay(prev =>
      toCanonical(prev, sep, allowNegative) === safeValue ? prev : toDisplay(safeValue, locale, sep),
    );
  }, [safeValue, locale, sep, allowNegative, edits]);

  // Restore the caret after each reformat so inserted/removed separators don't move it.
  useIsomorphicLayoutEffect(() => {
    if (caretRef.current === null || !inputRef.current) return;
    const pos = caretAfterNSignificant(display, caretRef.current, sep.decimal);
    inputRef.current.setSelectionRange(pos, pos);
    caretRef.current = null;
  });

  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    const caret = e.target.selectionStart ?? raw.length;
    const canonical = clampFraction(toCanonical(raw, sep, allowNegative), maxDecimals);
    // Deleting the first digit of 300,000 leaves its zeros on screen rather than collapsing them to 0, so
    // typing a replacement digit gives 400,000. Typing after a lone 0 still replaces it.
    const deleting = raw.length < display.length;
    caretRef.current = countSignificant(raw.slice(0, caret), sep);
    setDisplay(
      toDisplay(
        deleting ? clampFraction(toCanonical(raw, sep, allowNegative, true), maxDecimals) : canonical,
        locale,
        sep,
      ),
    );
    onValueChange(canonical);
    setEdits(n => n + 1);
  };

  // iOS's decimal keypad has no minus key, so a signed field gets the full keyboard there.
  const inputMode = allowNegative ? "text" : "decimal";
  return (
    <input
      ref={inputRef}
      type="text"
      inputMode={inputMode}
      value={display}
      onChange={handleChange}
      {...rest}
      onBlur={e => {
        // Leading zeros kept through an edit go once it's done.
        setDisplay(toDisplay(safeValue, locale, sep));
        rest.onBlur?.(e);
      }}
    />
  );
};
