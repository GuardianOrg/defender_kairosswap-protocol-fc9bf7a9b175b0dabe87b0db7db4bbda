import { useCallback, useState } from "react";
import { encodeAbiParameters, parseAbiParameters, parseEther } from "viem";
import { usePublicClient, useWalletClient } from "wagmi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { ADAPTER_CREATED_EVENT_ABI, VAULT_ADAPTER_MGMT_ABI } from "~~/utils/abis";
import { SafeFlow, describeQueuedFlowStep } from "~~/utils/safeFlow";
import { SafeTransactionQueuedError } from "~~/utils/safeWallet";
import { notification } from "~~/utils/scaffold-eth";
import {
  KAIROS_BUYER_ADAPTER_FACTORY,
  KAIROS_MARKET_ADAPTER_FACTORY,
  getDeployedAddress,
  isMockNetwork,
} from "~~/utils/vaultContracts";

export type AdapterType = "buyer" | "market";

export type AdapterCreationStep =
  | "idle"
  | "creating_adapter"
  | "adding_adapter"
  | "setting_caps"
  | "complete"
  | "error";

export interface AdapterCreationResult {
  adapterAddress: `0x${string}`;
  marketId: `0x${string}`;
}

const ADAPTER_CONFIG: Record<
  AdapterType,
  {
    label: string;
    prodAddresses: Record<number, `0x${string}`>;
    deployedName: string;
    createAdapterAbi: readonly object[];
  }
> = {
  buyer: {
    label: "Buyer Adapter",
    prodAddresses: KAIROS_BUYER_ADAPTER_FACTORY,
    deployedName: "KairosBuyerAdapterFactory",
    createAdapterAbi: [
      {
        name: "createAdapter",
        type: "function",
        stateMutability: "nonpayable",
        inputs: [
          { name: "vault", type: "address" },
          { name: "asset", type: "address" },
          { name: "maxTrackedSwaps", type: "uint256" },
          { name: "marketId", type: "bytes32" },
        ],
        outputs: [{ name: "adapter", type: "address" }],
      },
      ...ADAPTER_CREATED_EVENT_ABI,
    ] as const,
  },
  market: {
    label: "LP Adapter",
    prodAddresses: KAIROS_MARKET_ADAPTER_FACTORY,
    deployedName: "KairosMarketAdapterFactory",
    createAdapterAbi: [
      {
        name: "createAdapter",
        type: "function",
        stateMutability: "nonpayable",
        inputs: [
          { name: "vault", type: "address" },
          { name: "asset", type: "address" },
          { name: "marketId", type: "bytes32" },
        ],
        outputs: [{ name: "adapter", type: "address" }],
      },
      ...ADAPTER_CREATED_EVENT_ABI,
    ] as const,
  },
};

