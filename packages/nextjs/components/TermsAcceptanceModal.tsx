"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useAccount, useDisconnect } from "wagmi";
import Modal from "~~/components/Modal";
import { useTermsGateStore } from "~~/services/store/termsGateStore";
import { ATTESTATION_STATEMENT, RISK_ACKNOWLEDGMENT } from "~~/utils/termsAttestation";

/**
 * Terms acceptance gate. Mounted once globally; driven by `useTermsGateStore`. Opened for a
 * connected wallet with no acceptance of the current Terms on record (see
 * hooks/useTermsGateEnforcement) — cancelling disconnects the wallet rather than leaving it
 * connected un-accepted.
 */
const TermsAcceptanceModal = () => {
  const isOpen = useTermsGateStore(s => s.isOpen);
  const accept = useTermsGateStore(s => s.accept);
  const cancel = useTermsGateStore(s => s.cancel);
  const { disconnect } = useDisconnect();
  // The acceptance belongs to the connected address; the gate only opens for one.
  const { address } = useAccount();
  const [isChecked, setIsChecked] = useState(false);
  const [isCertified, setIsCertified] = useState(false);

  // Reset both checkboxes each time the modal opens so re-opening requires fresh ticks.
  useEffect(() => {
    if (isOpen) {
      setIsChecked(false);
      setIsCertified(false);
    }
  }, [isOpen]);

  const handleAgree = () => {
    if (!isChecked || !isCertified) return;
    if (!address) {
      cancel();
      return;
    }
    accept(address);
  };

  const handleCancel = () => {
    // Only ever shown to a connected wallet: cancelling must revoke the connection,
    // otherwise it would stay connected without having accepted.
    disconnect();
    cancel();
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleCancel}
      title="Terms of Service"
      size="md"
      dismissible={true}
      footer={
        // Full-width, primary on top below lg (pinned above the home indicator); right-aligned from lg up.
        <div className="flex flex-col-reverse gap-2 lg:flex-row lg:justify-end">
          <button
            className="btn btn-ghost max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]"
            onClick={handleCancel}
            type="button"
          >
            Cancel
          </button>
          <button
            className="btn btn-primary max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]"
            disabled={!isChecked || !isCertified}
            onClick={handleAgree}
            type="button"
          >
            Agree &amp; Connect
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        <p className="text-base-content/80">
          The Kairos Protocol is non-custodial — we do not control your private keys. {RISK_ACKNOWLEDGMENT}
        </p>

        <label className="label w-full cursor-pointer items-start justify-start gap-3">
          <input
            type="checkbox"
            className="checkbox checkbox-primary mt-0.5 shrink-0"
            checked={isChecked}
            onChange={e => setIsChecked(e.target.checked)}
          />
          <span className="label-text min-w-0 flex-1 whitespace-normal break-words leading-snug">
            I have read and agree to the{" "}
            <Link href="/terms" target="_blank" className="link link-primary">
              Terms of Service
            </Link>{" "}
            and{" "}
            <Link href="/privacy" target="_blank" className="link link-primary">
              Privacy Policy
            </Link>
            .
          </span>
        </label>

        <label className="label w-full cursor-pointer items-start justify-start gap-3">
          <input
            type="checkbox"
            className="checkbox checkbox-primary mt-0.5 shrink-0"
            checked={isCertified}
            onChange={e => setIsCertified(e.target.checked)}
          />
          <span className="label-text min-w-0 flex-1 whitespace-normal break-words leading-snug">
            {ATTESTATION_STATEMENT}
          </span>
        </label>

        <p className="text-sm text-base-content/60">
          {/* Neutral phrasing: in the enforcement path the wallet is ALREADY connected and the
              signature prompt fires immediately on Agree — "after you connect" would be wrong. */}
          Your wallet will ask you to sign this attestation before you can use Kairos. Signing is free — it is not a
          transaction and creates no public record.
        </p>
      </div>
    </Modal>
  );
};

export default TermsAcceptanceModal;
