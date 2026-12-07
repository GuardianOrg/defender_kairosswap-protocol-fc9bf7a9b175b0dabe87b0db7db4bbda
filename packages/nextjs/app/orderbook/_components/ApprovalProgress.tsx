/**
 * A CTA's content while a USDC approval is under way: in the wallet and mining, then mined and waiting for the
 * allowance read to show it. Says so in words, so the button never reads as asking for a second approval.
 */
export const ApprovalProgress = ({ confirming }: { confirming: boolean }) => (
  <>
    <span className="loading loading-spinner loading-sm" />
    {confirming ? "Confirming approval…" : "Approving USDC…"}
  </>
);
