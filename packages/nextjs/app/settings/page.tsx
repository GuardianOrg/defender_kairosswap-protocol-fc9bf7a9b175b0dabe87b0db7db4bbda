"use client";

import { NextPage } from "next";
import { useAccount } from "wagmi";
import { Cog6ToothIcon } from "@heroicons/react/24/outline";
import { ConnectGate } from "~~/components/ConnectGate";
import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useAllowanceGate } from "~~/utils/swapMarkets";
import { getDeployedAddress } from "~~/utils/vaultContracts";

const Settings: NextPage = () => {
  const { address: connectedAddress } = useAccount();
  const { targetNetwork } = useTargetNetwork();

  // Get SwapCore contract address for approval
  const chainId = String(targetNetwork.id);
  const swapCoreAddress = (deployedContracts as any)[chainId]?.SwapCore?.address as `0x${string}` | undefined;
  // USDC of the ACTIVE network (contracts/externalContracts.ts), not a fixed Base address —
  // on the mainnet-only prod build the latter read a nonexistent allowance.
  const usdcAddress = getDeployedAddress(targetNetwork.id, "USDC");

  // Check USDC allowance and get approval function
  const { allowance, approveMax, isApproving } = useAllowanceGate(
    usdcAddress,
    connectedAddress,
    swapCoreAddress,
    Number(targetNetwork.id),
  );

  const allowanceLabel =
    allowance !== undefined
      ? BigInt(allowance as any) === 2n ** 256n - 1n
        ? "Unlimited"
        : `${(Number(allowance) / 1e6).toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })} USDC`
      : "--";

  const handleApprove = async () => {
    try {
      await approveMax();
    } catch (error) {
      console.error("Approval failed:", error);
    }
  };

  return (
    <div className="container mx-auto px-4 py-8 max-w-4xl">
      <h1 className="text-4xl font-bold mb-8">Settings</h1>

      {!connectedAddress ? (
        <>
          {/* Below lg: a native empty state with the connect action in thumb reach. */}
          <div className="flex min-h-[calc(100dvh-15rem-var(--app-bottom-inset))] flex-col lg:hidden">
            <div className="flex flex-1 flex-col items-center justify-center pb-10 text-center">
              <span className="mb-4 grid size-16 place-items-center rounded-2xl bg-primary/10 text-primary">
                <Cog6ToothIcon className="size-8" aria-hidden="true" />
              </span>
              <h2 className="text-xl font-semibold tracking-[-0.01em] [font-family:inherit]!">Connect your wallet</h2>
              <p className="mt-2 max-w-xs text-[15px] leading-snug text-base-content/60">
                Connect a wallet to review or change the USDC it has approved for Kairos.
              </p>
            </div>
            <ConnectGate className="w-full h-[50px] min-h-[50px] text-base" gateConnectedState={false}>
              {() => null}
            </ConnectGate>
          </div>
          <div className="card bg-base-200 shadow-xl hidden lg:flex">
            <div className="card-body">
              <p className="text-center text-gray-500">Please connect your wallet to view settings.</p>
            </div>
          </div>
        </>
      ) : (
        <div className="space-y-6">
          {/* Phones/tablets: iOS Settings-style group — caption, inset rows, footnote, full-width action. */}
          <section className="lg:hidden" aria-labelledby="settings-usdc-approval">
            <h2
              id="settings-usdc-approval"
              className="px-4 pb-2 font-sans text-[13px] font-normal uppercase tracking-wide text-base-content/60"
            >
              USDC Approval
            </h2>
            <div className="rounded-2xl bg-base-content/[0.04]">
              <div className="flex min-h-12 items-center justify-between gap-4 px-4 py-3">
                <span className="text-[17px]">Approved amount</span>
                <span className="min-w-0 text-right text-[17px] font-semibold tabular-nums text-primary [overflow-wrap:anywhere]">
                  {allowanceLabel}
                </span>
              </div>
            </div>
            <p className="px-4 pt-2 text-[13px] leading-snug text-base-content/60">
              The USDC you&apos;ve approved for the Kairos contract when adding collateral or placing a trade.
            </p>
            <button
              className="btn btn-primary mt-6 w-full min-h-[50px] text-base"
              onClick={handleApprove}
              disabled={isApproving}
            >
              {isApproving ? "Approving..." : "Approve Unlimited USDC"}
            </button>
            <p className="px-4 pt-2 text-[13px] leading-snug text-base-content/60">
              Lets you add collateral or trade without approving each time. You can lower or revoke it in your wallet at
              any time by setting it to 0.
            </p>
          </section>

          {/* USDC Approval Section */}
          <div className="card bg-base-200 shadow-xl hidden lg:flex">
            <div className="card-body">
              <h2 className="card-title text-2xl mb-4">USDC Approval</h2>

              <div className="space-y-4">
                <div>
                  <div className="text-sm text-gray-500 mb-2">Current Approved Amount</div>
                  <div className="text-4xl font-bold text-primary [overflow-wrap:anywhere]">{allowanceLabel}</div>
                  <div className="text-sm text-gray-500 mt-2">
                    This is the amount of USDC you&apos;ve approved for the Kairos contract when adding collateral or
                    placing a trade.
                  </div>
                </div>

                <div className="divider"></div>

                <div>
                  <h3 className="font-semibold mb-2">Modify Approval</h3>
                  <p className="text-sm text-gray-500 mb-4">
                    Click the button below to approve unlimited USDC. This allows you to add collateral or place trades
                    without needing to approve each time. You can modify this amount in your wallet or revoke the
                    approval altogether by setting it to 0.
                  </p>
                  <button className="btn btn-primary" onClick={handleApprove} disabled={isApproving}>
                    {isApproving ? "Approving..." : "Approve USDC"}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Future Settings Sections */}
          {/* You can add more settings sections here */}
        </div>
      )}
    </div>
  );
};

export default Settings;
