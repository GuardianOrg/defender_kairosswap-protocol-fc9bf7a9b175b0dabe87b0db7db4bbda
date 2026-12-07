import { ContractFunctionRevertedError } from "viem";

// Error code map for SwapCore custom errors, covering every `error EXXX()` in
// contracts/lib/Errors.sol. Selectors are keccak256("EXXX()")[:4] — regenerate a
// selector with `cast sig "EXXX()"` when adding entries. Keep this in sync with
// Errors.sol: a code's MEANING can change between deployments while its selector
// stays the same, so descriptions must track the current contract, not history.
export const ERROR_CODE_MAP: Record<string, string> = {
  // Configuration Errors (100-199)
  "0x3ea10c8a": "E102: Invalid admin address",
  "0x69a5901a": "E103: Invalid address (cannot be zero)",
  "0x957c96b7": "E150: Insufficient ETH for market creation fee",
  "0x4cc56e0c": "E151: ETH transfer failed",
  "0xe20ffde8": "E152: Fee token transferred an unexpected amount (non-standard / fee-on-transfer token)",
  "0x8f63f571": "E153: Market creation deadline passed",
  "0x5d291064": "E154: Live creation fee token differs from expectedFeeToken",
  "0x3a8fc736": "E155: Live creation fee exceeds maxFeeAmount",

  // Authorization Errors (200-299)
  "0x4d3ca3a2": "E201: User not whitelisted",
  "0x754d1f4d": "E202: Not market owner",
  "0x1517f497": "E203: Not swap owner",
  "0x4fc7896f": "E205: Market LP whitelist not enabled",
  "0xf3e940b0": "E206: Not authorized to act on behalf",

  // Market Errors (300-399)
  "0x45038ac0": "E300: Market does not exist",
  "0x306e0003": "E301: Market already exists",
  "0x4ec964cf": "E304: Market terminated",

  // Collateral Errors (400-449)
  "0x9ae30936": "E400: Invalid amount",
  "0x4fa76fc5": "E404: Insufficient pool collateral",
  "0xf95c2d30":
    "E423: This market's buy capacity for the hour is used up — try a smaller amount, or wait a few minutes for it to refill",
  "0xf3305048": "E405: Insufficient available collateral",
  "0x5547785c": "E407: No pool shares exist",
  "0x582c99f7": "E411: Fewer shares would be minted than your minimum (slippage protection)",
  "0xf4c52847": "E412: Less collateral would be received than your minimum (slippage protection)",
  "0x1b1a0d74": "E413: Withdrawal blocked: LP shares deposited in this same block are still vesting",
  "0x7c3156a9": "E414: Pool is underwater with active swaps — deposits are blocked",
  "0x6e643355": "E415: Expired unsettled swaps exist — settle them before depositing/withdrawing",
  "0xd9c14c94": "E416: Last share locked: active swaps require at least 1 share outstanding",
  "0xb8e31adb":
    "E417: Profit-vest cap is active on a full last-LP exit — wait for the vest to expire or withdraw partially, leaving shares outstanding",
  "0x49c3e6e7": "E418: More shares would be burned than your maximum (slippage protection)",
  "0xc3cad0e6":
    "E419: Settlement gains are still vesting into the pool on a full last-LP exit — wait for the drip to finish or withdraw partially, leaving shares outstanding",

  // Settlement Liveness Errors (450-469)
  "0x180ab7c8": "E450: Rate data for this swap's expiry isn't available yet — try again shortly",
  "0xd3b08d30": "E451: Not enough gas to verify the oracle before fallback settlement — retry with a higher gas limit",

  // Swap Errors (500-549)
  "0x275b6ee3": "E500: Swap does not exist",
  "0xcf6badb8": "E501: Swap already settled",
  "0x089ea6a6": "E502: Swap is expired",
  "0x023e8092": "E503: Buyer or LP collateral below minimum threshold",
  "0xad1dad4a": "E506: Cannot exit this early",
  "0xfed9f6a6": "E507: Swap not liquidatable",
  "0xd005d060": "E508: Insufficient liquidity",
  "0xdc45588a": "E509: Zero notional amount",
  "0xfc91b787": "E510: Swap rate exceeds your maximum (slippage protection)",
  "0x2851424b": "E511: Fee markup exceeds your maximum (slippage protection)",
  "0x2a100851": "E512: Negative base rate not allowed on a cumulative-index reference oracle",
  "0x0d659bb2": "E513: Total tokens pulled exceeds your maximum (slippage protection)",

  // Early Exit Errors (550-559)
  "0x47b86a95": "E550: Early exit not allowed for this market",
  "0x99f14336": "E552: Exit payout fell below your minimum (slippage protection)",

  // Oracle Errors (600-699)
  "0x4ee5e577": "E600: Base rate oracle must implement IBaseRateOracle",
  "0x85c3fe33": "E602: Risk premium oracle must implement IRateOracle",
  "0x817c238b": "E603: Base rate oracle answer is invalid",
  "0x70ba5fb4": "E605: Risk premium oracle answer is invalid — quotes are unavailable until it updates",
  "0x76cb4fac": "E606: Oracle returned invalid or zero data",
  "0xa60c7e0d": "E607: Convention mismatch for already-initialized oracle",
  "0x9ef99007": "E608: Oracle not initialized",
  "0x9d65a9f0": "E609: Invalid oracle address",
  "0xd91e5bf4": "E610: Oracle data is stale — quotes and leverage are unavailable until the oracle updates",
  "0x04800da8": "E611: Invalid base rate oracle",
  "0x85682b25": "E612: Risk premium cannot be negative",
  "0x58938c81": "E613: Base oracle tenor-quote attestation doesn't match the market's rate convention",
  "0x0ff1199a": "E614: Floating-slot base oracle must not attest a compounded-equivalent tenor quote",
  "0xbe35fc4d": "E615: Paired base-rate oracles must derive from one shared observation ring",

  // Validation Errors (700-799)
  "0x2a34aae3": "E702: Trade size exceeds available liquidity",
  "0x426b9248": "E703: numBuckets must be between 1 and MAX_NUM_BUCKETS (181)",
  "0x93c6ad73": "E704: bucketInterval must be between 1200 and swapTerm",
  "0x34695278": "E705: numBuckets * bucketInterval must be >= swapTerm",
  "0x6ad809b1": "E706: totalLiquidity is zero",
  "0x8787f381": "E707: availableLiquidity exceeds totalLiquidity",
  "0x4ac0f90c": "E710: Invalid reference rate oracle address",
  "0xc55abc1e": "E711: Invalid base swap rate oracle address",
  "0x41803f85": "E712: Invalid swap token address",
  "0x48e51e97": "E713: Invalid leverage multiplier",
  "0x87b58bef": "E714: Invalid liquidation incentive",
  "0x676b7633": "E715: Invalid swap term",
  "0x4b618489": "E716: Kink utilization must be < 100%",
  "0x2abb04b8": "E717: Early exit fee must be <= 100%",
  "0x97a9f7ca": "E718: utilFeeSlopeWad must be <= 1000%",
  "0xf0a05ce4": "E719: maxKinkFeeWad must be <= 1000%",
  "0x13fc26bb": "E720: Invalid rate type",
  "0x7d6f02e1": "E721: minCollateral must be > 0",
  "0x622fc97c": "E722: Bucket interval must be > 0",
  "0x83063e12": "E723: Number of buckets must be > 0",
  "0x94a65147": "E724: Arithmetic overflow converting an oracle value (uint256 to int256)",
  "0xb075793e": "E725: Oracle rate is out of the safe range — try again shortly",
  "0x5b1a3872": "E726: Compound exponent overflow: accumulated rate x time exceeds the safe limit",
  "0x9f9aa4e2": "E728: Oracle index is at its floor — swap entry refused to protect settlement pricing",
  "0x211bb593": "E729: bucketInterval too fine: bucketInterval * MAX_ACTIVE_WINDOWS must be >= swapTerm",
  "0x562e7ccd": "E730: Internal invariant violated during virtual settlement — please report this",
  "0xb2fe09da": "E732: Buy rate limit cannot exceed 100% of the pool per window",

  // Permissionless vault-adapter exits (raised by SwapCore on forceDeallocate)
  "0x090eff18": "E420: Cannot force-deallocate while the vault's profit-vesting window is active",
  "0x901f7d3b":
    "E421: Cannot force-deallocate while the market has a pending liquidation — liquidate first, or the allocator can deallocate",
  "0x1db93e81":
    "E422: Cannot force-deallocate: the exit would forfeit value to the market's other LPs — wait for the book to settle or vesting gains to finish dripping, or the allocator can deallocate",

  // The E420/E421 predecessors, raised by KairosMarketAdapter itself before the guards moved into
  // SwapCore. Adapters built from the already-deployed factories (sepolia, base) still revert with
  // these, so the map keeps both generations until those adapters are retired.
  "0x35f520b4":
    "ForceDeallocateBlockedWhileVesting: Cannot force-deallocate while the vault's profit-vesting window is active",
  "0x741bad1a":
    "ForceDeallocateBlockedWhileLiquidatable: Cannot force-deallocate while the market has a pending liquidation — liquidate first, or the allocator can deallocate",

  // Adapter / Wrapper Errors (named custom errors, no E-code)
  "0x74200b06": "CoreLocked: Action unavailable while a SwapCore operation is in progress — try again",

  // Rate order book errors (contracts/rateorderbook, named custom errors, no E-code)
  "0xd92e233d": "ZeroAddress: An address can't be zero",
  "0x1f2a2005": "ZeroAmount: Enter an amount above zero",
  "0x207d669d": "MisalignedExpiry: That expiry isn't one of the book's series times",
  "0xe72e6044": "SeriesExists: This series is already open",
  "0x85b212d2": "SeriesNotOpenYet: This series can't open yet: it opens one series length before its expiry",
  "0xe3f4b84c": "SeriesNotOpen: This series isn't open",
  "0xe3cd7417": "SeriesFinalized: This series has already settled",
  "0x98d2f5d9": "SeriesNotFinalized: This series hasn't settled yet: finalize it first",
  "0xe2c865df": "TradingClosed: Trading has closed for this series",
  "0xd0404f85": "NotExpired: This series hasn't reached its expiry yet",
  "0xce8ef7fc": "InvalidTick: That rate is outside the book's range",
  "0x950466ea":
    "InvalidNotional: The notional is below the book's minimum order or above the series' open-interest cap",
  "0x07330df1": "InvalidGoodTill: An order's expiry must be at least 15 minutes away",
  "0xb82a55e5": "InvalidMaxFills: The fill limit must be between 1 and the book's maximum",
  "0x7440b383": "WouldCross: This post-only order would fill on arrival: untick Post only or change the rate",
  "0xb838de96": "UnknownOrder: That order no longer exists: it may have filled, expired or been cancelled",
  "0xf6412b5a": "NotOrderOwner: Only the order's owner can cancel it",
  "0x3a23d825": "InsufficientCollateral: Not enough free collateral in this series: deposit more or reduce the size",
  "0xbea65360": "OpenInterestCap: This trade would take the series past its open-interest cap",
  "0xccc99960": "OpenInterestNotRaised: A series' open-interest cap can only be raised",
  "0x935d630c": "DepositCapExceeded: The order book's deposit cap is full",
  "0xef47f9c3": "NoSettlementObservation: The index at expiry isn't available yet: try again shortly",
  "0x646cf558": "AlreadyClaimed: You've already claimed this series",
  "0xde3876b9": "InsolventAccount: This account's loss exceeds its collateral, so it can't be claimed",
  "0x35be3ac8": "InvalidConfig: The order book's configuration is invalid",
  "0x2d8768f9": "InvalidFees: Those fees are outside the allowed range",
  "0x33af9e3e": "InvalidBandHalfWidth: That settlement band width is outside the allowed range",
  "0x0f1c64fc": "IndexUnavailable: The rate source can't be read right now: try again shortly",
  "0x974feef0":
    "IndexRollback: The rate source reported an index below one already recorded: trading waits until it recovers",
  "0x02633a04": "BandExhausted: The rate has reached the top of this series' settlement band, so trading has stopped",
  "0x7f659198": "NoBandCheckpoint: The book has no index checkpoint 12–48 hours old to centre a new series on yet",
  "0xf8ffbade": "HourNotReported: This hour's funding hasn't been reported yet: try again shortly",
  "0x354e5a39": "NoBandHistory: The funding feed doesn't hold the last 24 hours needed to centre a new series yet",
  "0xa20d1280":
    "FillBelowMinimum: The book changed before your order landed, so less would have filled than the preview showed. Nothing was traded: check the book and try again",
  "0xd93c0665": "EnforcedPause: This contract is paused",

  // Standard OpenZeppelin v5 ERC-20 / SafeERC20 errors — thrown by the swap tokens
  // themselves on approve/transfer paths, not by Kairos contracts.
  "0xe450d38c": "ERC20InsufficientBalance: Your token balance is lower than the amount this transaction moves",
  "0x96c6fd1e": "ERC20InvalidSender: The token rejected the sending address",
  "0xec442f05": "ERC20InvalidReceiver: The token rejected the receiving address",
  "0xfb8f41b2":
    "ERC20InsufficientAllowance: The token allowance for this spender is lower than required — approve first",
  "0xe602df05": "ERC20InvalidApprover: The token rejected the approving address",
  "0x94280d62": "ERC20InvalidSpender: The token rejected the spender address for this approval",
  "0x5274afe7": "SafeERC20FailedOperation: The token returned failure from a transfer/approve call",
};

