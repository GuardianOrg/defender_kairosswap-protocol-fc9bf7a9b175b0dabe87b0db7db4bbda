import { classifyTxError } from "~~/utils/analytics/pageContext";
import { ERROR_CODE_MAP, extractErrorCode, findRevertedError } from "~~/utils/scaffold-eth/friendlyError";
import { broadcastHashOf, isTransactionCancelled } from "~~/utils/transactorOutcome";

/**
 * What went wrong with a /get-started buy, as the flow needs to react to it (tasks/plan-guided-trade.md §5, §7).
 *
 * - `rejected`: the user declined in the wallet (or rejected the proposal in their Safe). Nothing was sent.
 * - `rateMoved`: a slippage bound tripped. E510 is the rate bound, E511 the fee markup, E513 the total pulled.
 * - `belowMin`: E503, buyer or pool collateral under the market's `minCollateral`.
 * - `capacity`: the pool cannot back this size. E508 (`validateSwapParams`), E404 (`buySwap`'s own pool
 *   collateral check) and E702 (the utilization fee's trade-size guard) all say the same thing.
 * - `hourlyLimit`: E423, the market's buy-rate budget for the window is used up.
 * - `oracle`: E605 (risk-premium oracle invalid) or E610 (stale or invalid oracle answer).
 * - `terminated`: E304, the market closed to new positions.
 * - `reverted`: the transaction was mined (or executed by the Safe) and reverted, and nothing says why: the
 *   transactor throws a bare "Transaction reverted" and drops the receipt, and a Safe reports only that its inner
 *   call failed. The simulation passed when the user confirmed, so the cause is something that changed before
 *   inclusion: the rate moved (E510/E511/E513, the usual one while a wallet prompt sits open), the hour's limit, the
 *   pool's capacity, or a closure. Nothing was opened and none of the token moved, but the network fee was spent.
 *   The flow re-quotes and asks to confirm again, as for `rateMoved` (see `clearsAcknowledgement`), with copy that
 *   does not claim which of those it was.
 * - `cancelled`: the wallet cancelled the sent transaction, or replaced it with a different one at the same nonce
 *   (useTransactor's TransactionCancelledError; `cancelReasonOf` says which). The buy itself never executed.
 * - `unconfirmed`: the transaction was broadcast and then the wait for its receipt failed (a timeout, an RPC error
 *   while polling, a Safe receipt wait), so nobody knows yet whether it opened a position: useTransactor recorded its
 *   hash (`broadcastHashOf`). It may have mined, or may still mine, so the flow must not offer the same buy again
 *   until the user has checked.
 * - `notSent`: refused before anything was sent, for a reason none of the kinds above names: a revert in the
 *   pre-flight simulation (or the wallet's own gas estimate), a call to an address with no code, or a wallet without
 *   the ETH for the network fee. `lacksGasFunds` and `buyErrorDetail` say which, for the copy (the write's own error
 *   toasts are off under /get-started, so the flow is the only place the reason shows).
 * - `other`: anything else. Nothing says whether it was sent (a wallet can broadcast and then lose its answer to the
 *   app, as a dropped WalletConnect session does), so its copy never claims either way.
 *
 * Codes checked against packages/hardhat/contracts/lib/Errors.sol and the revert sites in SwapCore.buySwap,
 * lib/Utils.sol, lib/SwapFormulas.sol and lib/VirtualShareLib.sol.
 */
export type BuyErrorKind =
  | "rejected"
  | "rateMoved"
  | "belowMin"
  | "capacity"
  | "hourlyLimit"
  | "oracle"
  | "terminated"
  | "reverted"
  | "cancelled"
  | "unconfirmed"
  | "notSent"
  | "other";

const KIND_BY_CODE: Readonly<Record<string, BuyErrorKind>> = {
  E510: "rateMoved",
  E511: "rateMoved",
  E513: "rateMoved",
  E503: "belowMin",
  E508: "capacity",
  E404: "capacity",
  E702: "capacity",
  E423: "hourlyLimit",
  E605: "oracle",
  E610: "oracle",
  E304: "terminated",
};

/** Every code `classifyBuyError` recognises, for tests and docs. */
export const CLASSIFIED_BUY_ERROR_CODES: readonly string[] = Object.keys(KIND_BY_CODE);

type ErrorLike = { message?: unknown; shortMessage?: unknown; details?: unknown; cause?: unknown };

/** Message text along the error's cause chain (bounded, like `classifyTxError`). */
const messagesOf = (error: unknown): string[] => {
  const out: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth++) {
    if (typeof current === "string") {
      out.push(current);
      break;
    }
    if (typeof current !== "object") break;
    const e = current as ErrorLike;
    for (const text of [e.shortMessage, e.message, e.details]) if (typeof text === "string") out.push(text);
    current = e.cause;
  }
  return out;
};

/** Decoded custom-error names wherever viem (or a test double) put them. */
const errorNamesOf = (error: unknown): unknown[] => {
  const e = error as { data?: { errorName?: unknown }; walk?: () => unknown } | null | undefined;
  const walked = typeof e?.walk === "function" ? (e.walk() as { data?: { errorName?: unknown } } | undefined) : e;
  return [findRevertedError(error)?.data?.errorName, walked?.data?.errorName, e?.data?.errorName];
};

