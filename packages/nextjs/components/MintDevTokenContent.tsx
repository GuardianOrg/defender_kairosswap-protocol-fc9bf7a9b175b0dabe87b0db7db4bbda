"use client";

import React from "react";
import Link from "next/link";
import { formatUnits } from "viem";
import { useWalletClient } from "wagmi";
import { RainbowKitCustomConnectButton } from "~~/components/scaffold-eth";
import { useDeployedContractInfo, useScaffoldReadContract } from "~~/hooks/scaffold-eth";
import { FAUCET_MINT_KUSD, useMintDevToken } from "~~/hooks/useMintDevToken";

interface MintDevTokenContentProps {
  onMintSuccess?: () => void;
}

const MintDevTokenContent: React.FC<MintDevTokenContentProps> = ({ onMintSuccess }) => {
  const { isMinting, connectedAddress, handleMint, remainingAllowance } = useMintDevToken();
  const { data: walletClient } = useWalletClient();
  const { data: mockERC20Info } = useDeployedContractInfo("MockERC20");

  // Read token information from contract
  const { data: decimals } = useScaffoldReadContract({
    contractName: "MockERC20",
    functionName: "decimals",
    query: { staleTime: Infinity },
  });

  const { data: symbol } = useScaffoldReadContract({
    contractName: "MockERC20",
    functionName: "symbol",
    query: { staleTime: Infinity },
  });

  const { data: name } = useScaffoldReadContract({
    contractName: "MockERC20",
    functionName: "name",
    query: { staleTime: Infinity },
  });

  const handleMintClick = async () => {
    const success = await handleMint();
    if (success && onMintSuccess) {
      onMintSuccess();
    }
  };

  const addTokenToWallet = async () => {
    if (!walletClient || !mockERC20Info?.address || !decimals || !symbol || !name) return;

    try {
      await walletClient.request({
        method: "wallet_watchAsset",
        params: {
          type: "ERC20",
          options: {
            address: mockERC20Info.address, // MockERC20 contract address from deployed contracts
            symbol: Array.isArray(symbol) ? symbol[0] : String(symbol), // Token symbol from contract
            decimals: Number(decimals), // Token decimals from contract
            image: "https://kairosswap.com/logo.svg", // Optional: token image
          },
        },
      });
    } catch (error) {
      console.error("Failed to add token to wallet:", error);
    }
  };

  const remaining = typeof remainingAllowance === "bigint" ? Number(formatUnits(remainingAllowance, 6)) : undefined;
  const exhausted = remaining !== undefined && remaining < FAUCET_MINT_KUSD;

  return (
    <div className="text-center space-y-6">
      <div className="space-y-2">
        <h2 className="text-2xl font-bold text-primary">Get test kUSD</h2>
        <p className="text-base-content/70">
          Mint {FAUCET_MINT_KUSD.toLocaleString()} kUSD at a time to trade the Sepolia markets and order book. kUSD is a
          test token with no value.
        </p>
      </div>
      <div className="space-y-3">
        {!connectedAddress ? (
          <RainbowKitCustomConnectButton />
        ) : (
          <>
            <button
              onClick={handleMintClick}
              disabled={isMinting || exhausted}
              className="btn btn-primary btn-lg w-full"
            >
              {isMinting ? (
                <span className="loading loading-spinner loading-sm" />
              ) : (
                `Mint ${FAUCET_MINT_KUSD.toLocaleString()} kUSD`
              )}
            </button>
            {remaining !== undefined && (
              <p className="text-sm text-base-content/60">
                {exhausted
                  ? "This wallet has minted its kUSD limit."
                  : `This wallet can mint ${remaining.toLocaleString()} kUSD more.`}
              </p>
            )}
            <button onClick={addTokenToWallet} className="btn btn-outline btn-sm w-full">
              Add kUSD to wallet
            </button>
          </>
        )}
        <p className="text-sm text-base-content/60">
          You also need Sepolia ETH for gas, from a{" "}
          <a
            href="https://www.alchemy.com/faucets/ethereum-sepolia"
            target="_blank"
            rel="noopener noreferrer"
            className="link link-primary"
          >
            Sepolia faucet
          </a>
          .
        </p>
        <p className="text-sm text-warning">
          By connecting your wallet or using the services, you agree to the{" "}
          <Link href="https://kairosswap.com/terms/" className="underline" target="_blank">
            Kairos Terms of Service.
          </Link>
        </p>
      </div>
    </div>
  );
};

export default MintDevTokenContent;
