"use client";

import React, { useState } from "react";
import { useScaffoldWriteContract } from "~~/hooks/scaffold-eth";
import { fx } from "~~/services/fx/fx";

interface ClaimPaymentsWidgetProps {
  swapIds: string[];
  disabled?: boolean;
}

const ClaimPaymentsWidget: React.FC<ClaimPaymentsWidgetProps> = ({ swapIds, disabled = false }) => {
  const [isMakingPayment, setIsMakingPayment] = useState(false);

  // Handle makePayment function call
  const { writeContractAsync: makePaymentAsync } = useScaffoldWriteContract({ contractName: "SwapCore" });

  const handleMakePayment = async () => {
    if (swapIds.length === 0 || isMakingPayment) return;

    setIsMakingPayment(true);

    try {
      // Batch settle all swapIds in a single call. No market (only the swap ids are passed in) and no
      // product (Markets or Predict).
      const hash = await makePaymentAsync(
        {
          functionName: "makePayment",
          args: [swapIds] as any,
        },
        { analytics: { action: "settle" } },
      );

      // Success - the hook will handle notifications. No hash: queued in a Safe, nothing settled yet.
      if (hash) fx.celebrate("claimed");
    } catch (error) {
      console.error("Failed to settle swaps:", error);
      // Error handling is done by the hook
    } finally {
      setIsMakingPayment(false);
    }
  };

  const getButtonText = () => {
    if (disabled) {
      return "No Swaps to Claim";
    }
    if (isMakingPayment) {
      return "Processing...";
    }
    return "Claim Payments";
  };

  return (
    <div className="card">
      <div className="card-body">
        <h2 className="card-title">Claim Payments</h2>
        <p className="text-sm text-gray-500">
          Settle {swapIds.length} expired swap{swapIds.length > 1 ? "s" : ""}. This will release your collateral +/- any
          payments owed.
        </p>
        <button
          className="btn btn-primary w-fit px-8 max-sm:w-full max-sm:h-[3.25rem] max-sm:text-base"
          onClick={handleMakePayment}
          disabled={isMakingPayment || disabled}
        >
          {getButtonText()}
        </button>
      </div>
    </div>
  );
};

export default ClaimPaymentsWidget;