export function useCreateAdapter(adapterType: AdapterType) {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { data: walletClient } = useWalletClient({ chainId: targetNetwork.id });

  const [isCreating, setIsCreating] = useState(false);
  const [step, setStep] = useState<AdapterCreationStep>("idle");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AdapterCreationResult | null>(null);

  const config = ADAPTER_CONFIG[adapterType];
  const isMock = isMockNetwork(targetNetwork.id);

  const factoryAddress = isMock
    ? getDeployedAddress(targetNetwork.id, config.deployedName)
    : config.prodAddresses[targetNetwork.id];

  const defaultAsset = isMock
    ? getDeployedAddress(targetNetwork.id, "MockERC20")
    : getDeployedAddress(targetNetwork.id, "USDC");

  const createAdapter = useCallback(
    async (
      vaultAddress: `0x${string}`,
      marketId: `0x${string}`,
      options?: { asset?: `0x${string}`; maxTrackedSwaps?: number },
    ): Promise<AdapterCreationResult | null> => {
      if (!walletClient || !publicClient) {
        notification.error("Please connect your wallet");
        return null;
      }

      if (!factoryAddress) {
        notification.error(`${config.label} Factory not available on this network`);
        return null;
      }

      const adapterAsset = options?.asset || defaultAsset;
      if (!adapterAsset) {
        notification.error("Asset address not configured for this network");
        return null;
      }

      setIsCreating(true);
      setError(null);
      setResult(null);

      // Safe App: each step is its own proposal; the flow records them so a run aborted by a
      // proposal queued behind other owners resumes here instead of creating a second adapter
      // (utils/safeFlow.ts). A plain wallet sends and waits as before. A resumed run uses the
      // asset and swap limit the original run was started with, since its proposals were.
      const flow = new SafeFlow(`createAdapter:${adapterType}:${vaultAddress}:${marketId}`, publicClient, {
        asset: adapterAsset,
        maxTrackedSwaps: options?.maxTrackedSwaps ?? 50,
      });
      if (flow.resumed) {
        notification.info(
          `Resuming the ${config.label.toLowerCase()} creation your Safe has in progress, with its original configuration...`,
        );
      }
      const run = flow.input;

      try {
        // Step 1: Create Adapter
        setStep("creating_adapter");
        notification.info(`Creating ${config.label.toLowerCase()}...`);

        const args =
          adapterType === "buyer"
            ? [vaultAddress, run.asset, BigInt(run.maxTrackedSwaps), marketId]
            : [vaultAddress, run.asset, marketId];

        const receipt = await flow.step("createAdapter", () =>
          walletClient.writeContract({
            address: factoryAddress,
            abi: config.createAdapterAbi as any,
            functionName: "createAdapter",
            args,
          }),
        );

        const adapterLog = receipt.logs.find(log => log.address.toLowerCase() === factoryAddress.toLowerCase());

        if (!adapterLog || !adapterLog.topics[2]) {
          throw new Error("Failed to get adapter address from transaction");
        }

        const adapterAddress = `0x${adapterLog.topics[2].slice(26)}` as `0x${string}`;
        notification.success(`${config.label} created at ${adapterAddress.slice(0, 10)}...`);

        // Step 2: Add adapter to vault
        setStep("adding_adapter");
        notification.info("Adding adapter to vault...");

        await flow.step("addAdapter", () =>
          walletClient.writeContract({
            address: vaultAddress,
            abi: VAULT_ADAPTER_MGMT_ABI,
            functionName: "addAdapter",
            args: [adapterAddress],
          }),
        );

        // Step 3: Set caps
        setStep("setting_caps");
        notification.info("Setting allocation caps...");

        const adapterIdData = encodeAbiParameters(parseAbiParameters("string, address"), ["this", adapterAddress]);
        const maxCap = BigInt(2) ** BigInt(128) - BigInt(1);

        try {
          await flow.step("increaseAbsoluteCap", () =>
            walletClient.writeContract({
              address: vaultAddress,
              abi: VAULT_ADAPTER_MGMT_ABI,
              functionName: "increaseAbsoluteCap",
              args: [adapterIdData, maxCap],
            }),
          );

          await flow.step("increaseRelativeCap", () =>
            walletClient.writeContract({
              address: vaultAddress,
              abi: VAULT_ADAPTER_MGMT_ABI,
              functionName: "increaseRelativeCap",
              args: [adapterIdData, parseEther("1")],
            }),
          );
        } catch (capError) {
          // A cap proposal waiting on the Safe's other owners is not a failed cap.
          if (capError instanceof SafeTransactionQueuedError) throw capError;
          console.warn("Cap setting failed (may need manual configuration):", capError);
          notification.warning("Caps may need manual configuration");
        }

        // Complete
        flow.clear();
        setStep("complete");
        const adapterResult: AdapterCreationResult = { adapterAddress, marketId };
        setResult(adapterResult);
        notification.success(`${config.label} created and configured!`);
        return adapterResult;
      } catch (err: any) {
        if (err instanceof SafeTransactionQueuedError) {
          // Not a failure: the step is waiting for the Safe's other owners, and the flow
          // resumes from it on the next run.
          setStep("error");
          const message = describeQueuedFlowStep(err);
          setError(message);
          notification.info(message, { duration: 15_000 });
          return null;
        }
        console.error(`${config.label} creation error:`, err);
        setStep("error");
        const errorMessage = err.shortMessage || err.message || "Unknown error";
        setError(errorMessage);
        notification.error(`${config.label} creation failed: ${errorMessage}`);
        return null;
      } finally {
        setIsCreating(false);
      }
    },
    [walletClient, publicClient, factoryAddress, defaultAsset, adapterType, config],
  );

  const reset = () => {
    setIsCreating(false);
    setStep("idle");
    setError(null);
    setResult(null);
  };

  return {
    createAdapter,
    reset,
    isCreating,
    step,
    error,
    result,
    factoryAddress,
    defaultAsset,
  };
}
