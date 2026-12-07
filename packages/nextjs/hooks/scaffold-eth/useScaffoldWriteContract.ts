import { useEffect, useRef, useState } from "react";
import { MutateOptions } from "@tanstack/react-query";
import { Abi, ExtractAbiFunctionNames } from "abitype";
import { Config, UseWriteContractParameters, useAccount, useConfig, useSwitchChain, useWriteContract } from "wagmi";
import { WriteContractErrorType, WriteContractReturnType } from "wagmi/actions";
import { WriteContractVariables } from "wagmi/query";
import { useSelectedNetwork } from "~~/hooks/scaffold-eth";
import { useDeployedContractInfo, useTransactor } from "~~/hooks/scaffold-eth";
import { trackTx } from "~~/utils/analytics";
import { isSafeConnector, safeWrongNetworkMessage } from "~~/utils/safeWallet";
import { AllowedChainIds, notification } from "~~/utils/scaffold-eth";
import {
  ContractAbi,
  ContractName,
  ScaffoldWriteContractOptions,
  ScaffoldWriteContractVariables,
  UseScaffoldWriteConfig,
  simulateContractWriteAndNotifyError,
} from "~~/utils/scaffold-eth/contract";

type ScaffoldWriteContractReturnType<TContractName extends ContractName> = Omit<
  ReturnType<typeof useWriteContract>,
  "writeContract" | "writeContractAsync"
> & {
  isMining: boolean;
  writeContractAsync: <
    TFunctionName extends ExtractAbiFunctionNames<ContractAbi<TContractName>, "nonpayable" | "payable">,
  >(
    variables: ScaffoldWriteContractVariables<TContractName, TFunctionName>,
    options?: ScaffoldWriteContractOptions,
  ) => Promise<WriteContractReturnType | undefined>;
  writeContract: <TFunctionName extends ExtractAbiFunctionNames<ContractAbi<TContractName>, "nonpayable" | "payable">>(
    variables: ScaffoldWriteContractVariables<TContractName, TFunctionName>,
    options?: Omit<ScaffoldWriteContractOptions, "onBlockConfirmation" | "blockConfirmations">,
  ) => void;
};

export function useScaffoldWriteContract<TContractName extends ContractName>(
  config: UseScaffoldWriteConfig<TContractName>,
): ScaffoldWriteContractReturnType<TContractName>;
/**
 * @deprecated Use object parameter version instead: useScaffoldWriteContract({ contractName: "SwapCore" })
 */
export function useScaffoldWriteContract<TContractName extends ContractName>(
  contractName: TContractName,
  writeContractParams?: UseWriteContractParameters,
): ScaffoldWriteContractReturnType<TContractName>;

/**
 * Wrapper around wagmi's useWriteContract hook which automatically loads (by name) the contract ABI and address from
 * the contracts present in deployedContracts.ts & externalContracts.ts corresponding to targetNetworks configured in scaffold.config.ts
 * @param contractName - name of the contract to be written to
 * @param config.chainId - optional chainId that is configured with the scaffold project to make use for multi-chain interactions.
 * @param writeContractParams - wagmi's useWriteContract parameters
 */
