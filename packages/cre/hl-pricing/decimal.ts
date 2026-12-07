export const WAD = 10n ** 18n;
const WAD_DECIMALS = 18n;
const MAX_EXPONENT = 64n;

/**
 * Signed decimal string, plain or in exponent form (`1.25e-05`, as JSON numbers and CSV floats
 * print), → WAD bigint. Digits beyond 18 decimals are truncated toward zero.
 */
export function parseDecimalWad(value: string): bigint {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value.trim());
  if (!match) throw new Error(`not a decimal number: ${value}`);
  const [, sign, whole, fraction = "", exponent = "0"] = match;
  const exp = BigInt(exponent);
  if (exp > MAX_EXPONENT || exp < -MAX_EXPONENT) throw new Error(`exponent out of range: ${value}`);

  const digits = BigInt(whole + fraction);
  const shift = exp - BigInt(fraction.length) + WAD_DECIMALS;
  const magnitude = shift >= 0n ? digits * 10n ** shift : digits / 10n ** -shift;
  return sign === "-" ? -magnitude : magnitude;
}

/** Percent string (`7.44` = 7.44%) → WAD fraction (0.0744e18). */
export const parsePercentWad = (value: string): bigint => parseDecimalWad(value) / 100n;