/** Find the decoded revert error anywhere in a viem error's cause chain. A bare
 *  `walk()` returns the DEEPEST cause — usually the raw RPC error whose details
 *  are just "execution reverted" — while the decoded ContractFunctionRevertedError
 *  (errorName + args, or the raw 4-byte signature) sits higher in the chain. */
export const findRevertedError = (error: any): ContractFunctionRevertedError | undefined => {
  const found = error?.walk?.((e: unknown) => e instanceof ContractFunctionRevertedError);
  return found instanceof ContractFunctionRevertedError ? found : undefined;
};

/** True when the error represents a DETERMINISTIC on-chain revert:
 *   - a revert payload (decoded custom error, Error(string)/Panic, or an
 *     unrecognized 4-byte selector), or
 *   - empty revert data — `raw === "0x"` from a bare revert()/require(false), or
 *   - a message-only "execution reverted[: reason]" (how some nodes report reverts
 *     without attaching data).
 *  viem also SYNTHESIZES a ContractFunctionRevertedError out of any internal
 *  JSON-RPC error (-32603) whose message it then presents as a "revert reason" —
 *  a wallet/RPC failure like "Unexpected error" ends up reading as `approve
 *  reverted: Unexpected error`. Those synthetic errors carry no raw payload (not
 *  even "0x") and no revert-shaped message, and this returns false for them. */
