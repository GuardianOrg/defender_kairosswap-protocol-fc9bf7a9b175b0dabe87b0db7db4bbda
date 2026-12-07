"use client";

import React, { useEffect, useState } from "react";
import Modal from "~~/components/Modal";

interface UnknownMarketModalProps {
  isOpen: boolean;
  onClose: () => void;
  chainId: number;
  marketId: string;
}

export const unknownMarketAckKey = (chainId: number, marketId: string) =>
  `kairos:ackUnknownMarket:${chainId}:${marketId.toLowerCase()}`;

const UnknownMarketModal: React.FC<UnknownMarketModalProps> = ({ isOpen, onClose, chainId, marketId }) => {
  const [isChecked, setIsChecked] = useState(false);

  // Reset the checkbox each time the modal opens so re-opening via the banner
  // forces a fresh acknowledgement.
  useEffect(() => {
    if (isOpen) setIsChecked(false);
  }, [isOpen]);

  const handleContinue = () => {
    if (!isChecked) return;
    try {
      sessionStorage.setItem(unknownMarketAckKey(chainId, marketId), "1");
    } catch {}
    onClose();
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Unknown Market"
      size="md"
      dismissible={false}
      footer={
        <div className="flex lg:justify-end">
          <button
            className="btn btn-primary max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]"
            disabled={!isChecked}
            onClick={handleContinue}
          >
            Continue
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        <p className="text-base-content/80">
          Anyone can deploy a market on this protocol. This market is not in the default list shown by this app. You
          arrived here via a direct link. Kairos does not review, endorse, or guarantee any market. Verify the
          market&apos;s parameters, oracles, and counterparties yourself before interacting.
        </p>

        <label className="label cursor-pointer justify-start gap-3">
          <input
            type="checkbox"
            className="checkbox checkbox-error"
            checked={isChecked}
            onChange={e => setIsChecked(e.target.checked)}
          />
          <span className="label-text">I understand this is an Unknown Market.</span>
        </label>
      </div>
    </Modal>
  );
};

export default UnknownMarketModal;
