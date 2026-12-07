import Link from "next/link";

export type TradeFooterProps = {
  /**
   * Which exit line it ends on: `flow` (the intro and steps 1-4) "Done this before? Browse all markets →", `review`
   * and `success` "Browse all markets →".
   */
  variant?: "flow" | "review" | "success";
};

const EXIT: Record<NonNullable<TradeFooterProps["variant"]>, string> = {
  flow: "Done this before? Browse all markets →",
  review: "Browse all markets →",
  success: "Browse all markets →",
};

/**
 * The page's small print under the flow: the access and liquidation notice, word for word as everywhere else on the
 * site (fixed decision 5: it is not reworded here), and the way out to the full market list on /markets (every market
 * and term, each with the full order form). Left-aligned, never centred or shrunk; the notice and the exit sit on
 * separate lines on phones.
 */
export const TradeFooter = ({ variant = "flow" }: TradeFooterProps) => (
  <footer className="ts-footer">
    <div className="ts-footer__notes">
      <p>
        Not available to U.S. persons (including U.S.-organised entities) or in other restricted regions. Leveraged
        positions can be liquidated before expiry.
      </p>
    </div>
    <Link href="/markets" className="ts-footer__exit" data-analytics="get_started_markets" data-cta="markets">
      {EXIT[variant]}
    </Link>
  </footer>
);