export const isDeterministicRevert = (error: any): boolean => {
  const reverted = findRevertedError(error);
  if (!reverted) return false;
  // `raw` is the revert data the RPC attached — present (even as "0x") only for
  // actual reverts; viem leaves it undefined on synthesized message-only errors.
  const raw = (reverted as { raw?: string }).raw;
  if (!!reverted.data || !!reverted.signature || !!raw) return true;
  return /execution reverted/i.test(reverted.reason ?? "");
};

/** True for a deterministic revert that carries NO decodable information at all:
 *  empty revert data ("0x"), or a bare "execution reverted" with no reason text.
 *  This is the signature of solc-0.4-era `require(...)` guards — USDT's
 *  non-zero → non-zero approve race rule among them — whereas modern tokens revert
 *  with a reason string or custom error. Callers use it to gate USDT-style
 *  workarounds narrowly, so a token failing for a REASONED cause isn't mistaken
 *  for one that merely wants an allowance reset. */
export const isBareRevert = (error: any): boolean => {
  const reverted = findRevertedError(error);
  if (!reverted) return false;
  if (reverted.data || reverted.signature) return false;
  const raw = (reverted as { raw?: string }).raw;
  if (raw === "0x") return true;
  return /^execution reverted:?$/i.test((reverted.reason ?? "").trim());
};

