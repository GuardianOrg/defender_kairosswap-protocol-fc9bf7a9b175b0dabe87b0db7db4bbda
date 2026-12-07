import { useCallback, useEffect, useState } from "react";

/** Krystals waiting to be claimed above this open the claim sheet on their own, and make the header's Krystals pill call for it. */
export const KLAIM_PROMPT_MIN = 100_000;

/** Session key marking the claim prompt as seen for a wallet, so it pops once per visit, not on every page. */
const seenKey = (wallet: string) => `kairos:klaimPrompt:${wallet.toLowerCase()}`;

/**
 * The claim sheet's open state, opened once per wallet per browser session when it has more than `KLAIM_PROMPT_MIN`
 * Krystals ready to claim. `ready` is the claim verified and claimable (useKrystalsData's `hasKlaimable`), so a sheet
 * never opens on an estimate. The user can still open it any time with `setOpen(true)`.
 */
export function useKlaimPrompt(wallet: string | undefined, klaimable: number, ready: boolean) {
  const [open, setOpen] = useState(false);
  const due = Boolean(wallet) && ready && klaimable > KLAIM_PROMPT_MIN;

  useEffect(() => {
    if (!due || !wallet) return;
    let seen = false;
    try {
      seen = sessionStorage.getItem(seenKey(wallet)) === "1";
    } catch {}
    if (!seen) setOpen(true);
  }, [due, wallet]);

  const close = useCallback(() => {
    if (wallet) {
      try {
        sessionStorage.setItem(seenKey(wallet), "1");
      } catch {}
    }
    setOpen(false);
  }, [wallet]);

  return { open, setOpen, close };
}
