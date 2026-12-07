import { useState } from "react";
import { parseUnits } from "viem";
import { useAccount } from "wagmi";
import { useScaffoldReadContract } from "~~/hooks/scaffold-eth/useScaffoldReadContract";
import { useScaffoldWriteContract } from "~~/hooks/scaffold-eth/useScaffoldWriteContract";
import { notification } from "~~/utils/scaffold-eth";

/**
 * kUSD per faucet click: enough for an order book order (10,000 kUSD minimum) or a swap. The token caps each
 * wallet on-chain (MockERC20.MAX_MINT_PER_ADDRESS, 10M kUSD on Sepolia), so this is 100 clicks a wallet.
 */
export const FAUCET_MINT_KUSD = 100_000;
const MINT_AMOUNT = parseUnits(String(FAUCET_MINT_KUSD), 6);

export const useMintDevToken = () => {
  const [isMinting, setIsMinting] = useState(false);
  const { address: connectedAddress } = useAccount();

  const { writeContractAsync: writeMockERC20Async } = useScaffoldWriteContract({
    contractName: "MockERC20",
  });

  // Check if minting is allowed before attempting
  const { data: isMintingAllowed } = useScaffoldReadContract({
    contractName: "MockERC20",
    functionName: "isMintingAllowed" as any,
    args: connectedAddress ? [connectedAddress, MINT_AMOUNT] : undefined,
    // Per-user mint gate with no post-mint refetch — keep it live (dev/test token only).
    watch: true,
  } as any);

  // Get remaining mint allowance for user
  const { data: remainingAllowance } = useScaffoldReadContract({
    contractName: "MockERC20",
    functionName: "getRemainingMintAllowance" as any,
    args: connectedAddress ? [connectedAddress] : undefined,
    // Per-user allowance with no post-mint refetch — keep it live (dev/test token only).
    watch: true,
  } as any);

  const handleMint = async () => {
    if (!connectedAddress) {
      notification.error("Please connect your wallet first");
      return;
    }

    // Check if minting is allowed
    if ((isMintingAllowed as unknown) === false) {
      notification.error("Minting is currently paused or you've reached your limit");
      return;
    }

    try {
      setIsMinting(true);

      await writeMockERC20Async({
        functionName: "mint",
        args: [connectedAddress, MINT_AMOUNT],
      });

      // Set localStorage to remember user has minted
      localStorage.setItem("hasMinted", "true");

      notification.success(`Minted ${FAUCET_MINT_KUSD.toLocaleString()} kUSD`);
      return true; // Return success status
    } catch (error) {
      console.error("Minting failed:", error);

      // Provide more specific error messages
      if (error instanceof Error) {
        if (error.message.includes("Exceeds max mint per transaction")) {
          notification.error("Mint amount exceeds maximum per transaction");
        } else if (error.message.includes("Would exceed max total supply")) {
          notification.error("Maximum total supply reached");
        } else if (error.message.includes("Would exceed max mint per address")) {
          notification.error("This wallet has minted its kUSD limit");
        } else if (error.message.includes("Pausable: paused")) {
          notification.error("Minting is currently paused");
        } else {
          notification.error("Failed to mint tokens. Please try again.");
        }
      } else {
        notification.error("Failed to mint tokens. Please try again.");
      }

      return false; // Return failure status
    } finally {
      setIsMinting(false);
    }
  };

  return {
    isMinting,
    connectedAddress,
    handleMint,
    isMintingAllowed,
    remainingAllowance,
  };
};