/** Extract the bare error code ("E415") from a viem/wagmi error, or undefined.
 *  The Views preview functions revert with these codes as state signals (E414 floor-priced
 *  pool, E415 expired-unsettled swap at the queue head, E419 settlement vesting still
 *  dripping, ...) — callers branch on the code rather than rendering the message. */
export const extractErrorCode = (error: any): string | undefined => {
  if (!error) return undefined;
  const walked = error?.walk ? error.walk() : error;

  const errorName = findRevertedError(error)?.data?.errorName || walked?.data?.errorName || error?.data?.errorName;
  if (typeof errorName === "string" && /^E\d{3}$/.test(errorName)) return errorName;

  const candidates: Array<string | undefined> = [
    walked?.shortMessage,
    walked?.message,
    error?.shortMessage,
    error?.message,
    error?.cause?.message,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const match = String(candidate).match(/E\d{3}/);
    if (match) return match[0];
  }
  return undefined;
};

export const getFriendlyErrorMessage = (error: any): string | null => {
  const walked = error?.walk ? error.walk() : error;

  // Most reliable path: the decoded revert error in the cause chain carries the
  // errorName (when the selector is in the ABI) and the raw 4-byte signature
  // (always) — no message-string scraping needed.
  const reverted = findRevertedError(error);
  if (reverted) {
    const revertedSelector = (reverted.signature ?? "").toLowerCase();
    if (revertedSelector && ERROR_CODE_MAP[revertedSelector]) return ERROR_CODE_MAP[revertedSelector];
  }

  // Check for error name in data.errorName (most reliable for custom errors)
  const errorName = reverted?.data?.errorName || walked?.data?.errorName || error?.data?.errorName;
  if (errorName) {
    // errorName is typically just "E550", "E401", etc.
    for (const message of Object.values(ERROR_CODE_MAP)) {
      if (message.startsWith(errorName + ":")) {
        return message;
      }
    }
  }

  // Fallback: search through message fields for error selector or error name
  const candidates: Array<string | undefined> = [
    walked?.shortMessage,
    walked?.message,
    error?.shortMessage,
    error?.message,
    error?.cause?.message,
    typeof error === "string" ? error : undefined,
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const candidateStr = typeof candidate === "string" ? candidate : String(candidate);
    const lower = candidateStr.toLowerCase();

    // Try to match by selector (0x47b86a95)
    for (const code of Object.keys(ERROR_CODE_MAP)) {
      if (lower.includes(code)) {
        return ERROR_CODE_MAP[code];
      }
    }

    // Try to match by error name pattern (E550, E401, etc.)
    const errorNameMatch = candidateStr.match(/E\d{3}/);
    if (errorNameMatch) {
      const foundErrorName = errorNameMatch[0];
      for (const message of Object.values(ERROR_CODE_MAP)) {
        if (message.startsWith(foundErrorName + ":")) {
          return message;
        }
      }
    }
  }

  return null;
};
