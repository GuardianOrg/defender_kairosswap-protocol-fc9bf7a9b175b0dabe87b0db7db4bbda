/**
 * Writes to a RateUpDown market: bet, claim, claimMany, poke ("Update market"). Same shape as
 * utils/fixedRateLoan/open.ts: switch the wallet to the market's chain, pre-flight the call on the app's RPC, then
 * `writeContract` through useTransactor (toasts, receipt, analytics, Safe queueing).
 *
 * The pre-flight decodes RateUpDown's custom errors into plain words and stops before the wallet opens. Only a
 * deterministic revert blocks; a transport failure or timeout lets the wallet estimate on its own. The names stay
 * local: several are generic (`TooEarly` also exists on the base-rate oracles), so they don't belong in the global
 * ERROR_CODE_MAP.
 *
 * bet() names the round on screen: a transaction that executes after betting on it closed (a Safe proposal signed
 * late, a stuck transaction) reverts RoundNotOpen and moves nothing, instead of joining the next round.
 */
import { useRef, useState } from "react";
import { RATE_UP_DOWN_ABI } from "./abi";
import { useQueryClient } from "@tanstack/react-query";
import { Address, ContractFunctionZeroDataError, Hash, TransactionReceipt } from "viem";
import { useAccount, useConfig, usePublicClient, useSwitchChain } from "wagmi";
import { simulateContract, writeContract } from "wagmi/actions";
import { useTransactor } from "~~/hooks/scaffold-eth";
import { OPEN_BET_COUNT_KEY } from "~~/hooks/useOpenBetCount";
import { trackTx } from "~~/utils/analytics";
import { isSafeConnector, safeWrongNetworkMessage } from "~~/utils/safeWallet";
import { getParsedError, notification } from "~~/utils/scaffold-eth";
import { PREFLIGHT_DEADLINE_MS, withDeadline } from "~~/utils/scaffold-eth/contract";
import { findRevertedError, isDeterministicRevert } from "~~/utils/scaffold-eth/friendlyError";

const ERROR_TEXT: Record<string, string> = {
  BetTooSmall: "That bet is below this market's minimum.",
  RoundNotOpen: "Betting on that round has closed, so nothing was staked. The next round is open now: check its pools.",
  SideFull: "That side is full for this round. Try a smaller amount, or the other side.",
  EnforcedPause: "Betting is paused on this market. Claims still work.",
  NoStake: "You have no stake in that round.",
  AlreadyClaimed: "You have already claimed that round.",
  TooEarly: "That round's result isn't final yet: it settles 20 minutes after its Day 2 ends.",
  AwaitingReading:
    "That round is waiting for its closing hourly reading: it settles at the next one, and a claim in the first 20 minutes of an hour (UTC) records that reading itself.",
  UnsupportedToken: "The token arrived short (a fee on transfer), so the market refused it. Nothing was staked.",
};

/** Plain-words text for a RateUpDown revert, or undefined for anything else. */
export const rateUpDownErrorMessage = (error: unknown): string | undefined => {
  const name = findRevertedError(error)?.data?.errorName;
  return name ? ERROR_TEXT[name] : undefined;
};

/** Which write is in flight, so the right button shows the spinner. */
export type BetAction =
  | { kind: "bet"; up: boolean }
  | { kind: "claim"; t: number }
  | { kind: "claimAll" }
  | { kind: "update" };

/**
 * Gas a write can need beyond its estimate when it lands later than it was estimated: every bet, claim and poke
 * records the hour's checkpoint when it is the first in the window (~50k, more with the real Aave reads), so a call
 * estimated at hh:59 and mined at hh:00 needs more. poke() also settles a round once one is due: just after 12:20 UTC,
 * or at any hour boundary whose checkpoint brings a waiting round its closing reading (~300-400k). A bet never settles
 * anything. Only the gas used is paid.
 */
const CHECKPOINT_GAS_HEADROOM = 150_000n;
const SETTLE_GAS_HEADROOM = 450_000n;