export function useScaffoldWriteContract<TContractName extends ContractName>(
  configOrName: UseScaffoldWriteConfig<TContractName> | TContractName,
  writeContractParams?: UseWriteContractParameters,
): ScaffoldWriteContractReturnType<TContractName> {
  const finalConfig =
    typeof configOrName === "string"
      ? { contractName: configOrName, writeContractParams, chainId: undefined }
      : (configOrName as UseScaffoldWriteConfig<TContractName>);
  const { contractName, chainId, writeContractParams: finalWriteContractParams } = finalConfig;

  const wagmiConfig = useConfig();

  useEffect(() => {
    if (typeof configOrName === "string") {
      console.warn(
        "Using `useScaffoldWriteContract` with a string parameter is deprecated. Please use the object parameter version instead.",
      );
    }
  }, [configOrName]);

  const { address, chain: accountChain, connector } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const writeTx = useTransactor();
  const [isMining, setIsMining] = useState(false);
  // Synchronous re-entrancy lock. `isMining` is React state — the disabled re-render lags the
  // click — and the wallet prompt sits behind an optional network switch plus the simulate
  // preflight (up to PREFLIGHT_DEADLINE_MS), so a second click in that window used to run the
  // whole pipeline again: two preflights, two wallet prompts, and on a fast wallet two sends.
  // The ref flips before the first await, so the duplicate is dropped on entry.
  const inFlight = useRef(false);

  const wagmiContractWrite = useWriteContract(finalWriteContractParams);

  const selectedNetwork = useSelectedNetwork(chainId);

  const { data: deployedContractData } = useDeployedContractInfo({
    contractName,
    chainId: selectedNetwork.id as AllowedChainIds,
  });

  const wrongNetworkMessage = `Wallet is connected to the wrong network. Please switch to ${selectedNetwork.name}`;

  // The wallet must sit on the network whose contract address we're about to use. Note that
  // wagmi leaves `chain` undefined on a network this app doesn't configure at all — a
  // CONNECTED wallet on an unsupported network is not a disconnected one, and used to be told
  // "Please connect your wallet" on every click while its address sat in the header. Only a
  // missing address means not connected; any other mismatch asks the wallet to switch (the
  // same policy useAllowanceGate applies before an approve) and fails loud if it declines.
  const ensureWalletOnSelectedNetwork = async (): Promise<boolean> => {
    if (!address) {
      notification.error("Please connect your wallet");
      return false;
    }
    if (accountChain?.id === selectedNetwork.id) return true;
    // A Safe exists on one chain and its connector cannot switch — say so instead of
    // failing the switch and reporting it as a wallet on the wrong network.
    if (isSafeConnector(connector)) {
      notification.error(safeWrongNetworkMessage(accountChain?.name, selectedNetwork.name));
      return false;
    }
    try {
      await switchChainAsync({ chainId: selectedNetwork.id });
      return true;
    } catch (switchError) {
      console.error("[useScaffoldWriteContract] wallet network switch failed:", switchError);
      notification.error(wrongNetworkMessage);
      return false;
    }
  };

  const sendContractWriteAsyncTx = async <
    TFunctionName extends ExtractAbiFunctionNames<ContractAbi<TContractName>, "nonpayable" | "payable">,
  >(
    variables: ScaffoldWriteContractVariables<TContractName, TFunctionName>,
    options?: ScaffoldWriteContractOptions,
  ) => {
    if (!deployedContractData) {
      notification.error("Target Contract is not deployed, did you forget to run `yarn deploy`?");
      return;
    }

    // Reject rather than resolve `undefined`: callers run their success path (clear the
    // input, refetch, animate) on a resolved promise without checking for a hash, so a
    // dropped duplicate must look like the failure it is, not like a sent transaction.
    if (inFlight.current) {
      throw new Error(
        `A ${contractName}.${String(variables.functionName)} transaction is already in progress — wait for it to finish.`,
      );
    }
    inFlight.current = true;
    setIsMining(true);
    try {
      if (!(await ensureWalletOnSelectedNetwork())) return;

      const {
        blockConfirmations,
        onBlockConfirmation,
        analytics: analyticsOption,
        notifyErrors,
        ...mutateOptions
      } = options || {};
      // Every write is labelled; call sites add the product and market, the function name is the fallback.
      const analytics = analyticsOption ?? { action: String(variables.functionName) };

      const writeContractObject = {
        abi: deployedContractData.abi as Abi,
        address: deployedContractData.address,
        // Pin the simulate + write to the selected network so wagmi refuses a wrong-chain send
        // even if the wallet flips networks between the check above and the prompt.
        chainId: selectedNetwork.id,
        ...variables,
      } as WriteContractVariables<Abi, string, any[], Config, number>;

      if (!finalConfig?.disableSimulate) {
        try {
          await simulateContractWriteAndNotifyError({
            wagmiConfig,
            writeContractParams: writeContractObject,
            notifyErrors,
          });
        } catch (error) {
          // Caught before the wallet opens (quote moved, liquidity, balance): the transactor never sees it.
          trackTx("Failed", analytics, { reason: "precheck" });
          throw error;
        }
      }

      const makeWriteWithParams = () =>
        wagmiContractWrite.writeContractAsync(
          writeContractObject,
          mutateOptions as
            | MutateOptions<
                WriteContractReturnType,
                WriteContractErrorType,
                WriteContractVariables<Abi, string, any[], Config, number>,
                unknown
              >
            | undefined,
        );
      const writeTxResult = await writeTx(makeWriteWithParams, {
        blockConfirmations,
        onBlockConfirmation,
        analytics,
        notifyErrors,
      });

      return writeTxResult;
    } finally {
      inFlight.current = false;
      setIsMining(false);
    }
  };

  const sendContractWriteTx = <
    TContractName extends ContractName,
    TFunctionName extends ExtractAbiFunctionNames<ContractAbi<TContractName>, "nonpayable" | "payable">,
  >(
    variables: ScaffoldWriteContractVariables<TContractName, TFunctionName>,
    options?: Omit<ScaffoldWriteContractOptions, "onBlockConfirmation" | "blockConfirmations">,
  ) => {
    if (!deployedContractData) {
      notification.error("Target Contract is not deployed, did you forget to run `yarn deploy`?");
      return;
    }
    // Synchronous path — can't await a wallet switch, so report the mismatch accurately.
    if (!address) {
      notification.error("Please connect your wallet");
      return;
    }
    if (accountChain?.id !== selectedNetwork.id) {
      notification.error(wrongNetworkMessage);
      return;
    }

    wagmiContractWrite.writeContract(
      {
        abi: deployedContractData.abi as Abi,
        address: deployedContractData.address,
        chainId: selectedNetwork.id,
        ...variables,
      } as WriteContractVariables<Abi, string, any[], Config, number>,
      options as
        | MutateOptions<
            WriteContractReturnType,
            WriteContractErrorType,
            WriteContractVariables<Abi, string, any[], Config, number>,
            unknown
          >
        | undefined,
    );
  };

  return {
    ...wagmiContractWrite,
    isMining,
    // Overwrite wagmi's writeContactAsync
    writeContractAsync: sendContractWriteAsyncTx,
    // Overwrite wagmi's writeContract
    writeContract: sendContractWriteTx,
  };
}
