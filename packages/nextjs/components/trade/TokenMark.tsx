import Image from "next/image";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

/**
 * A swap token's logo, sized by its box (1em by default), for the rate cards and anywhere else the flow names the
 * token. A token without a logo gets a mint monogram disc, so a new listing never shows a hole.
 */
export const TokenMark = ({
  symbol,
  className = "h-[1em] w-[1em]",
}: {
  symbol: string | undefined;
  className?: string;
}) => {
  const src = symbol ? TOKEN_IMAGES[symbol.toLowerCase()] : undefined;
  if (src) {
    return (
      <span className={`relative inline-block shrink-0 ${className}`} aria-hidden="true">
        <Image src={src} alt="" fill sizes="32px" className="rounded-full object-contain" />
      </span>
    );
  }
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-full bg-primary/15 text-[0.55em] font-bold text-primary ${className}`}
      aria-hidden="true"
    >
      {(symbol ?? "?").slice(0, 1).toUpperCase()}
    </span>
  );
};
