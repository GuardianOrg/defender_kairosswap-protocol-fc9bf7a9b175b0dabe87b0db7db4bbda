import { useMutation, useQueryClient, type UseMutationOptions, type UseMutationResult } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import type { Hash } from "viem";
import { useConfig } from "wagmi";
import { getPublicClient, getWalletClient } from "wagmi/actions";
import { SUPPORTED_CHAIN_IDS, describeError, parseKairosError, sendCalls, type KairosCall, type KairosRevert } from "@kairosswap/sdk";
import { useKairos } from "./provider";
import { kairosQueryKeys } from "./queryKeys";

/** react-query mutation options `useKairosTransaction` accepts (onSuccess, onError, retry...). */
export type KairosTransactionOptions = Omit<
  UseMutationOptions<Hash[], Error, readonly KairosCall[]>,
  "mutationFn" | "mutationKey"
>;

export interface KairosTransactionProgress {
  /** Index of the call being simulated, signed or mined; on failure, the call that failed. Null when idle or done. */
  step: number | null;
  /** Number of calls in the current (or last) run. */
  totalSteps: number;
  /** Hashes of the transactions sent so far in this run, in call order. */
  hashes: Hash[];
}

export type UseKairosTransactionResult = UseMutationResult<Hash[], Error, readonly KairosCall[]> &
  KairosTransactionProgress & {
    /** Send `calls` in order (fire and forget; follow `status`/`step`). */
    send: (calls: readonly KairosCall[]) => void;
    /** Send `calls` in order; resolves to every hash once all are mined successfully. */
    sendAsync: (calls: readonly KairosCall[]) => Promise<Hash[]>;
    /** The decoded Kairos revert behind `error`, when it was a contract revert. */
    revert: KairosRevert | undefined;
    /** One-line description of `error` (decoded revert first), or null. */
    errorMessage: string | null;
  };

const IDLE: KairosTransactionProgress = { step: null, totalSteps: 0, hashes: [] };

/**
 * Send `KairosCall[]` (the `calls` of any `prepare*` result) from the connected wallet, one
 * after another, waiting for each to be mined and succeed before the next. Each call is
 * simulated first, so a revert is reported (decoded, see `revert` / `errorMessage`) before the
 * user is asked to sign.
 *
 * Once anything was mined (on success, or on a failure after e.g. an approval went through)
 * every Kairos query on the chain is invalidated.
 *
 * ```tsx
 * const client = useKairosClient();
 * const tx = useKairosTransaction();
 * const onBuy = async () => {
 *   const { calls } = await client!.prepareBuySwap({ marketId, notional, account });
 *   tx.send(calls);
 * };
 * // tx.step / tx.totalSteps → "Step 2 of 2", tx.hashes → explorer links, tx.errorMessage
 * ```
 */
export function useKairosTransaction(options: KairosTransactionOptions = {}): UseKairosTransactionResult {
  const { client, chainId } = useKairos();
  const wagmiConfig = useConfig();
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<KairosTransactionProgress>(IDLE);
  // Each run gets an id so a superseded run (send called again, or reset) can't overwrite progress.
  const runRef = useRef(0);
  const minedRef = useRef(0);
  const targetChainId = client?.chainId ?? chainId;

  const mutation = useMutation<Hash[], Error, readonly KairosCall[]>({
    ...options,
    mutationKey: ["kairos", targetChainId, "transaction"],
    mutationFn: async calls => {
      const run = ++runRef.current;
      const update = (next: (p: KairosTransactionProgress) => KairosTransactionProgress) => {
        if (runRef.current === run) setProgress(next);
      };
      minedRef.current = 0;
      update(() => ({ step: null, totalSteps: calls.length, hashes: [] }));
      if (!client) {
        throw new Error(`Kairos is not deployed on chain ${chainId}. Supported: ${SUPPORTED_CHAIN_IDS.join(", ")}`);
      }
      // Throws if no wallet is connected, or if it is on another chain than the calls target.
      const walletClient = await getWalletClient(wagmiConfig, { chainId: client.chainId });
      const publicClient = getPublicClient(wagmiConfig, { chainId: client.chainId });
      if (!publicClient) throw new Error(`wagmi has no client for chain ${client.chainId}; add it to your wagmi config`);

      const hashes = await sendCalls(walletClient, publicClient, calls, {
        onStep: step => update(p => ({ ...p, step })),
        onSent: hash => update(p => ({ ...p, hashes: [...p.hashes, hash] })),
        onRepriced: (hash, previous) => update(p => ({ ...p, hashes: p.hashes.map(h => (h === previous ? hash : h)) })),
        onMined: () => {
          if (runRef.current === run) minedRef.current += 1;
        },
      });
      update(p => ({ ...p, step: null }));
      return hashes;
    },
    onSettled: (...args) => {
      if (minedRef.current > 0) void queryClient.invalidateQueries({ queryKey: kairosQueryKeys.all(targetChainId) });
      return options.onSettled?.(...args);
    },
  });

  const { mutate, mutateAsync, reset: resetMutation } = mutation;
  const send = useCallback((calls: readonly KairosCall[]) => mutate(calls), [mutate]);
  const reset = useCallback(() => {
    runRef.current += 1;
    setProgress(IDLE);
    resetMutation();
  }, [resetMutation]);

  const error = mutation.error;
  return {
    ...mutation,
    ...progress,
    send,
    sendAsync: mutateAsync,
    reset,
    revert: error ? parseKairosError(error) : undefined,
    errorMessage: error ? describeError(error) : null,
  };
}
