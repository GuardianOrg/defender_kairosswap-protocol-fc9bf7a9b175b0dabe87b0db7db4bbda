import { findRevertedError, getFriendlyErrorMessage } from "./friendlyError";
import { BaseError as BaseViemError } from "viem";

/**
 * Parses an viem/wagmi error to get a displayable string
 * @param e - error object
 * @returns parsed error string
 */
export const getParsedError = (error: any): string => {
  // Recognized Kairos error (mapped by decoded errorName or raw selector) — the
  // human-readable reason beats anything viem formats.
  const friendly = getFriendlyErrorMessage(error);
  if (friendly) return friendly;

  // Decoded (or raw) contract revert. This must be checked BEFORE the deepest
  // cause: `walk()` with no predicate lands on the raw RPC error whose details
  // are just "execution reverted", discarding the reason that the
  // ContractFunctionRevertedError higher in the chain still carries.
  const reverted = findRevertedError(error);
  if (reverted) {
    if (reverted.data) {
      // Standard Error(string) revert: show the reason string itself.
      if (reverted.data.errorName === "Error" && reverted.data.args?.length) {
        return `Transaction reverted: ${String(reverted.data.args[0])}`;
      }
      // Custom error decoded via the ABI: show name + args.
      const args = reverted.data.args?.toString() ?? "";
      return `Transaction reverted: ${reverted.data.errorName}(${args})`;
    }
    // Selector not in the ABI — surface the raw signature rather than nothing.
    if (reverted.signature) {
      return `Transaction reverted with unrecognized error ${reverted.signature}`;
    }
    // No revert payload — only a message. Two cases:
    //  a) some nodes report reverts message-only ("execution reverted: <reason>"):
    //     still a revert, surface the reason;
    //  b) viem synthesized this "revert" from an internal JSON-RPC error (-32603)
    //     that only carried a message (e.g. a wallet or RPC node returning
    //     "Unexpected error"). Presenting that as a contract revert is misleading
    //     and undebuggable — label it as the transport-level failure it is, with
    //     its JSON-RPC code.
    if (reverted.reason) {
      const revertMatch = reverted.reason.trim().match(/^execution reverted:?\s*(.*)$/is);
      if (revertMatch) {
        return revertMatch[1] ? `Transaction reverted: ${revertMatch[1]}` : "Transaction reverted without a reason";
      }
      const rpcCause = error?.walk?.((e: unknown) => typeof (e as { code?: unknown })?.code === "number") as
        | { code?: number }
        | undefined;
      const code = rpcCause?.code !== undefined ? ` (code ${rpcCause.code})` : "";
      return `Wallet/RPC error${code}: ${reverted.reason}. The transaction was not sent on-chain — this came from the wallet or RPC node, not a contract revert. Retry, and if it persists check the wallet's network/RPC settings.`;
    }
  }

  const parsedError = error?.walk ? error.walk() : error;

  if (parsedError instanceof BaseViemError) {
    if (parsedError.details) {
      return parsedError.details;
    }

    if (parsedError.shortMessage) {
      return parsedError.shortMessage;
    }

    return parsedError.message ?? parsedError.name ?? "An unknown error occurred";
  }

  return parsedError?.message ?? "An unknown error occurred";
};
