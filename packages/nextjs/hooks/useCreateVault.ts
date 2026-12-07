import { useState } from "react";
import { encodeAbiParameters, keccak256, parseAbiParameters } from "viem";
import { usePublicClient, useWalletClient } from "wagmi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { SafeFlow, describeQueuedFlowStep } from "~~/utils/safeFlow";
import { SafeTransactionQueuedError } from "~~/utils/safeWallet";
import { notification } from "~~/utils/scaffold-eth";
import {
  MORPHO_ADAPTER_REGISTRY,
  MORPHO_VAULT_V2_FACTORY,
  getDeployedAddress,
  isMockNetwork,
} from "~~/utils/vaultContracts";

// ABIs
const VAULT_V2_FACTORY_ABI = [
  {
    name: "createVaultV2",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "owner", type: "address" },
      { name: "asset", type: "address" },
      { name: "salt", type: "bytes32" },
    ],
    outputs: [{ name: "vault", type: "address" }],
  },
  {
    name: "CreateVaultV2",
    type: "event",
    inputs: [
      { name: "owner", type: "address", indexed: false },
      { name: "asset", type: "address", indexed: false },
      { name: "salt", type: "bytes32", indexed: false },
      { name: "newVaultV2", type: "address", indexed: false },
    ],
  },
] as const;

const VAULT_V2_ABI = [
  {
    name: "setCurator",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "newCurator", type: "address" }],
    outputs: [],
  },
  {
    name: "setOwner",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "newOwner", type: "address" }],
    outputs: [],
  },
  {
    name: "setIsAllocator",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "account", type: "address" },
      { name: "isAllocator", type: "bool" },
    ],
    outputs: [],
  },
  {
    name: "setIsSentinel",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "account", type: "address" },
      { name: "isSentinel", type: "bool" },
    ],
    outputs: [],
  },
  {
    name: "setAdapterRegistry",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "registry", type: "address" }],
    outputs: [],
  },
] as const;

export interface VaultConfig {
  vaultOwner: `0x${string}`;
  vaultCurator: `0x${string}`;
  vaultAllocator: `0x${string}`;
  vaultSentinel?: `0x${string}`;
  asset?: `0x${string}`;
}

export interface VaultCreationResult {
  vaultAddress: `0x${string}`;
}

export type VaultCreationStep =
  | "idle"
  | "creating_vault"
  | "setting_curator"
  | "setting_allocator"
  | "setting_registry"
  | "setting_sentinel"
  | "transferring_curator"
  | "transferring_owner"
  | "complete"
  | "error";

/**
 * Hook for creating a Kairos Vault with Morpho Vault V2
 */
