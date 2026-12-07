"use client";

import React, { useEffect, useMemo, useState } from "react";
import type { NextPage } from "next";
import { type Abi, isAddress, zeroAddress } from "viem";
import { useAccount, usePublicClient, useReadContract } from "wagmi";
import Modal from "~~/components/Modal";
import PositionsTableWidget, { type NetAmountData, type PositionWithMarket } from "~~/components/PositionsTableWidget";
import { AddressInput } from "~~/components/scaffold-eth";
import deployedContracts from "~~/contracts/deployedContracts";
import { useScaffoldWriteContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { type SwapEntity, type WrappedSwapEntity, useSwaps, useWrappedSwaps } from "~~/hooks/useIndexer";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { swapEntityToPosition } from "~~/utils/swapEntity";
import { type MarketData, processMarketData } from "~~/utils/swapMarkets";

type ContractInfo = { address: string; abi: readonly unknown[] };
type ContractsMap = Record<string, Record<string, ContractInfo>>;

// Indexer lag after a mined tx: re-poll until the change shows up, then stop.
const REFRESH_DELAYS_MS = [1_500, 3_000, 5_000, 10_000];

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const NFTWrapperPage: NextPage = () => {
  const { address: connectedAddress } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const chain = indexerChainName(targetNetwork);

  const { swapCore, wrapper } = useMemo(() => {
    const contracts = deployedContracts as ContractsMap;
    const chainContracts = contracts[String(targetNetwork.id)];
    return { swapCore: chainContracts?.SwapCore, wrapper: chainContracts?.SwapPositionWrapper };
  }, [targetNetwork.id]);

  const [processingSwapId, setProcessingSwapId] = useState<string | null>(null);
  const [isAuthorizing, setIsAuthorizing] = useState(false);
  const [sendTarget, setSendTarget] = useState<{ swapId: string; tokenId: string } | null>(null);
  const [recipient, setRecipient] = useState("");
  const [markets, setMarkets] = useState<{ marketId: string; marketData: MarketData }[]>([]);
  const [netAmounts, setNetAmounts] = useState<Record<string, NetAmountData>>({});
  const [isLoadingNetAmounts, setIsLoadingNetAmounts] = useState(false);
  const [currentBlockTimestamp, setCurrentBlockTimestamp] = useState<number | null>(null);

  const { writeContractAsync: writeSwapCore } = useScaffoldWriteContract({ contractName: "SwapCore" });
  const { writeContractAsync: writeWrapper } = useScaffoldWriteContract({ contractName: "SwapPositionWrapper" });

  // Wrapper authorization in SwapCore — only wrap() needs it (the wrapper takes custody of the swap).
  const {
    data: isAuthorizedData,
    isLoading: isCheckingAuth,
    refetch: refetchAuth,
  } = useReadContract({
    address: swapCore?.address as `0x${string}` | undefined,
    abi: swapCore?.abi as Abi | undefined,
    functionName: "isAuthorized",
    args: [connectedAddress, wrapper?.address],
    chainId: targetNetwork.id,
    query: { enabled: !!connectedAddress && !!swapCore?.address && !!wrapper?.address },
  });
  const isAuthorized = isAuthorizedData === true;

  // Swaps the wallet owns directly (unwrapped) and swaps it holds as wrapper NFTs.
  const {
    data: directData,
    isLoading: isLoadingDirect,
    refetch: refetchDirect,
  } = useSwaps({ chain, buyer: connectedAddress, status: "open" });
  const {
    data: wrappedData,
    isLoading: isLoadingWrapped,
    error: wrappedError,
    refetch: refetchWrapped,
  } = useWrappedSwaps({ chain, owner: connectedAddress });

  const tokenIdBySwap = useMemo(
    () => new Map((wrappedData ?? []).map(s => [s.swapId.toLowerCase(), s.tokenId])),
    [wrappedData],
  );

  // One list for the table: unwrapped positions plus NFT-held ones. A swap that was just wrapped
  // can linger in the direct query until the indexer catches up — the wrapped row wins.
  const positions: PositionWithMarket[] = useMemo(() => {
    const direct = (directData?.items ?? []).filter(s => !tokenIdBySwap.has(s.swapId.toLowerCase()));
    return [...direct, ...(wrappedData ?? [])].map(entity => {
      const swap = swapEntityToPosition(entity);
      // While wrapped, the indexer's `buyer` is the wrapper contract; the NFT holder is the owner.
      if ("tokenId" in entity && connectedAddress) swap.userAddress = connectedAddress;
      return { marketId: entity.marketId, swapId: entity.swapId, swap };
    });
  }, [directData, wrappedData, tokenIdBySwap, connectedAddress]);

  const marketIdsKey = useMemo(() => [...new Set(positions.map(p => p.marketId))].sort().join(","), [positions]);

  // Market params (term, rate type, token) for every market the table shows.
  useEffect(() => {
    if (!publicClient || !swapCore?.address || !marketIdsKey) {
      setMarkets([]);
      return;
    }
    let cancelled = false;
    const marketIds = marketIdsKey.split(",");
    Promise.all(
      marketIds.map(async marketId => {
        try {
          const raw = await publicClient.readContract({
            address: swapCore.address as `0x${string}`,
            abi: swapCore.abi as Abi,
            functionName: "markets",
            args: [marketId as `0x${string}`],
          });
          const marketData = processMarketData(raw as any);
          return marketData ? { marketId, marketData } : null;
        } catch {
          return null;
        }
      }),
    ).then(results => {
      if (!cancelled) setMarkets(results.filter((m): m is { marketId: string; marketData: MarketData } => !!m));
    });
    return () => {
      cancelled = true;
    };
  }, [publicClient, swapCore, marketIdsKey]);

  // Chain time drives Open/Expired classification and the expiry countdown.
  useEffect(() => {
    if (!publicClient) return;
    let cancelled = false;
    const fetchBlockTimestamp = async () => {
      try {
        const block = await publicClient.getBlock();
        if (!cancelled) setCurrentBlockTimestamp(Number(block.timestamp));
      } catch {
        if (!cancelled) setCurrentBlockTimestamp(prev => prev ?? Math.floor(Date.now() / 1000));
      }
    };
    fetchBlockTimestamp();
    const id = setInterval(fetchBlockTimestamp, targetNetwork.id === 31337 ? 12_000 : 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [publicClient, targetNetwork.id]);

  // Live net amounts for open swaps (P&L in the row details panel).
  const openSwapIdsKey = useMemo(
    () =>
      positions
        .filter(p => !p.swap.settled)
        .map(p => p.swapId)
        .sort()
        .join(","),
    [positions],
  );
  useEffect(() => {
    if (!publicClient || !swapCore?.address || !openSwapIdsKey) {
      setNetAmounts({});
      return;
    }
    let cancelled = false;
    setIsLoadingNetAmounts(true);
    Promise.all(
      openSwapIdsKey.split(",").map(async swapId => {
        try {
          const { result } = await publicClient.simulateContract({
            address: swapCore.address as `0x${string}`,
            abi: swapCore.abi as Abi,
            functionName: "getFreshSwapNetAmount",
            args: [swapId as `0x${string}`],
          });
          const [netAmount, netRecipient] = result as readonly [bigint, number];
          return [swapId, { netAmount, netRecipient: Number(netRecipient) }] as const;
        } catch {
          return null;
        }
      }),
    ).then(results => {
      if (cancelled) return;
      setNetAmounts(Object.fromEntries(results.filter(r => r !== null)));
      setIsLoadingNetAmounts(false);
    });
    return () => {
      cancelled = true;
    };
  }, [publicClient, swapCore, openSwapIdsKey]);

  // Run a wrapper tx for one row, then re-poll the indexer until `isDone` sees the result, so the
  // row moves (wrapped ↔ unwrapped, or gone) instead of flickering back to its old state.
  const runRowAction = async (
    swapId: string,
    send: () => Promise<unknown>,
    isDone: (direct: SwapEntity[], wrapped: WrappedSwapEntity[]) => boolean,
  ) => {
    setProcessingSwapId(swapId);
    try {
      const txHash = await send();
      if (!txHash) return;
      for (const delay of REFRESH_DELAYS_MS) {
        await new Promise(r => setTimeout(r, delay));
        const [direct, wrapped] = await Promise.all([refetchDirect(), refetchWrapped()]);
        if (isDone(direct?.items ?? [], wrapped.data ?? [])) return;
      }
    } catch (e) {
      // useScaffoldWriteContract already surfaced the error as a notification.
      console.error("Wrapper transaction failed:", e);
    } finally {
      setProcessingSwapId(null);
    }
  };

  const isWrappedIn = (swapId: string, wrapped: WrappedSwapEntity[]) => wrapped.some(s => sameId(s.swapId, swapId));

  const handleWrap = (swapId: string) =>
    runRowAction(
      swapId,
      () => writeWrapper({ functionName: "wrap", args: [swapId as `0x${string}`] }),
      (_, wrapped) => isWrappedIn(swapId, wrapped),
    );

  const handleUnwrap = (swapId: string, tokenId: string) =>
    runRowAction(
      swapId,
      () => writeWrapper({ functionName: "unwrap", args: [BigInt(tokenId)] }),
      (direct, wrapped) => !isWrappedIn(swapId, wrapped) && direct.some(s => sameId(s.swapId, swapId)),
    );

  const handleRedeem = (swapId: string, tokenId: string) =>
    runRowAction(
      swapId,
      async () => {
        // A settlement whose token transfer failed parks the payout in SwapCore escrow, and
        // redeem() reverts (EscrowPending) until it is pulled into the wrapper — claim it first.
        if (publicClient && swapCore?.address) {
          const escrowed = (await publicClient.readContract({
            address: swapCore.address as `0x${string}`,
            abi: swapCore.abi as Abi,
            functionName: "escrowedCollateral",
            args: [swapId as `0x${string}`],
          })) as bigint;
          if (escrowed > 0n) {
            const claimTx = await writeWrapper({ functionName: "claimEscrow", args: [BigInt(tokenId)] });
            if (!claimTx) return undefined;
          }
        }
        return writeWrapper({ functionName: "redeem", args: [BigInt(tokenId)] });
      },
      (_, wrapped) => !isWrappedIn(swapId, wrapped),
    );

  const handleSend = async () => {
    if (!sendTarget || !connectedAddress) return;
    const { swapId, tokenId } = sendTarget;
    const to = recipient as `0x${string}`;
    setSendTarget(null);
    setRecipient("");
    await runRowAction(
      swapId,
      () =>
        // safeTransferFrom is overloaded (3/4 args); the cast picks the 3-arg form the typed helper can't narrow to.
        writeWrapper({
          functionName: "safeTransferFrom",
          args: [connectedAddress, to, BigInt(tokenId)],
        } as any),
      (_, wrapped) => !isWrappedIn(swapId, wrapped),
    );
  };

  const handleSetAuthorization = async (authorize: boolean) => {
    if (!wrapper?.address) return;
    setIsAuthorizing(true);
    try {
      await writeSwapCore({
        functionName: "setAuthorization",
        args: [wrapper.address as `0x${string}`, authorize],
      });
      await refetchAuth();
    } catch (e) {
      console.error("Authorization update failed:", e);
    } finally {
      setIsAuthorizing(false);
    }
  };

  const recipientError = !recipient
    ? null
    : !isAddress(recipient)
      ? "Enter a valid address or ENS name"
      : recipient.toLowerCase() === zeroAddress
        ? "Cannot send to the zero address"
        : connectedAddress && recipient.toLowerCase() === connectedAddress.toLowerCase()
          ? "This NFT is already in your wallet"
          : null;
  const canSend = !!recipient && !recipientError;

  const renderActions = ({ swapId, swap }: PositionWithMarket) => {
    const tokenId = tokenIdBySwap.get(swapId.toLowerCase());
    const isProcessing = processingSwapId === swapId;
    const isBusy = processingSwapId !== null;
    const spinner = <span className="loading loading-spinner loading-xs"></span>;
    const isClosed = swap.settled || !!swap.liquidated || swap.isEarlyExit;

    if (tokenId) {
      return (
        <>
          {isClosed ? (
            // Settled while wrapped: the payout sits in the wrapper until the holder redeems (burns) the NFT.
            <button
              className="btn btn-sm btn-success"
              onClick={() => handleRedeem(swapId, tokenId)}
              disabled={isBusy}
              title="Burn the NFT and claim the settled payout"
            >
              {isProcessing ? spinner : "Redeem"}
            </button>
          ) : (
            <button
              className="btn btn-sm btn-outline btn-error"
              onClick={() => handleUnwrap(swapId, tokenId)}
              disabled={isBusy}
              title="Burn the NFT and take back direct ownership of the swap"
            >
              {isProcessing ? spinner : "Unwrap"}
            </button>
          )}
          <button
            className="btn btn-sm btn-outline"
            onClick={() => setSendTarget({ swapId, tokenId })}
            disabled={isBusy}
            title="Transfer this NFT to another wallet"
          >
            Send
          </button>
        </>
      );
    }

    return (
      <>
        <Tip tip={!isAuthorized ? "Authorize the wrapper above to wrap positions" : undefined}>
          <button
            className="btn btn-sm btn-primary"
            onClick={() => handleWrap(swapId)}
            disabled={!isAuthorized || isBusy || isClosed}
          >
            {isProcessing ? spinner : "Wrap"}
          </button>
        </Tip>
        <Tip tip="Wrap this position as an NFT to send it">
          <button className="btn btn-sm btn-outline" disabled>
            Send
          </button>
        </Tip>
      </>
    );
  };

  const renderIdTag = ({ swapId }: PositionWithMarket) => {
    const tokenId = tokenIdBySwap.get(swapId.toLowerCase());
    return tokenId ? <span className="badge badge-primary badge-sm ml-1">NFT #{tokenId}</span> : null;
  };

  // Not connected
  if (!connectedAddress) {
    return (
      <div className="container mx-auto px-4 py-8">
        <div className="text-center">
          <h1 className="text-4xl font-bold mb-4">NFT Position Wrapper</h1>
          <p className="text-base-content/60 mb-8">Connect your wallet to wrap swap positions as NFTs</p>
          <div className="bg-base-200 p-8 rounded-lg max-w-md mx-auto">
            <p className="text-sm text-base-content/50">Wrapping positions as NFTs enables:</p>
            <ul className="text-sm text-base-content/60 mt-2 space-y-1 text-left">
              <li>- Transfer via standard ERC721</li>
              <li>- List on NFT marketplaces</li>
              <li>- Use as collateral in DeFi</li>
              <li>- View in any wallet</li>
            </ul>
          </div>
        </div>
      </div>
    );
  }

  // Wrapper not deployed
  if (swapCore?.address && !wrapper?.address) {
    return (
      <div className="container mx-auto px-4 py-8">
        <div className="text-center">
          <h1 className="text-4xl font-bold mb-4">NFT Position Wrapper</h1>
          <div className="alert alert-warning max-w-md mx-auto">
            <span>SwapPositionWrapper contract is not deployed on this network yet.</span>
          </div>
        </div>
      </div>
    );
  }

  const hasUnwrapped = positions.some(p => !tokenIdBySwap.has(p.swapId.toLowerCase()));

  const authorizationBar = (
    <div className="mb-4 space-y-3">
      <div className="flex flex-col gap-3 border border-base-content/10 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">Wrapper Authorization</span>
            {isCheckingAuth ? (
              <span className="loading loading-spinner loading-xs"></span>
            ) : (
              <span className={`badge badge-sm ${isAuthorized ? "badge-success" : "badge-warning"}`}>
                {isAuthorized ? "Authorized" : "Not Authorized"}
              </span>
            )}
          </div>
          <p className="text-xs text-base-content/60 mt-1">
            {isAuthorized
              ? "The wrapper can take custody of positions you wrap. Revoking only blocks new wraps — positions already wrapped stay NFTs."
              : "Authorize the wrapper to wrap your positions as NFTs."}
          </p>
        </div>
        {!isCheckingAuth &&
          (isAuthorized ? (
            <button
              className="btn btn-sm btn-outline btn-error w-full sm:w-auto"
              onClick={() => handleSetAuthorization(false)}
              disabled={isAuthorizing}
            >
              {isAuthorizing ? <span className="loading loading-spinner loading-xs"></span> : "Revoke"}
            </button>
          ) : (
            <button
              className="btn btn-sm btn-primary w-full sm:w-auto"
              onClick={() => handleSetAuthorization(true)}
              disabled={isAuthorizing}
            >
              {isAuthorizing ? <span className="loading loading-spinner loading-xs"></span> : "Authorize Wrapper"}
            </button>
          ))}
      </div>
      {hasUnwrapped && (
        <div className="alert alert-warning text-sm">
          <span>
            Wrapping transfers control of the position to the NFT. Any operators you authorized in SwapCore will no
            longer be able to manage it — whoever holds the NFT controls unwrap, early exit, and redeem.
          </span>
        </div>
      )}
    </div>
  );

  return (
    <div className="container mx-auto px-4 py-8">
      {/* Header */}
      <div className="mb-8">
        <h1 className="text-4xl font-bold mb-2">NFT Position Wrapper</h1>
        <p className="text-base-content/60">
          Wrap your swap positions as ERC721 NFTs for transferability and DeFi composability
        </p>
      </div>

      {wrappedError && (
        <div className="alert alert-error mb-4">
          <span>Failed to load wrapped positions. Please try again.</span>
          <button className="btn btn-sm btn-ghost" onClick={() => refetchWrapped()}>
            Retry
          </button>
        </div>
      )}

      <PositionsTableWidget
        markets={markets}
        title="Your Positions"
        positions={positions}
        netAmounts={netAmounts}
        referenceRate={null}
        referenceRateRaw={null}
        currentBlockTimestamp={currentBlockTimestamp}
        isLoadingPositions={(isLoadingDirect && !directData) || isLoadingWrapped}
        isLoadingNetAmounts={isLoadingNetAmounts}
        isLoadingReferenceRate={false}
        renderActions={renderActions}
        renderIdTag={renderIdTag}
        banner={authorizationBar}
      />

      {/* Info Section */}
      <div className="mt-8 grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="card bg-base-100 shadow">
          <div className="card-body">
            <h3 className="font-bold">Wrap</h3>
            <p className="text-sm text-base-content/50">
              Convert your swap position to an ERC721 NFT. The NFT represents ownership of the position.
            </p>
          </div>
        </div>
        <div className="card bg-base-100 shadow">
          <div className="card-body">
            <h3 className="font-bold">Send</h3>
            <p className="text-sm text-base-content/50">
              Once wrapped, transfer the NFT like any other. The underlying position ownership transfers automatically.
            </p>
          </div>
        </div>
        <div className="card bg-base-100 shadow">
          <div className="card-body">
            <h3 className="font-bold">Unwrap</h3>
            <p className="text-sm text-base-content/50">
              Convert the NFT back to direct position ownership. Burns the NFT and restores normal access.
            </p>
          </div>
        </div>
      </div>

      <Modal
        isOpen={!!sendTarget}
        onClose={() => {
          setSendTarget(null);
          setRecipient("");
        }}
        title={sendTarget ? `Send NFT #${sendTarget.tokenId}` : "Send NFT"}
        footer={
          <div className="flex justify-end gap-2">
            <button
              className="btn btn-ghost"
              onClick={() => {
                setSendTarget(null);
                setRecipient("");
              }}
            >
              Cancel
            </button>
            <button className="btn btn-primary" onClick={handleSend} disabled={!canSend}>
              Send
            </button>
          </div>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-base-content/70">
            The recipient becomes the owner of this swap position and can unwrap, exit or redeem it. This cannot be
            undone.
          </p>
          <AddressInput value={recipient} onChange={setRecipient} placeholder="Recipient address or ENS" />
          {recipientError && <p className="text-xs text-error">{recipientError}</p>}
        </div>
      </Modal>
    </div>
  );
};

// Disabled buttons don't fire hover events, so the tooltip lives on a wrapper.
function Tip({ tip, children }: { tip?: string; children: React.ReactNode }) {
  if (!tip) return <>{children}</>;
  return (
    <span className="tooltip tooltip-left" data-tip={tip}>
      {children}
    </span>
  );
}

export default NFTWrapperPage;
