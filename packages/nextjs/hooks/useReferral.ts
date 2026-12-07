import { useEffect } from "react";
import { captureReferralFromLocation } from "~~/utils/referralId";

/**
 * Hook to handle referral tracking.
 *
 * Captures the referral ID (`rid`) from the URL on page load and saves it to localStorage
 * (utils/referralId `captureReferralFromLocation`). That value is later
 * consumed by the Terms acceptance sync (see hooks/useTermsAcceptanceSync), which folds the referrer into the
 * signed EIP-712 attestation so a single wallet signature cryptographically binds the referral
 * to the address's owner; the API stores it as `users.referred_by`. A wallet that had already
 * signed the Terms without a referrer signs a separate referral message instead
 * (hooks/useReferralAttach → POST /referral/attach), which fills `referred_by` only when empty.
 * There is no unsigned referral write.
 */
export function useReferral() {
  // Capture referral ID from URL on mount
  useEffect(() => {
    captureReferralFromLocation();
  }, []);
}