export function useCreateVault() {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { data: walletClient } = useWalletClient({ chainId: targetNetwork.id });

  const [isCreating, setIsCreating] = useState(false);
  const [currentStep, setCurrentStep] = useState<VaultCreationStep>("idle");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<VaultCreationResult | null>(null);

  const isMock = isMockNetwork(targetNetwork.id);

  const morphoFactoryAddress = isMock
    ? getDeployedAddress(targetNetwork.id, "MockVaultV2Factory")
    : MORPHO_VAULT_V2_FACTORY[targetNetwork.id];
  const adapterRegistryAddress = MORPHO_ADAPTER_REGISTRY[targetNetwork.id];
  const defaultAsset = isMock
    ? getDeployedAddress(targetNetwork.id, "MockERC20")
    : getDeployedAddress(targetNetwork.id, "USDC");

  const isSupported = !!morphoFactoryAddress;

  const createVault = async (config: VaultConfig): Promise<VaultCreationResult | null> => {
    if (!walletClient || !publicClient) {
      notification.error("Please connect your wallet");
      return null;
    }

    if (!morphoFactoryAddress) {
      notification.error("Morpho Vault V2 Factory not available on this network");
      return null;
    }

    const asset = config.asset || defaultAsset;
    if (!asset) {
      notification.error("Asset address not configured for this network");
      return null;
    }

    setIsCreating(true);
    setError(null);
    setResult(null);

    const userAddress = walletClient.account.address;
    // Safe App: every step below is its own proposal, and one queued behind other owners aborts
    // the run. The flow records each proposal so the next run resumes where it stopped instead
    // of creating a second vault (utils/safeFlow.ts); a plain wallet sends and waits as before.
    // A resumed run configures the vault with the values the original run was started with —
    // the proposals already queued were built from them, and the form resets on reload.
    const flow = new SafeFlow("createVault", publicClient, { ...config, asset });
    if (flow.resumed) {
      notification.info("Resuming the vault creation your Safe has in progress, with its original configuration...");
    }
    const run = flow.input;

    try {
      // Step 1: Create Vault via Morpho Factory
      setCurrentStep("creating_vault");
      notification.info("Creating Morpho Vault V2...");

      const createVaultReceipt = await flow.step("createVault", () => {
        const salt = keccak256(
          encodeAbiParameters(parseAbiParameters("uint256, address, uint256"), [
            BigInt(Date.now()),
            userAddress,
            BigInt(Math.floor(Math.random() * 1e9)),
          ]),
        );
        return walletClient.writeContract({
          address: morphoFactoryAddress,
          abi: VAULT_V2_FACTORY_ABI,
          functionName: "createVaultV2",
          args: [userAddress, run.asset, salt],
        });
      });

      const createVaultLog = createVaultReceipt.logs.find(log => {
        try {
          return log.address.toLowerCase() === morphoFactoryAddress.toLowerCase();
        } catch {
          return false;
        }
      });

      if (!createVaultLog) {
        throw new Error("Failed to get vault address from transaction - no factory log found");
      }

      if (!createVaultLog.data || createVaultLog.data === "0x" || createVaultLog.data.length < 258) {
        throw new Error("Failed to get vault address from transaction - invalid log data");
      }

      const data = createVaultLog.data;
      const vaultAddress = `0x${data.slice(2 + 64 + 64 + 64 + 24, 2 + 64 + 64 + 64 + 64)}` as `0x${string}`;

      if (!vaultAddress || vaultAddress.length !== 42) {
        throw new Error("Failed to parse vault address from log data");
      }

      notification.success(`Vault created at ${vaultAddress.slice(0, 10)}...`);

      // Step 2: Set temporary curator (self)
      setCurrentStep("setting_curator");
      notification.info("Setting temporary curator...");

      await flow.step("setCurator", () =>
        walletClient.writeContract({
          address: vaultAddress,
          abi: VAULT_V2_ABI,
          functionName: "setCurator",
          args: [userAddress],
        }),
      );

      // Step 3: Set allocator
      setCurrentStep("setting_allocator");
      notification.info("Setting allocator...");

      await flow.step("setAllocator", () =>
        walletClient.writeContract({
          address: vaultAddress,
          abi: VAULT_V2_ABI,
          functionName: "setIsAllocator",
          args: [userAddress, true],
        }),
      );

      // Step 4: Set adapter registry (if available)
      if (adapterRegistryAddress) {
        setCurrentStep("setting_registry");
        notification.info("Setting adapter registry...");

        await flow.step("setRegistry", () =>
          walletClient.writeContract({
            address: vaultAddress,
            abi: VAULT_V2_ABI,
            functionName: "setAdapterRegistry",
            args: [adapterRegistryAddress],
          }),
        );
      }

      // Step 5: Set sentinel (if specified)
      if (run.vaultSentinel) {
        const vaultSentinel = run.vaultSentinel;
        setCurrentStep("setting_sentinel");
        notification.info("Setting sentinel...");

        await flow.step("setSentinel", () =>
          walletClient.writeContract({
            address: vaultAddress,
            abi: VAULT_V2_ABI,
            functionName: "setIsSentinel",
            args: [vaultSentinel, true],
          }),
        );
      }

      // Step 6: Transfer allocator (if different)
      if (run.vaultAllocator.toLowerCase() !== userAddress.toLowerCase()) {
        notification.info("Updating allocator...");

        await flow.step("removeAllocator", () =>
          walletClient.writeContract({
            address: vaultAddress,
            abi: VAULT_V2_ABI,
            functionName: "setIsAllocator",
            args: [userAddress, false],
          }),
        );

        await flow.step("addFinalAllocator", () =>
          walletClient.writeContract({
            address: vaultAddress,
            abi: VAULT_V2_ABI,
            functionName: "setIsAllocator",
            args: [run.vaultAllocator, true],
          }),
        );
      }

      // Step 7: Transfer curator (if different)
      if (run.vaultCurator.toLowerCase() !== userAddress.toLowerCase()) {
        setCurrentStep("transferring_curator");
        notification.info("Transferring curator role...");

        await flow.step("transferCurator", () =>
          walletClient.writeContract({
            address: vaultAddress,
            abi: VAULT_V2_ABI,
            functionName: "setCurator",
            args: [run.vaultCurator],
          }),
        );
      }

      // Step 8: Transfer ownership (if different)
      if (run.vaultOwner.toLowerCase() !== userAddress.toLowerCase()) {
        setCurrentStep("transferring_owner");
        notification.info("Transferring ownership...");

        await flow.step("transferOwner", () =>
          walletClient.writeContract({
            address: vaultAddress,
            abi: VAULT_V2_ABI,
            functionName: "setOwner",
            args: [run.vaultOwner],
          }),
        );
      }

      // Complete
      flow.clear();
      setCurrentStep("complete");
      const finalResult: VaultCreationResult = { vaultAddress };
      setResult(finalResult);

      notification.success("Vault creation complete! You can now create adapters for specific markets.");

      return finalResult;
    } catch (err: any) {
      if (err instanceof SafeTransactionQueuedError) {
        // Not a failure: the step is waiting for the Safe's other owners, and the flow resumes
        // from it on the next run.
        setCurrentStep("error");
        const message = describeQueuedFlowStep(err);
        setError(message);
        notification.info(message, { duration: 15_000 });
        return null;
      }
      console.error("Vault creation error:", err);
      setCurrentStep("error");
      const errorMessage = err.shortMessage || err.message || "Unknown error";
      setError(errorMessage);
      notification.error(`Vault creation failed: ${errorMessage}`);
      return null;
    } finally {
      setIsCreating(false);
    }
  };

  const reset = () => {
    setIsCreating(false);
    setCurrentStep("idle");
    setError(null);
    setResult(null);
  };

  return {
    createVault,
    reset,
    isCreating,
    currentStep,
    error,
    result,
    isSupported,
    morphoFactoryAddress,
    defaultAsset,
  };
}
