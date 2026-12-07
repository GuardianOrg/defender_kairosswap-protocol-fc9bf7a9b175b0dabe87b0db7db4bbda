"use client";

import { useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { CheckIcon, DocumentDuplicateIcon } from "@heroicons/react/24/outline";
import { useReferralCount } from "~~/hooks/useReferralCount";
import { generateReferralId } from "~~/utils/referralId";

const ReferralWidget = ({ className = "mb-8" }: { className?: string }) => {
  const { address } = useAccount();
  const [rid, setRid] = useState<string>("");
  const [copied, setCopied] = useState(false);
  // Wallets whose signed Terms attestation named this code (API: users.referred_by). "—" until
  // known: a fetch error, or a 404 for a code the API has not registered yet, is not a 0.
  const { data: referralCount, isSuccess: countKnown } = useReferralCount(rid || undefined);
  const referralCountLabel = countKnown && referralCount !== null ? String(referralCount) : "—";

  useEffect(() => {
    if (address) {
      setRid(generateReferralId(address));
    }
  }, [address]);

  const referralUrl = rid ? `https://kairosswap.com?rid=${rid}` : "https://kairosswap.com";

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(referralUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy:", err);
    }
  };

  const handleLearnMore = () => {
    window.open("https://docs.kairosswap.com/kairos-quests/fellowship-quest", "_blank", "noopener,noreferrer");
  };

  if (!address) {
    return null;
  }

  return (
    <div
      className={`bg-gradient-to-r from-primary/10 to-secondary/10 rounded-lg p-4 sm:p-6 border border-primary/20 ${className}`}
    >
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div className="flex-1">
          <h2 className="text-2xl font-bold mb-2">Share Kairos with Friends</h2>
          <p className="text-sm text-base-content/70 mb-4">
            Share your unique referral link with friends and help grow the Kairos community.
          </p>
          <div className="flex flex-wrap gap-2">
            <button onClick={handleLearnMore} className="btn btn-primary btn-sm max-md:flex-1 max-md:!min-h-11">
              Learn More
            </button>
            <button
              onClick={handleCopyLink}
              className="btn btn-secondary btn-sm gap-2 max-md:flex-1 max-md:!min-h-11"
              disabled={!rid}
            >
              {copied ? (
                <>
                  <CheckIcon className="h-4 w-4" />
                  Copied!
                </>
              ) : (
                <>
                  <DocumentDuplicateIcon className="h-4 w-4" />
                  Copy Referral Link
                </>
              )}
            </button>
          </div>
        </div>
        {rid && (
          <div className="md:w-64">
            <div className="bg-base-100 rounded-lg p-4 border border-base-300">
              <p className="text-xs text-base-content/50 mb-1">Your Referral Code</p>
              <div className="flex items-center gap-2">
                <p className="font-mono text-lg font-bold text-primary break-all flex-1">{rid}</p>
                <button
                  onClick={handleCopyLink}
                  className="btn btn-ghost btn-xs gap-1 flex-shrink-0 max-md:!size-11 max-md:!p-0"
                  title="Copy referral link"
                  aria-label="Copy referral link"
                >
                  {copied ? (
                    <CheckIcon className="h-4 w-4 text-success" />
                  ) : (
                    <DocumentDuplicateIcon className="h-4 w-4" />
                  )}
                </button>
              </div>
              <p className="text-xs text-base-content/50 mt-3 mb-1">Friends referred</p>
              <p className="font-mono text-lg font-bold" aria-live="polite">
                {referralCountLabel}
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ReferralWidget;