/** What a write came to: mined (with its receipt), proposed to a Safe and not yet executed, or nothing sent. */
type RunResult = { status: "mined"; receipt: TransactionReceipt } | { status: "queued" } | { status: "none" };

/** The outcome of bet(): mined, proposed to a Safe and not yet executed, or nothing sent. */
export type BetResult = { status: "placed" } | { status: "queued" } | { status: "none" };

export const useRateUpDownWrite = ({
  address,
  chainId,
  analyticsMarket,
  onDone,
}: {
  address: Address | undefined;
  chainId: number;
  /** Labels the transaction events, e.g. "USDC Up/Down". Never an amount or address. */
  analyticsMarket?: string;
  /** Called after every attempt (sent, rejected or failed), to refetch the market. */
  onDone?: () => void;
}) => {
  const { address: user, chain: walletChain, connector } = useAccount();
  const wagmiConfig = useConfig();
  const queryClient = useQueryClient();
  const publicClient = usePublicClient({ chainId });
  const { switchChainAsync } = useSwitchChain();
  const writeTx = useTransactor();
  const [pending, setPending] = useState<BetAction | null>(null);
  // `pending` is state, so a fast double-click beats its re-render; the ref does not.
  const inFlight = useRef(false);

  const chainName = wagmiConfig.chains.find(c => c.id === chainId)?.name ?? `chain ${chainId}`;

  const ensureChain = async (): Promise<boolean> => {
    if (walletChain?.id === chainId) return true;
    if (isSafeConnector(connector)) {
      notification.error(safeWrongNetworkMessage(walletChain?.name, chainName));
      return false;
    }
    try {
      await switchChainAsync({ chainId });
      return true;
    } catch {
      notification.error(`Switch your wallet to ${chainName} and retry.`);
      return false;
    }
  };

  /**
   * The simulation's result when the call should go through (undefined when the check was inconclusive), or the
   * plain-words reason it would revert.
   */
  const preflight = async <R>(
    simulate: () => Promise<R>,
  ): Promise<{ ok: true; result?: R } | { ok: false; text: string }> => {
    try {
      return { ok: true, result: await withDeadline(simulate(), PREFLIGHT_DEADLINE_MS) };
    } catch (error) {
      // Zero data on a function with outputs means no contract at the address (wrong network): also deterministic.
      const zeroData = !!(error as { walk?: (fn: (e: unknown) => boolean) => unknown })?.walk?.(
        e => e instanceof ContractFunctionZeroDataError,
      );
      if (!isDeterministicRevert(error) && !zeroData) return { ok: true };
      return { ok: false, text: rateUpDownErrorMessage(error) ?? getParsedError(error) };
    }
  };

  /**
   * "mined" with the receipt; "queued" when a Safe took the proposal but hasn't executed it; "none" when nothing was
   * sent or it failed (declined, refused, reverted, or `skip` found nothing to do).
   */
  const run = async <R>(
    action: BetAction,
    analyticsAction: string,
    simulate: () => Promise<R>,
    send: () => Promise<Hash>,
    /** Plain-words reason not to send, from the simulation's result (shown as info). */
    skip?: (simulated: R) => string | undefined,
  ): Promise<RunResult> => {
    const none = { status: "none" } as const;
    if (inFlight.current || !user || !address) return none;
    inFlight.current = true;
    setPending(action);
    const analytics = { product: "bet", action: analyticsAction, market: analyticsMarket };
    let inTransactor = false;
    try {
      if (!(await ensureChain())) return none;
      const check = await preflight(simulate);
      if (!check.ok) {
        notification.error(check.text);
        trackTx("Failed", analytics, { reason: "precheck" });
        return none;
      }
      const nothingToDo = check.result !== undefined ? skip?.(check.result) : undefined;
      if (nothingToDo) {
        notification.info(nothingToDo);
        return none;
      }
      inTransactor = true;
      let receipt: TransactionReceipt | undefined;
      // The transactor toasts and reports its own failures, then rethrows. With an account connected it resolves to
      // no hash only for a Safe proposal still waiting to execute.
      const hash = await writeTx(send, { analytics, onBlockConfirmation: r => (receipt = r) });
      if (!hash) return { status: "queued" };
      return receipt ? { status: "mined", receipt } : none;
    } catch (error) {
      if (!inTransactor) trackTx("Failed", analytics, { error });
      return none;
    } finally {
      inFlight.current = false;
      setPending(null);
      onDone?.();
      // The Portfolio button's open-bet count (hooks/useOpenBetCount.ts) follows a bet or a claim straight away.
      void queryClient.invalidateQueries({ queryKey: [OPEN_BET_COUNT_KEY] });
    }
  };

  const target = { address: address as Address, abi: RATE_UP_DOWN_ABI, chainId } as const;

  /** The call's gas estimate plus `headroom`, or undefined (the wallet estimates) when estimating fails. */
  const gasWithHeadroom = async (
    call: Parameters<NonNullable<typeof publicClient>["estimateContractGas"]>[0],
    headroom: bigint,
  ): Promise<bigint | undefined> => {
    if (!publicClient) return undefined;
    try {
      return (await publicClient.estimateContractGas(call)) + headroom;
    } catch {
      return undefined;
    }
  };
  const mined = async (result: Promise<RunResult>): Promise<boolean> => (await result).status === "mined";

  /**
   * Bets on `round`, the open round on screen; once it has closed the call reverts and nothing moves.
   */
  const bet = async (round: number, up: boolean, amount: bigint): Promise<BetResult> => {
    const params = { ...target, functionName: "bet", args: [BigInt(round), up, amount] } as const;
    const result = await run(
      { kind: "bet", up },
      "bet",
      () => simulateContract(wagmiConfig, { ...params, account: user }),
      async () =>
        writeContract(wagmiConfig, {
          ...params,
          gas: await gasWithHeadroom({ ...params, account: user }, CHECKPOINT_GAS_HEADROOM),
        }),
    );
    if (result.status === "mined") return { status: "placed" };
    return result.status === "queued" ? result : { status: "none" };
  };

  /** claim() settles the round first if needed, so one transaction does both. */
  const claim = async (t: number): Promise<boolean> => {
    const params = { ...target, functionName: "claim", args: [BigInt(t)] } as const;
    return mined(
      run(
        { kind: "claim", t },
        "claim",
        () => simulateContract(wagmiConfig, { ...params, account: user }),
        async () =>
          writeContract(wagmiConfig, {
            ...params,
            gas: await gasWithHeadroom({ ...params, account: user }, CHECKPOINT_GAS_HEADROOM),
          }),
      ),
    );
  };

  /** claimMany settles each round first if needed, and skips rounds already claimed or not bet in. */
  const claimAll = async (rounds: number[]): Promise<boolean> => {
    const params = { ...target, functionName: "claimMany", args: [rounds.map(t => BigInt(t))] } as const;
    return mined(
      run(
        { kind: "claimAll" },
        "claim",
        () => simulateContract(wagmiConfig, { ...params, account: user }),
        async () =>
          writeContract(wagmiConfig, {
            ...params,
            gas: await gasWithHeadroom({ ...params, account: user }, CHECKPOINT_GAS_HEADROOM),
          }),
      ),
    );
  };

  /**
   * poke(): records this hour's checkpoint and settles a waiting round, whichever are due. It never reverts, so the
   * pre-flight's own result says whether there is still anything to do (someone may have just done it).
   */
  const update = async (): Promise<boolean> => {
    const params = { ...target, functionName: "poke" } as const;
    return mined(
      run(
        { kind: "update" },
        "update_market",
        () => simulateContract(wagmiConfig, { ...params, account: user }),
        async () =>
          writeContract(wagmiConfig, {
            ...params,
            gas: await gasWithHeadroom({ ...params, account: user }, CHECKPOINT_GAS_HEADROOM + SETTLE_GAS_HEADROOM),
          }),
        ({ result: [checkpointed, settledRound] }) =>
          !checkpointed && settledRound === 0n ? "The market is already up to date." : undefined,
      ),
    );
  };

  return { pending, bet, claim, claimAll, update };
};
