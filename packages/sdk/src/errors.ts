import { BaseError, ContractFunctionRevertedError } from "viem";

/**
 * [selector, error name, message] for every Kairos custom error, the adapter and wrapper errors,
 * and the OpenZeppelin ERC-20 errors swap tokens raise. Selectors are listed, not derived, because
 * some errors carry arguments. An error code's meaning can change between deployments while its
 * selector stays the same, so this table tracks the current contracts.
 */
const ERRORS: readonly (readonly [selector: string, name: string, message: string])[] = [
  ["0x3ea10c8a", "E102", "Invalid admin address"],
  ["0x69a5901a", "E103", "Invalid address (cannot be zero)"],
  ["0x957c96b7", "E150", "Insufficient ETH for market creation fee"],
  ["0x4cc56e0c", "E151", "ETH transfer failed"],
  ["0xe20ffde8", "E152", "Fee token transferred an unexpected amount (non-standard / fee-on-transfer token)"],
  ["0x8f63f571", "E153", "Market creation deadline passed"],
  ["0x5d291064", "E154", "Live creation fee token differs from expectedFeeToken"],
  ["0x3a8fc736", "E155", "Live creation fee exceeds maxFeeAmount"],
  ["0x4d3ca3a2", "E201", "User not whitelisted"],
  ["0x754d1f4d", "E202", "Not market owner"],
  ["0x1517f497", "E203", "Not swap owner"],
  ["0x4fc7896f", "E205", "Market LP whitelist not enabled"],
  ["0xf3e940b0", "E206", "Not authorized to act on behalf"],
  ["0x45038ac0", "E300", "Market does not exist"],
  ["0x306e0003", "E301", "Market already exists"],
  ["0x4ec964cf", "E304", "Market terminated"],
  ["0x9ae30936", "E400", "Invalid amount"],
  ["0x4fa76fc5", "E404", "Insufficient pool collateral"],
  ["0xf95c2d30", "E423", "This market's buy capacity for the hour is used up \u2014 try a smaller amount, or wait a few minutes for it to refill"],
  ["0xf3305048", "E405", "Insufficient available collateral"],
  ["0x5547785c", "E407", "No pool shares exist"],
  ["0x582c99f7", "E411", "Fewer shares would be minted than your minimum (slippage protection)"],
  ["0xf4c52847", "E412", "Less collateral would be received than your minimum (slippage protection)"],
  ["0x1b1a0d74", "E413", "Withdrawal blocked: LP shares deposited in this same block are still vesting"],
  ["0x7c3156a9", "E414", "Pool is underwater with active swaps \u2014 deposits are blocked"],
  ["0x6e643355", "E415", "Expired unsettled swaps exist \u2014 settle them before depositing/withdrawing"],
  ["0xd9c14c94", "E416", "Last share locked: active swaps require at least 1 share outstanding"],
  ["0xb8e31adb", "E417", "Profit-vest cap is active on a full last-LP exit \u2014 wait for the vest to expire or withdraw partially, leaving shares outstanding"],
  ["0x49c3e6e7", "E418", "More shares would be burned than your maximum (slippage protection)"],
  ["0xc3cad0e6", "E419", "Settlement gains are still vesting into the pool on a full last-LP exit \u2014 wait for the drip to finish or withdraw partially, leaving shares outstanding"],
  ["0x180ab7c8", "E450", "Rate data for this swap's expiry isn't available yet \u2014 try again shortly"],
  ["0xd3b08d30", "E451", "Not enough gas to verify the oracle before fallback settlement \u2014 retry with a higher gas limit"],
  ["0x275b6ee3", "E500", "Swap does not exist"],
  ["0xcf6badb8", "E501", "Swap already settled"],
  ["0x089ea6a6", "E502", "Swap is expired"],
  ["0x023e8092", "E503", "Buyer or LP collateral below minimum threshold"],
  ["0xad1dad4a", "E506", "Cannot exit this early"],
  ["0xfed9f6a6", "E507", "Swap not liquidatable"],
  ["0xd005d060", "E508", "Insufficient liquidity"],
  ["0xdc45588a", "E509", "Zero notional amount"],
  ["0xfc91b787", "E510", "Swap rate exceeds your maximum (slippage protection)"],
  ["0x2851424b", "E511", "Fee markup exceeds your maximum (slippage protection)"],
  ["0x2a100851", "E512", "Negative base rate not allowed on a cumulative-index reference oracle"],
  ["0x0d659bb2", "E513", "Total tokens pulled exceeds your maximum (slippage protection)"],
  ["0x47b86a95", "E550", "Early exit not allowed for this market"],
  ["0x99f14336", "E552", "Exit payout fell below your minimum (slippage protection)"],
  ["0x4ee5e577", "E600", "Base rate oracle must implement IBaseRateOracle"],
  ["0x85c3fe33", "E602", "Risk premium oracle must implement IRateOracle"],
  ["0x817c238b", "E603", "Base rate oracle answer is invalid"],
  ["0x70ba5fb4", "E605", "Risk premium oracle answer is invalid \u2014 quotes are unavailable until it updates"],
  ["0x76cb4fac", "E606", "Oracle returned invalid or zero data"],
  ["0xa60c7e0d", "E607", "Convention mismatch for already-initialized oracle"],
  ["0x9ef99007", "E608", "Oracle not initialized"],
  ["0x9d65a9f0", "E609", "Invalid oracle address"],
  ["0xd91e5bf4", "E610", "Oracle data is stale \u2014 quotes and leverage are unavailable until the oracle updates"],
  ["0x04800da8", "E611", "Invalid base rate oracle"],
  ["0x85682b25", "E612", "Risk premium cannot be negative"],
  ["0x58938c81", "E613", "Base oracle tenor-quote attestation doesn't match the market's rate convention"],
  ["0x0ff1199a", "E614", "Floating-slot base oracle must not attest a compounded-equivalent tenor quote"],
  ["0xbe35fc4d", "E615", "Paired base-rate oracles must derive from one shared observation ring"],
  ["0x2a34aae3", "E702", "Trade size exceeds available liquidity"],
  ["0x426b9248", "E703", "numBuckets must be between 1 and MAX_NUM_BUCKETS (181)"],
  ["0x93c6ad73", "E704", "bucketInterval must be between 1200 and swapTerm"],
  ["0x34695278", "E705", "numBuckets * bucketInterval must be >= swapTerm"],
  ["0x6ad809b1", "E706", "totalLiquidity is zero"],
  ["0x8787f381", "E707", "availableLiquidity exceeds totalLiquidity"],
  ["0x4ac0f90c", "E710", "Invalid reference rate oracle address"],
  ["0xc55abc1e", "E711", "Invalid base swap rate oracle address"],
  ["0x41803f85", "E712", "Invalid swap token address"],
  ["0x48e51e97", "E713", "Invalid leverage multiplier"],
  ["0x87b58bef", "E714", "Invalid liquidation incentive"],
  ["0x676b7633", "E715", "Invalid swap term"],
  ["0x4b618489", "E716", "Kink utilization must be < 100%"],
  ["0x2abb04b8", "E717", "Early exit fee must be <= 100%"],
  ["0x97a9f7ca", "E718", "utilFeeSlopeWad must be <= 1000%"],
  ["0xf0a05ce4", "E719", "maxKinkFeeWad must be <= 1000%"],
  ["0x13fc26bb", "E720", "Invalid rate type"],
  ["0x7d6f02e1", "E721", "minCollateral must be > 0"],
  ["0x622fc97c", "E722", "Bucket interval must be > 0"],
  ["0x83063e12", "E723", "Number of buckets must be > 0"],
  ["0x94a65147", "E724", "Arithmetic overflow converting an oracle value (uint256 to int256)"],
  ["0xb075793e", "E725", "Oracle rate is out of the safe range \u2014 try again shortly"],
  ["0x5b1a3872", "E726", "Compound exponent overflow: accumulated rate x time exceeds the safe limit"],
  ["0x9f9aa4e2", "E728", "Oracle index is at its floor \u2014 swap entry refused to protect settlement pricing"],
  ["0x211bb593", "E729", "bucketInterval too fine: bucketInterval * MAX_ACTIVE_WINDOWS must be >= swapTerm"],
  ["0x562e7ccd", "E730", "Internal invariant violated during virtual settlement \u2014 please report this"],
  ["0xb2fe09da", "E732", "Buy rate limit cannot exceed 100% of the pool per window"],
  ["0x090eff18", "E420", "Cannot force-deallocate while the vault's profit-vesting window is active"],
  ["0x901f7d3b", "E421", "Cannot force-deallocate while the market has a pending liquidation \u2014 liquidate first, or the allocator can deallocate"],
  ["0x1db93e81", "E422", "Cannot force-deallocate: the exit would forfeit value to the market's other LPs \u2014 wait for the book to settle or vesting gains to finish dripping, or the allocator can deallocate"],
  ["0x35f520b4", "ForceDeallocateBlockedWhileVesting", "Cannot force-deallocate while the vault's profit-vesting window is active"],
  ["0x741bad1a", "ForceDeallocateBlockedWhileLiquidatable", "Cannot force-deallocate while the market has a pending liquidation \u2014 liquidate first, or the allocator can deallocate"],
  ["0x74200b06", "CoreLocked", "Action unavailable while a SwapCore operation is in progress \u2014 try again"],
  ["0xe450d38c", "ERC20InsufficientBalance", "Your token balance is lower than the amount this transaction moves"],
  ["0x96c6fd1e", "ERC20InvalidSender", "The token rejected the sending address"],
  ["0xec442f05", "ERC20InvalidReceiver", "The token rejected the receiving address"],
  ["0xfb8f41b2", "ERC20InsufficientAllowance", "The token allowance for this spender is lower than required \u2014 approve first"],
  ["0xe602df05", "ERC20InvalidApprover", "The token rejected the approving address"],
  ["0x94280d62", "ERC20InvalidSpender", "The token rejected the spender address for this approval"],
  ["0x5274afe7", "SafeERC20FailedOperation", "The token returned failure from a transfer/approve call"],
  ["0x17693520", "E731", "Rate index exceeds the uint208 snapshot bound"],
  ["0x8b892ee7", "NotSwapOwner", "Only the swap owner can wrap it"],
  ["0x7619de90", "SwapAlreadyWrapped", "This swap is already wrapped"],
  ["0x1a837e42", "SwapNotWrapped", "This token does not wrap a swap"],
  ["0xe6771b5b", "SwapSettled", "The swap is already settled"],
  ["0x1a40316d", "SwapDoesNotExist", "Swap does not exist"],
  ["0x59dc379f", "NotTokenOwner", "Only the NFT holder can do this (ERC-721 approvals do not grant position management)"],
  ["0x05ea5a58", "WrapperNotAuthorized", "Authorize the position wrapper on SwapCore (setAuthorization) before wrapping"],
  ["0xd92e233d", "ZeroAddress", "Address cannot be zero"],
  ["0x138fea3d", "EscrowPending", "A settlement payout is in escrow: call claimEscrow on the wrapper first"],
];

