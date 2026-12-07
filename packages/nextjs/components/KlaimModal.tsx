import { useEffect, useState } from "react";
import { useAccount, useBalance } from "wagmi";
import { getPublicClient } from "wagmi/actions";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { useScaffoldWriteContract } from "~~/hooks/scaffold-eth/useScaffoldWriteContract";
import { useGlobalState } from "~~/services/store/store";
import { wagmiConfig } from "~~/services/web3/wagmiConfig";
import { KRYSTALS_CHAIN_ID, type KrystalsClaimProof } from "~~/utils/krystals/distributor";
import { notification } from "~~/utils/scaffold-eth";
import { explainWalletRpcError } from "~~/utils/scaffold-eth/explainWalletRpcError";
import { getParsedError } from "~~/utils/scaffold-eth/getParsedError";

type KlaimModalProps = {
  isOpen: boolean;
  onClose: () => void;
  klaimableNumeric: number;
  currentDisplay: string;
  totalDisplay: string;
  /** Wallet the Krystals are minted to (the distributor mints to the leaf's account, whoever sends). */
  account: string | undefined;
  /** The wallet's verified leaf at the current root; null when there is nothing to claim. */
  claim: KrystalsClaimProof | null;
  onClaimed?: () => void;
};

const formatCompact = (num: number) =>
  new Intl.NumberFormat(undefined, {
    notation: "compact",
    compactDisplay: "short",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(num);

export const KlaimModal = ({
  isOpen,
  onClose,
  klaimableNumeric,
  currentDisplay,
  totalDisplay,
  account,
  claim,
  onClaimed,
}: KlaimModalProps) => {
  // KrystalsDistributor joins deployedContracts[8453] after its Base deploy (generateTsAbis); until then
  // the generated types don't know the name. The hook switches the wallet to Base before sending.
  const { writeContractAsync } = useScaffoldWriteContract({
    contractName: "KrystalsDistributor",
    chainId: KRYSTALS_CHAIN_ID,
  } as any);
  const [isClaiming, setIsClaiming] = useState(false);
  const setCrossChainClaimChainId = useGlobalState(s => s.setCrossChainClaimChainId);
  // A wallet request that never settles must not pin the network exemption: clear it whenever the
  // sheet closes or unmounts, which also lets the network guard bring the wallet back.
  useEffect(() => {
    if (!isOpen) setCrossChainClaimChainId(null);
    return () => setCrossChainClaimChainId(null);
  }, [isOpen, setCrossChainClaimChainId]);

  const canClaim = Boolean(account && claim) && klaimableNumeric > 0 && !isClaiming;

  // The claim is sent on Base from the connected wallet, which may only ever have held ETH on
  // mainnet. Its wallet then refuses the send with a bare "Unexpected error", so say so up front.
  const { address: sender } = useAccount();
  const { data: gasBalance } = useBalance({
    address: sender,
    chainId: KRYSTALS_CHAIN_ID,
    query: { enabled: isOpen && Boolean(sender) },
  });
  const noGasOnBase = gasBalance?.value === 0n;

  /**
   * The claim's own error toast. A wallet that cannot send on Base answers with a bare
   * "-32603 Unexpected error" that reads as a contract revert. explainWalletRpcError turns that into
   * the actual reason (no ETH on Base for gas), reading the Base balance this sheet already holds,
   * or Base itself if it isn't loaded. Real reverts and rejections keep getParsedError's wording.
   */
  const claimErrorMessage = async (error: unknown): Promise<string> => {
    const loaded = gasBalance?.value;
    const base =
      loaded === undefined
        ? getPublicClient(wagmiConfig, { chainId: KRYSTALS_CHAIN_ID })
        : { chain: { name: "Base", nativeCurrency: { symbol: "ETH" } }, getBalance: async () => loaded };
    const explained = await explainWalletRpcError(error, base, sender as `0x${string}` | undefined).catch(() => null);
    return explained ?? getParsedError(error);
  };

  const handleClaim = async () => {
    if (!account || !claim) return;
    setIsClaiming(true);
    // Production enables only mainnet; without this the app's network guard switches the wallet
    // back off Base mid-claim.
    setCrossChainClaimChainId(KRYSTALS_CHAIN_ID);
    try {
      const hash = await (writeContractAsync as any)(
        { functionName: "claim", args: [account as `0x${string}`, claim.cumulative, claim.proof] },
        { analytics: { action: "claim_krystals" }, notifyErrors: false },
      );
      // No hash: the wallet stayed off Base or the send was dropped; keep the sheet open to retry.
      if (!hash) return;
      onClaimed?.();
      onClose();
    } catch (error) {
      notification.error(await claimErrorMessage(error));
    } finally {
      setIsClaiming(false);
      setCrossChainClaimChainId(null);
    }
  };

  // A bottom sheet with the actions pinned above the home indicator below lg, a centred dialog from lg up.
  return (
    <BottomSheet
      open={isOpen}
      onClose={onClose}
      // No swipe/backdrop/Escape dismissal while the claim tx is in flight.
      dismissible={!isClaiming}
      title="You've got Krystals to Claim!"
      footer={
        // Claim is the full-width primary on top below lg; Learn more / Claim sit right-aligned from lg up.
        <div className="flex flex-col-reverse gap-2 lg:flex-row lg:justify-end lg:gap-3">
          <a
            href="https://docs.kairosswap.com/kairos-quests/time-krystals"
            target="_blank"
            rel="noreferrer"
            className="btn btn-ghost max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]"
          >
            Learn more
          </a>
          <button
            type="button"
            className="btn btn-primary max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]"
            disabled={!canClaim}
            onClick={handleClaim}
          >
            {isClaiming ? (
              <>
                <span className="loading loading-spinner loading-sm" aria-hidden="true" />
                Claiming...
              </>
            ) : (
              "Claim on Base"
            )}
          </button>
        </div>
      }
    >
      {/* Claimable Amount */}
      <div className="pt-4 pb-6 text-center lg:pt-6 lg:pb-8">
        <div className="text-xs uppercase tracking-widest opacity-70 mb-4">Claimable</div>
        <div className="text-5xl font-extrabold tabular-nums break-words">{formatCompact(klaimableNumeric)}</div>
        <p className="text-sm text-base-content/60 mt-3">Your Points become Krystals on Base, 1:1.</p>
      </div>

      {noGasOnBase && (
        <div role="alert" className="alert alert-warning mb-4 text-sm">
          <span>
            Your wallet has no ETH on Base. Claiming is a Base transaction, so bridge a little ETH to Base for gas first
            (a claim costs a fraction of a cent).
          </span>
        </div>
      )}

      {/* Stats Grid */}
      <div className="grid grid-cols-2 gap-3 lg:gap-4">
        <div className="bg-base-300/50 rounded-2xl p-4">
          <div className="text-xs opacity-70 mb-2">Current</div>
          <div className="text-lg font-semibold tabular-nums break-words">{currentDisplay}</div>
        </div>
        <div className="bg-base-300/50 rounded-2xl p-4">
          <div className="text-xs opacity-70 mb-2">Total</div>
          <div className="text-lg font-semibold tabular-nums break-words">{totalDisplay}</div>
        </div>
      </div>
    </BottomSheet>
  );
};
