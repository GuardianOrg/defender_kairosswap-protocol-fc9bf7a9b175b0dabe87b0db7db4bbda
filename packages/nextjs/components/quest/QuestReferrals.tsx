"use client";

import { useEffect, useState } from "react";
import { TINT_TEXT, pointsFormat, usdFormat } from "./questUi";
import { useAccount } from "wagmi";
import { CheckIcon } from "@heroicons/react/24/solid";
import { ConnectGate } from "~~/components/ConnectGate";
import { track } from "~~/utils/analytics";
import { boostWord } from "~~/utils/quests/playbookQuest";
import { generateReferralId, referralUrl, xShareUrl } from "~~/utils/referralId";

/** A boost as "2×", rounded down to the hundredth so it never reads higher than it is. */
export const formatBoost = (boost: number) => `${Math.floor(boost * 100 + 1e-9) / 100}×`;

/** One of the card's two numbers: a small label, a big mono figure, and a line under it. */
const Stat = ({ label, value, foot }: { label: string; value: React.ReactNode; foot?: React.ReactNode }) => (
  <div className="min-w-0 px-5 py-5">
    <p className="m-0 text-[13px] text-base-content/60">{label}</p>
    <p className="metric-value m-0 mt-2 truncate text-[30px] leading-none">{value}</p>
    <p className="m-0 mt-2 min-h-[1.25em] truncate text-[13px] leading-snug text-base-content/60">{foot}</p>
  </div>
);

/**
 * The invite card: one line, Share on X and Copy link side by side, then how many of the viewer's referrals have traded
 * $100+ this quest and the viewer's boost (one boost, from the first of them). "–" while a number isn't known, so a
 * loading or failed read never shows as zero.
 */
export const ReferralCard = ({
  referrals,
  boost,
  minFriendVolumeUsd,
  error,
}: {
  /** The viewer's referrals that traded $100+ this quest; null while unknown. */
  referrals: number | null;
  /** The viewer's boost (1 until a friend has traded the minimum); null while unknown. */
  boost: number | null;
  /** What a friend must trade this quest to count (config.referrals.minFriendVolumeUsd). */
  minFriendVolumeUsd: number;
  /** The boosts couldn't be read (the link still works). */
  error: boolean;
}) => {
  const { address } = useAccount();
  const code = address ? generateReferralId(address) : undefined;

  // The link stays off screen unless the clipboard is blocked, when it shows, selectable.
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  useEffect(() => {
    if (copied !== "yes") return;
    const t = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  if (!code)
    return (
      <div className="card items-center gap-4 p-6 text-center">
        <p className="m-0 text-[17px] text-base-content/70">Connect a wallet to get your invite link.</p>
        <ConnectGate className="btn btn-primary h-[50px] min-h-[50px] w-full max-w-xs rounded-full! text-[17px]">
          {() => null}
        </ConnectGate>
      </div>
    );

  const link = referralUrl(code, "/quest");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied("yes");
      track("Referral Link Shared", { surface: "quest", method: "copy" });
    } catch {
      setCopied("failed");
    }
  };

  return (
    <div className="card p-0">
      <div className="flex flex-col gap-4 p-5 sm:p-6">
        <p className="m-0 text-[17px] font-medium leading-snug">Enjoying Kairos? Share it with your friends! 🎉</p>
        <div className="grid grid-cols-2 gap-3">
          <a
            href={xShareUrl(link)}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-primary h-[50px] min-h-[50px] rounded-full! px-3 text-[17px]"
            onClick={() => track("Referral Link Shared", { surface: "quest", method: "x" })}
          >
            Share on X
          </a>
          <button
            type="button"
            className="btn btn-outline h-[50px] min-h-[50px] rounded-full! px-3 text-[17px]"
            onClick={copy}
          >
            {copied === "yes" ? (
              <>
                <CheckIcon className={`size-5 ${TINT_TEXT}`} aria-hidden="true" />
                Copied
              </>
            ) : (
              "Copy link"
            )}
          </button>
        </div>
        <p className="sr-only" aria-live="polite">
          {copied === "yes"
            ? "Invite link copied"
            : copied === "failed"
              ? "Couldn't copy. Select the link to copy it."
              : ""}
        </p>
        {copied === "failed" && (
          <div className="flex flex-col gap-2">
            <input
              readOnly
              value={link}
              aria-label="Your invite link"
              autoFocus
              onFocus={e => e.currentTarget.select()}
              className="input input-bordered w-full font-mono text-[13px]"
            />
            <p className="m-0 text-[13px] text-base-content/60">Couldn&apos;t copy. Select the link to copy it.</p>
          </div>
        )}
      </div>
      <div
        className="grid grid-cols-2 divide-x divide-base-content/10 border-t border-base-content/10"
        aria-busy={boost === null}
      >
        <Stat
          label="Referrals"
          value={referrals === null ? "–" : pointsFormat.format(referrals)}
          foot={`Traded ${usdFormat.format(minFriendVolumeUsd)}+`}
        />
        <Stat
          label="Boost"
          value={boost === null ? "–" : formatBoost(boost)}
          foot={boost === null ? undefined : boost > 1 ? `Points ${boostWord(boost)}` : "Not yet"}
        />
      </div>
      {error && (
        <p className="m-0 border-t border-base-content/10 px-5 py-3 text-[13px] text-base-content/60 sm:px-6">
          Your boost is updating. Your link works in the meantime.
        </p>
      )}
    </div>
  );
};
