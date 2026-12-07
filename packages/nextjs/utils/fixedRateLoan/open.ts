/**
 * Sign-and-send for AaveFixedRateLoanRouter.openFixedRateLoan — one transaction that supplies the collateral,
 * borrows on Aave and buys the swap. Everything the router cannot do for the user is a gasless signature:
 *
 *   borrowing on the user's behalf  → Aave `delegationWithSig` (skipped if a delegation already covers it)
 *   collateral pull                 → native ETH (nothing) | existing allowance (nothing) | EIP-2612 permit |
 *                                     Permit2 (if the user already approved Permit2 for the token)
 *
 * Only a non-permit token without a Permit2 approval needs a one-time exact-amount approval transaction first.
 * A Safe cannot produce ecrecover signatures, so it gets one atomic Safe batch: [approve, approveDelegation, open].
 */
import { useEffect, useMemo, useState } from "react";
import { AAVE_DEBT_TOKEN_ABI, COLLATERAL_AUTH, FIXED_RATE_LOAN_ROUTER_ABI, PERMIT_TOKEN_ABI } from "../aave/abis";
import { CollateralOption, PERMIT2_ADDRESS } from "../aave/addresses";
import { getFixedRateLoanRouter } from "./markets";
import {
  Address,
  ContractFunctionArgs,
  Hash,
  Hex,
  TransactionReceipt,
  domainSeparator,
  encodeFunctionData,
  erc20Abi,
  zeroAddress,
} from "viem";
import {
  useAccount,
  useBalance,
  useBytecode,
  useConfig,
  usePublicClient,
  useReadContracts,
  useSignTypedData,
  useSwitchChain,
} from "wagmi";
import { writeContract } from "wagmi/actions";
import { useTransactor } from "~~/hooks/scaffold-eth";
import { trackTx } from "~~/utils/analytics";
import { getSafeAppsSdk, isSafeConnector, safeWrongNetworkMessage } from "~~/utils/safeWallet";
import { notification } from "~~/utils/scaffold-eth";
import { simulateContractWriteAndNotifyError } from "~~/utils/scaffold-eth/contract";
import { extractErrorCode } from "~~/utils/scaffold-eth/friendlyError";

/** Signatures and the router call share one deadline window. */
const DEADLINE_SECONDS = 30 * 60;
/** buySwap may poke oracles, so gas varies call to call — pad the estimate. */
const GAS_PAD_PCT = 125n;

export interface OpenLoanRequest {
  /** Omit (or amount 0) to borrow against collateral already on Aave. */
  collateral?: { option: CollateralOption; amount: bigint };
  borrowAsset: Address;
  debtToken: Address;
  borrowAmount: bigint;
  marketId: Hex;
  notional: bigint;
  rateBound: bigint;
  maxTotalIn: bigint;
  minHealthFactorWad: bigint;
}

export type CollateralPath = "none" | "native" | "allowance" | "permit" | "permit2" | "approve";

export interface OpenLoanPlan {
  collateralPath: CollateralPath;
  needsDelegation: boolean;
  /** How the delegation is granted: a signature, or (unverifiable signing domain) an on-chain approveDelegation. */
  delegationPath: "none" | "sign" | "tx";
  /** Wallet can't cover the collateral. */
  insufficientBalance: boolean;
  isSafe: boolean;
  /**
   * A smart-contract wallet (not Safe, not an EIP-7702 EOA). Aave's delegationWithSig and EIP-2612 verify with
   * ecrecover only, so such wallets authorize with on-chain approvals instead of signatures.
   */
  isContractWallet: boolean;
  /** Set when this wallet can't use the flow at all (shown instead of the action). */
  unsupportedReason: string | undefined;
  /** Reads settled for the current request. */
  isReady: boolean;
}