/**
 * The Kairos error code ("E510") a buy failed with, or undefined.
 *
 * In order: the revert's 4-byte selector through `ERROR_CODE_MAP` (covers an ABI that could not decode it); the
 * decoded error name, via the shared `extractErrorCode`; then a code standing as a whole word in the message text.
 * `extractErrorCode`'s own text fallback matches `E\d{3}` anywhere, including inside a checksummed address that
 * viem prints into every contract error ("…0cE3606eB48"), so its text match is only trusted at a word boundary.
 */
export const buyErrorCode = (error: unknown): string | undefined => {
  if (!error) return undefined;
  const reverted = findRevertedError(error);
  const selector = (reverted?.signature ?? reverted?.raw)?.slice(0, 10).toLowerCase();
  const mapped = selector ? /^(E\d{3}):/.exec(ERROR_CODE_MAP[selector] ?? "")?.[1] : undefined;
  if (mapped) return mapped;

  const extracted = extractErrorCode(error);
  if (extracted && errorNamesOf(error).includes(extracted)) return extracted;

  for (const text of messagesOf(error)) {
    const match = /\bE\d{3}\b/.exec(text);
    if (match) return match[0];
  }
  return undefined;
};

/**
 * A transaction that was mined and reverted, as the two submit paths report it: useTransactor's
 * `new Error("Transaction reverted")` for a wallet, and utils/safeWallet's SafeTransactionFailedError for a Safe
 * that executed it ("…executed by your Safe but failed on-chain"; its "rejected in your Safe" is a rejection).
 * Not a revert caught in simulation, whose viem message also says "reverted" but which never reached the chain.
 */
export const isMinedRevert = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth++) {
    const e = current as ErrorLike & { name?: unknown };
    const message = typeof e.message === "string" ? e.message : "";
    if (message === "Transaction reverted") return true;
    if (e.name === "SafeTransactionFailedError" && !/rejected/i.test(message)) return true;
    current = e.cause;
  }
  return false;
};

type Named = { name?: unknown; cause?: unknown };

/** The `name`s along the error's cause chain (bounded). */
const namesOf = (error: unknown): unknown[] => {
  const out: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth++) {
    out.push((current as Named).name);
    current = (current as Named).cause;
  }
  return out;
};

/** The wallet could not pay the network fee (viem's InsufficientFundsError, or a node's "insufficient funds"). */
export const lacksGasFunds = (error: unknown): boolean =>
  namesOf(error).includes("InsufficientFundsError") || messagesOf(error).some(text => /insufficient funds/i.test(text));

/**
 * Known to have failed before anything was sent: a revert decoded from a call (the pre-flight simulation or the
 * wallet's gas estimate; after broadcast the transactor reports only "Transaction reverted", and classifyBuyError
 * has already sorted out a broadcast hash and a mined revert), a call answered with no data (no contract there), or
 * no ETH for the fee.
 */
const isRefusedBeforeSend = (error: unknown): boolean =>
  findRevertedError(error) !== undefined ||
  namesOf(error).includes("ContractFunctionZeroDataError") ||
  lacksGasFunds(error);

/**
 * Sorts a failed approve or buySwap into the cases the /get-started flow words differently (§5).
 *
 * What the transactor established after the transaction left the wallet is read first. Those errors are transport
 * failures or replacements whose text can look like anything (an RPC's "request rejected", a code-like run inside a
 * hash), and reading one as a decline or a pre-flight revert would say nothing happened when it may have.
 */
export const classifyBuyError = (error: unknown): BuyErrorKind => {
  if (!error) return "other";
  if (isTransactionCancelled(error)) return "cancelled";
  if (broadcastHashOf(error) !== undefined && !isMinedRevert(error)) return "unconfirmed";
  // A wallet decline carries no revert code, and a revert is never a 4001, so the order of these two checks only
  // matters for malformed errors; the rejection goes first, as the plan lists it.
  if (classifyTxError(error) === "user_rejected") return "rejected";
  const code = buyErrorCode(error);
  if (code && KIND_BY_CODE[code]) return KIND_BY_CODE[code];
  if (!code && isMinedRevert(error)) return "reverted";
  if (isRefusedBeforeSend(error)) return "notSent";
  return "other";
};

/**
 * A readable reason for a `notSent` failure, when the contracts name one ("E512: …", the shared error map's line for
 * `buyErrorCode`, which ignores code-like runs inside addresses), else undefined. Never the raw viem text, which is
 * not written for the user.
 */
export const buyErrorDetail = (error: unknown): string | undefined => {
  const code = buyErrorCode(error);
  return code ? Object.values(ERROR_CODE_MAP).find(message => message.startsWith(`${code}:`)) : undefined;
};

/**
 * Whether a failure of this kind clears the acknowledgement and sends the user back to re-confirm against a fresh
 * quote (§4: "after an E510/E511/E513 revert"). A reason-less mined revert is treated the same way, since a moved
 * rate is its likeliest cause and the numbers the user ticked are no longer the ones on offer. So do a transaction
 * the wallet cancelled or replaced, one sent but unconfirmed, and a failure nothing explains (`other`, which may have
 * been sent): whatever the user does next is a new decision. A plain decline in the wallet, and the faults that name
 * their fix (an amount, a term, a wait), keep the box ticked.
 */
export const clearsAcknowledgement = (kind: BuyErrorKind): boolean =>
  kind === "rateMoved" || kind === "reverted" || kind === "cancelled" || kind === "unconfirmed" || kind === "other";
