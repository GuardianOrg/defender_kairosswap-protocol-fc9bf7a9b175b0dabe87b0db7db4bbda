"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useAccount } from "wagmi";
import { useReferral } from "~~/hooks/useReferral";
import { generateReferralId, xShareUrl } from "~~/utils/referralId";
import { isGetStartedPath } from "~~/utils/trade/urlState";

const ShareWithFriendsBanner = () => {
  const { address } = useAccount();
  const pathname = usePathname() ?? "/";
  const [rid, setRid] = useState<string>("");

  // Handle referral tracking
  useReferral();

  useEffect(() => {
    if (address) {
      setRid(generateReferralId(address));
    }
  }, [address]);

  // Not on /get-started: a share prompt above a newcomer's first trade pushes the flow down and sits over its success
  // moment, which deliberately offers no Share beside "See it in Portfolio".
  if (!address || isGetStartedPath(pathname)) {
    return null;
  }

  const referralUrl = rid ? `https://kairosswap.com?rid=${rid}` : "https://kairosswap.com";
  const shareUrl = xShareUrl(referralUrl);

  // Desktop only: on phones and tablets a promo strip above every screen reads as web clutter, and the
  // Portfolio screen's referral card already offers sharing. Hidden with CSS so useReferral still runs.
  return (
    <div className="hidden lg:block lg:sticky lg:top-0 bg-base-200 z-[15]">
      <div className="container mx-auto px-4 py-2">
        <div className="text-sm flex items-center justify-center gap-2">
          Enjoying Kairos? Share it with your friends! 🎉{" "}
          <a href={shareUrl} target="_blank" rel="noopener noreferrer" className="btn btn-primary btn-sm">
            Share on X ➳
          </a>
        </div>
      </div>
    </div>
  );
};

export default ShareWithFriendsBanner;