const DELEGATION_TYPES = {
  DelegationWithSig: [
    { name: "delegatee", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

const PERMIT_TYPES = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

const PERMIT2_TYPES = {
  PermitTransferFrom: [
    { name: "permitted", type: "TokenPermissions" },
    { name: "spender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
  TokenPermissions: [
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
  ],
} as const;

/** Unordered Permit2 nonce: 248 random bits (a fresh word+bit, never reused). */
const randomPermit2Nonce = (): bigint => {
  const bytes = new Uint8Array(31);
  crypto.getRandomValues(bytes);
  return BigInt(`0x${Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")}`);
};

const EMPTY_SIG = { deadline: 0n, signature: "0x" as Hex };
type OpenLoanArgs = ContractFunctionArgs<typeof FIXED_RATE_LOAN_ROUTER_ABI, "payable", "openFixedRateLoan">;
type CollateralSigArg = OpenLoanArgs[2];
const EMPTY_COLLATERAL_SIG: CollateralSigArg = {
  kind: COLLATERAL_AUTH.Allowance,
  nonce: 0n,
  deadline: 0n,
  signature: "0x",
};

export const useOpenFixedRateLoan = ({
  chainId,
  request,
  analytics,
}: {
  chainId: number;
  request: OpenLoanRequest | undefined;
  /** Labels the transaction events: the marketLabel() the loan locks, and the action (default `open_loan`). */
  analytics?: { market?: string; action?: string };
}) => {
  const { address: user, chain: walletChain, connector } = useAccount();
  const wagmiConfig = useConfig();
  const publicClient = usePublicClient({ chainId });
  const { switchChainAsync } = useSwitchChain();
  const { signTypedDataAsync } = useSignTypedData();
  const writeTx = useTransactor();
  const router = getFixedRateLoanRouter(chainId);
  const isSafe = isSafeConnector(connector);

  const loanAction = analytics?.action ?? "open_loan";
  const txOptions = (action: string) => ({ analytics: { product: "borrow_fixed", action, market: analytics?.market } });

  // Account code: empty = EOA; 0xef0100… = EIP-7702 delegated EOA (ecrecover still works); anything else = a
  // contract wallet that can't produce the signatures this flow relies on.
  const { data: accountCode } = useBytecode({ address: user, chainId, query: { enabled: !!user && !isSafe } });
  const isContractWallet =
    !isSafe && !!accountCode && accountCode !== "0x" && !accountCode.toLowerCase().startsWith("0xef0100");

  // Multi-owner Safes: the proposal would wait for co-signers past the 30-minute deadline and the quote's slippage
  // bounds, then revert on execution (spending the Safe's nonce). Only a 1-of-1 Safe executes in the same sitting.
  const [safeThreshold, setSafeThreshold] = useState<number | undefined>();
  useEffect(() => {
    if (!isSafe) return;
    let cancelled = false;
    getSafeAppsSdk()
      .then(sdk => sdk.safe.getInfo())
      .then(info => !cancelled && setSafeThreshold(info.threshold))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isSafe]);
  const [step, setStep] = useState<"idle" | "approving" | "signing" | "submitting">("idle");

  const collateral = request?.collateral && request.collateral.amount > 0n ? request.collateral : undefined;
  const erc20Collateral = collateral && collateral.option.auth !== "native" ? collateral.option.asset : undefined;

  const reads = useMemo(() => {
    if (!request || !user || !router) return [];
    const debt = { address: request.debtToken, abi: AAVE_DEBT_TOKEN_ABI, chainId } as const;
    const calls: any[] = [
      { ...debt, functionName: "borrowAllowance", args: [user, router] },
      { ...debt, functionName: "name" },
      { ...debt, functionName: "nonces", args: [user] },
      { ...debt, functionName: "DOMAIN_SEPARATOR" },
    ];
    if (erc20Collateral) {
      const erc20 = { address: erc20Collateral, abi: erc20Abi, chainId } as const;
      const permit = { address: erc20Collateral, abi: PERMIT_TOKEN_ABI, chainId } as const;
      calls.push(
        { ...erc20, functionName: "allowance", args: [user, router] },
        { ...erc20, functionName: "allowance", args: [user, PERMIT2_ADDRESS] },
        { ...erc20, functionName: "balanceOf", args: [user] },
        { ...permit, functionName: "name" },
        { ...permit, functionName: "version" },
        { ...permit, functionName: "nonces", args: [user] },
        { ...permit, functionName: "DOMAIN_SEPARATOR" },
      );
    }
    return calls;
  }, [request, user, router, erc20Collateral, chainId]);

  const { data, isLoading, refetch } = useReadContracts({
    contracts: reads,
    allowFailure: true,
    query: { enabled: reads.length > 0, refetchInterval: 15_000 },
  });
  const { data: ethBalance } = useBalance({ address: user, chainId, query: { enabled: !!user } });

  const ok = (i: number): any => (data?.[i]?.status === "success" ? data[i].result : undefined);

  const debtDomain = useMemo(() => {
    const name = ok(1) as string | undefined;
    const onChain = ok(3) as Hex | undefined;
    if (!request || !name || !onChain) return undefined;
    const domain = { name, version: "1", chainId, verifyingContract: request.debtToken };
    return domainSeparator({ domain }) === onChain ? domain : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, request, chainId]);

  const permitDomain = useMemo(() => {
    if (!erc20Collateral || collateral?.option.auth !== "permit") return undefined;
    const name = ok(7) as string | undefined;
    const onChain = ok(10) as Hex | undefined;
    if (!name || !onChain) return undefined;
    const domain = { name, version: (ok(8) as string | undefined) ?? "1", chainId, verifyingContract: erc20Collateral };
    return domainSeparator({ domain }) === onChain ? domain : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, erc20Collateral, collateral?.option.auth, chainId]);

  const plan = useMemo<OpenLoanPlan>(() => {
    const settled = !!data && data.length === reads.length && reads.length > 0;
    const borrowAllowance = ok(0) as bigint | undefined;
    const needsDelegation = borrowAllowance === undefined || !request || borrowAllowance < request.borrowAmount;
    let collateralPath: CollateralPath = "none";
    let insufficientBalance = false;
    if (collateral?.option.auth === "native") {
      collateralPath = "native";
      insufficientBalance = ethBalance !== undefined && ethBalance.value < collateral.amount;
    } else if (collateral) {
      const routerAllowance = ok(4) as bigint | undefined;
      const permit2Allowance = ok(5) as bigint | undefined;
      const balance = ok(6) as bigint | undefined;
      insufficientBalance = balance !== undefined && balance < collateral.amount;
      if (routerAllowance !== undefined && routerAllowance >= collateral.amount) collateralPath = "allowance";
      else if (isSafe || isContractWallet) collateralPath = "approve";
      else if (permitDomain) collateralPath = "permit";
      else if (permit2Allowance !== undefined && permit2Allowance >= collateral.amount) collateralPath = "permit2";
      else collateralPath = "approve";
    }
    return {
      collateralPath,
      needsDelegation,
      delegationPath: !needsDelegation ? "none" : isSafe || isContractWallet || !debtDomain ? "tx" : "sign",
      insufficientBalance,
      isSafe,
      isContractWallet,
      unsupportedReason:
        isSafe && safeThreshold !== undefined && safeThreshold > 1
          ? "Needs a 1-of-1 Safe: a multi-owner proposal would expire before it's co-signed"
          : undefined,
      isReady: settled,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    data,
    reads.length,
    request,
    collateral,
    ethBalance,
    isSafe,
    isContractWallet,
    safeThreshold,
    permitDomain,
    debtDomain,
  ]);

  const ensureChain = async (): Promise<boolean> => {
    if (walletChain?.id === chainId) return true;
    if (isSafe) {
      notification.error(safeWrongNetworkMessage(walletChain?.name, "Ethereum"));
      return false;
    }
    try {
      await switchChainAsync({ chainId });
      return true;
    } catch {
      notification.error("Please switch your wallet to Ethereum mainnet.");
      return false;
    }
  };

  /** Runs the flow. Resolves to the mined receipt, or undefined if nothing executed (rejected / Safe queued). */
  const execute = async (): Promise<TransactionReceipt | undefined> => {
    if (!request || !user || !router || !publicClient || !plan.isReady || plan.unsupportedReason || step !== "idle") {
      return undefined;
    }
    if (!(await ensureChain())) return undefined;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS);
    const value = collateral?.option.auth === "native" ? collateral.amount : 0n;
    const params = {
      collateralAsset: collateral?.option.asset ?? zeroAddress,
      collateralAmount: collateral?.amount ?? 0n,
      borrowAsset: request.borrowAsset,
      borrowAmount: request.borrowAmount,
      marketId: request.marketId,
      notional: request.notional,
      rateBound: request.rateBound,
      maxTotalIn: request.maxTotalIn,
      minHealthFactor: request.minHealthFactorWad,
      deadline,
    };

    // The transactor reports each write it sends, its failure included, so the catch below reports only
    // what fails outside it: a declined signature, the pre-check, loading the Safe SDK. The flag stays
    // set after the loan write, since all that follows is reading the receipt of a write already reported.
    let inTransactor = false;
    let inPrecheck = false;
    try {
      let hash: Hash | undefined;
      if (isSafe) {
        // One atomic Safe transaction: [approve collateral] + [delegate credit] + open.
        const txs: { to: Address; value: string; data: Hex }[] = [];
        if (collateral && plan.collateralPath === "approve") {
          txs.push({
            to: collateral.option.asset,
            value: "0",
            data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, collateral.amount] }),
          });
        }
        if (plan.needsDelegation) {
          txs.push({
            to: request.debtToken,
            value: "0",
            data: encodeFunctionData({
              abi: AAVE_DEBT_TOKEN_ABI,
              functionName: "approveDelegation",
              args: [router, request.borrowAmount],
            }),
          });
        }
        txs.push({
          to: router,
          value: value.toString(),
          data: encodeFunctionData({
            abi: FIXED_RATE_LOAN_ROUTER_ABI,
            functionName: "openFixedRateLoan",
            args: [params, EMPTY_SIG, EMPTY_COLLATERAL_SIG],
          }),
        });
        setStep("submitting");
        const sdk = await getSafeAppsSdk();
        inTransactor = true;
        hash = await writeTx(async () => (await sdk.txs.send({ txs })).safeTxHash as Hash, txOptions(loanAction));
      } else {
        // One-time exact approval for a token with neither permit nor a Permit2 approval.
        if (collateral && plan.collateralPath === "approve") {
          setStep("approving");
          inTransactor = true;
          const approveHash = await writeTx(
            () =>
              writeContract(wagmiConfig, {
                address: collateral.option.asset,
                abi: erc20Abi,
                functionName: "approve",
                args: [router, collateral.amount],
                chainId,
              }),
            txOptions("approve"),
          );
          inTransactor = false;
          if (!approveHash) return undefined;
        }

        // Fallback when the debt token's EIP-712 domain can't be verified: delegate on-chain instead of signing.
        if (plan.delegationPath === "tx") {
          setStep("approving");
          inTransactor = true;
          const delegateHash = await writeTx(
            () =>
              writeContract(wagmiConfig, {
                address: request.debtToken,
                abi: AAVE_DEBT_TOKEN_ABI,
                functionName: "approveDelegation",
                args: [router, request.borrowAmount],
                chainId,
              }),
            txOptions("delegate"),
          );
          inTransactor = false;
          if (!delegateHash) return undefined;
        }

        setStep("signing");
        let delegationSig = EMPTY_SIG;
        if (plan.delegationPath === "sign" && debtDomain) {
          const signature = await signTypedDataAsync({
            domain: debtDomain,
            types: DELEGATION_TYPES,
            primaryType: "DelegationWithSig",
            message: { delegatee: router, value: request.borrowAmount, nonce: ok(2) as bigint, deadline },
          });
          delegationSig = { deadline, signature };
        }

        let collateralSig = EMPTY_COLLATERAL_SIG;
        if (collateral && plan.collateralPath === "permit" && permitDomain) {
          const signature = await signTypedDataAsync({
            domain: permitDomain,
            types: PERMIT_TYPES,
            primaryType: "Permit",
            message: { owner: user, spender: router, value: collateral.amount, nonce: ok(9) as bigint, deadline },
          });
          collateralSig = { kind: COLLATERAL_AUTH.Permit, nonce: 0n, deadline, signature };
        } else if (collateral && plan.collateralPath === "permit2") {
          const nonce = randomPermit2Nonce();
          const signature = await signTypedDataAsync({
            domain: { name: "Permit2", chainId, verifyingContract: PERMIT2_ADDRESS },
            types: PERMIT2_TYPES,
            primaryType: "PermitTransferFrom",
            message: {
              permitted: { token: collateral.option.asset, amount: collateral.amount },
              spender: router,
              nonce,
              deadline,
            },
          });
          collateralSig = { kind: COLLATERAL_AUTH.Permit2, nonce, deadline, signature };
        }

        setStep("submitting");
        const args: OpenLoanArgs = [params, delegationSig, collateralSig];
        const write = {
          address: router,
          abi: FIXED_RATE_LOAN_ROUTER_ABI,
          functionName: "openFixedRateLoan",
          args,
          value,
          chainId,
          account: user,
        } as const;
        inPrecheck = true;
        await simulateContractWriteAndNotifyError({ wagmiConfig, writeContractParams: write as any });
        inPrecheck = false;
        let gas: bigint | undefined;
        try {
          gas = ((await publicClient.estimateContractGas(write)) * GAS_PAD_PCT) / 100n;
        } catch {
          gas = undefined; // let the wallet estimate
        }
        inTransactor = true;
        hash = await writeTx(() => writeContract(wagmiConfig, { ...write, gas }), txOptions(loanAction));
      }

      if (!hash) return undefined;
      return await publicClient.getTransactionReceipt({ hash });
    } catch (e) {
      if (!inTransactor)
        trackTx("Failed", txOptions(loanAction).analytics, inPrecheck ? { reason: "precheck" } : { error: e });
      console.error("[useOpenFixedRateLoan] failed", e);
      const code = extractErrorCode(e);
      if (code === "E510" || code === "E513") {
        notification.error("The fixed rate moved beyond the quote's tolerance. Review the new quote and try again.");
      } else if (String((e as any)?.message ?? "").includes("HealthFactorTooLow")) {
        notification.error(
          "Collateral prices moved and the loan would be riskier than shown. Add collateral and retry.",
        );
      }
      return undefined;
    } finally {
      setStep("idle");
      refetch();
    }
  };

  return { plan, step, execute, isLoading, routerDeployed: !!router };
};