/** Message by error name, e.g. KAIROS_ERROR_MESSAGES.E510. */
export const KAIROS_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.fromEntries(
  ERRORS.map(([, name, message]) => [name, message]),
);

const BY_SELECTOR: ReadonlyMap<string, readonly [string, string]> = new Map(
  ERRORS.map(([selector, name, message]) => [selector, [name, message] as const]),
);

export interface KairosRevert {
  /** Error name, e.g. "E510" or "SwapNotSettled". */
  name: string;
  /** Human-readable description; undefined for errors outside the table. */
  message: string | undefined;
  /** 4-byte selector when the revert couldn't be decoded against the ABI. */
  selector?: string;
}

/**
 * Identify the Kairos revert inside any viem error (simulate, write, estimateGas, call). Returns
 * undefined when the error isn't a contract revert (RPC failure, user rejection...). Works for
 * errors raised by libraries whose selectors aren't in the calling contract's ABI.
 */
export function parseKairosError(error: unknown): KairosRevert | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const reverted = error.walk(e => e instanceof ContractFunctionRevertedError);
  if (!(reverted instanceof ContractFunctionRevertedError)) return undefined;
  const name = reverted.data?.errorName;
  if (name) return { name, message: KAIROS_ERROR_MESSAGES[name] ?? reverted.reason };
  const selector = reverted.signature;
  if (selector) {
    const known = BY_SELECTOR.get(selector.toLowerCase());
    return known ? { name: known[0], message: known[1], selector } : { name: selector, message: undefined, selector };
  }
  return reverted.reason ? { name: "Error", message: reverted.reason } : undefined;
}

/** One-line description of any error, preferring the decoded Kairos revert. */
export function describeError(error: unknown): string {
  const revert = parseKairosError(error);
  if (revert) return revert.message ? `${revert.name}: ${revert.message}` : `Reverted with ${revert.name}`;
  if (error instanceof BaseError) return error.shortMessage;
  return error instanceof Error ? error.message : String(error);
}
