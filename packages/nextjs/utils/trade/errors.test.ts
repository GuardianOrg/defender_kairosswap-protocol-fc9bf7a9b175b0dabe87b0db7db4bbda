/**
 * Run: pnpm test:trade
 */
import {
  type BuyErrorKind,
  CLASSIFIED_BUY_ERROR_CODES,
  buyErrorCode,
  buyErrorDetail,
  classifyBuyError,
  clearsAcknowledgement,
  isMinedRevert,
  lacksGasFunds,
} from "./errors";
import fs from "node:fs";
import path from "node:path";
import {
  type Abi,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  HttpRequestError,
  UserRejectedRequestError,
  WaitForTransactionReceiptTimeoutError,
  parseAbi,
  toFunctionSelector,
} from "viem";
import { ERROR_CODE_MAP } from "~~/utils/scaffold-eth/friendlyError";
import { TransactionCancelledError, recordBroadcastHash } from "~~/utils/transactorOutcome";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = got === want;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${String(got)}, want ${String(want)}`);
};

const SWAP_CORE = "0x9aE5101c6218b36c1d19D4a2e9Eb0cE3606eB4F0" as const; // contains "E510" and "E360" mid-word
const ERRORS_ABI = parseAbi(CLASSIFIED_BUY_ERROR_CODES.map(c => `error ${c}()`));
const BUY_ABI = [
  ...ERRORS_ABI,
  ...parseAbi([
    "function buySwap(bytes32 marketId, uint256 notionalAmount, address onBehalfOf, int256 rateBound, uint256 maxMarkup, uint256 maxTotalIn)",
  ]),
] as Abi;
const ARGS = [`0x${"97".repeat(32)}`, 1000n, SWAP_CORE, 1n, 0n, 2n];

/** What wagmi's writeContract throws for a revert caught in simulation. */
const revertOf = (code: string, abi: Abi = BUY_ABI) =>
  new ContractFunctionExecutionError(
    new ContractFunctionRevertedError({ abi, data: toFunctionSelector(`${code}()`), functionName: "buySwap" }),
    { abi: BUY_ABI, functionName: "buySwap", args: ARGS, contractAddress: SWAP_CORE },
  );

// ── Every classified code exists in the contracts and in the selector map ──
const errorsSol = path.resolve(__dirname, "../../../hardhat/contracts/lib/Errors.sol");
const solidity = fs.existsSync(errorsSol) ? fs.readFileSync(errorsSol, "utf8") : undefined;
eq("Errors.sol found", solidity !== undefined, true);
for (const code of CLASSIFIED_BUY_ERROR_CODES) {
  eq(`${code} is declared in Errors.sol`, new RegExp(`error ${code}\\(\\);`).test(solidity ?? ""), true);
  const selector = toFunctionSelector(`${code}()`);
  eq(`${code} selector ${selector} maps to ${code}`, ERROR_CODE_MAP[selector]?.startsWith(`${code}:`), true);
}

// ── Decoded reverts (the ABI knows the error) ──
const expected: Record<string, string> = {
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
for (const [code, kind] of Object.entries(expected)) {
  eq(`decoded ${code}`, classifyBuyError(revertOf(code)), kind);
  eq(`decoded ${code}: code`, buyErrorCode(revertOf(code)), code);
}
eq("every classified code is tested", CLASSIFIED_BUY_ERROR_CODES.length, Object.keys(expected).length);

// ── Undecoded reverts (the ABI lacks the error; viem keeps only the selector) ──
eq("undecoded E510 by selector", classifyBuyError(revertOf("E510", [])), "rateMoved");
eq("undecoded E423 by selector", classifyBuyError(revertOf("E423", [])), "hourlyLimit");
eq("undecoded E304 by selector", classifyBuyError(revertOf("E304", [])), "terminated");
// A pre-flight revert no kind names: refused before sending, with the contracts' own words for it.
eq("unclassified Kairos code (E512)", classifyBuyError(revertOf("E512", parseAbi(["error E512()"]))), "notSent");
eq(
  "unclassified Kairos code: detail from the error map",
  buyErrorDetail(revertOf("E512", parseAbi(["error E512()"]))),
  Object.values(ERROR_CODE_MAP).find(m => m.startsWith("E512:")),
);
eq("undecoded unknown selector: notSent", classifyBuyError(revertOf("E999", [])), "notSent");
eq("undecoded unknown selector: no detail", buyErrorDetail(revertOf("E999", [])), undefined);

// ── Message-only shapes (nodes that report a revert as text) ──
eq("execution reverted: E503", classifyBuyError(new Error("execution reverted: E503")), "belowMin");
eq(
  "E508 in a nested cause",
  classifyBuyError({ message: "failed", cause: { message: "reverted with E508()" } }),
  "capacity",
);
eq("E610 in shortMessage", classifyBuyError({ shortMessage: "The contract reverted. E610" }), "oracle");

// ── A code-like run inside a hex address is not a code ──
const addressOnly = new Error(`Contract Call:\n  address: ${SWAP_CORE}\n  function: buySwap(...)`);
eq("hex address alone: no code", buyErrorCode(addressOnly), undefined);
eq("hex address alone: other", classifyBuyError(addressOnly), "other");
eq("hex address before a real code", classifyBuyError(new Error(`call to ${SWAP_CORE} reverted: E423`)), "hourlyLimit");

// ── Rejections ──
const rejected = new ContractFunctionExecutionError(
  new UserRejectedRequestError(new Error("User denied transaction signature.")),
  { abi: BUY_ABI, functionName: "buySwap", args: ARGS, contractAddress: SWAP_CORE },
);
eq("viem UserRejectedRequestError", classifyBuyError(rejected), "rejected");
eq("EIP-1193 4001", classifyBuyError({ code: 4001, message: "User rejected the request." }), "rejected");
eq("4001 in a cause", classifyBuyError({ message: "Request failed", cause: { code: 4001 } }), "rejected");
eq("wallet wording only", classifyBuyError(new Error("User denied transaction signature")), "rejected");
eq(
  "Safe proposal rejected",
  classifyBuyError(
    Object.assign(new Error("The transaction was rejected in your Safe."), {
      name: "SafeTransactionFailedError",
    }),
  ),
  "rejected",
);

// ── Mined reverts: the receipt reverted, and nothing says why ──
/**
 * utils/safeWallet's SafeTransactionFailedError, rebuilt with the same name and messages: importing it would load
 * wagmiConfig, whose transports keep this script from exiting.
 */
const safeFailed = (status: "FAILED" | "CANCELLED") =>
  Object.assign(
    new Error(
      status === "CANCELLED"
        ? "The transaction was rejected in your Safe."
        : "The transaction was executed by your Safe but failed on-chain.",
    ),
    { name: "SafeTransactionFailedError" },
  );
eq("transactor: receipt reverted", classifyBuyError(new Error("Transaction reverted")), "reverted");
eq(
  "transactor's error in a cause",
  classifyBuyError({ message: "Failed", cause: new Error("Transaction reverted") }),
  "reverted",
);
eq("Safe executed it and it failed", classifyBuyError(safeFailed("FAILED")), "reverted");
eq("Safe rejected it: a rejection", classifyBuyError(safeFailed("CANCELLED")), "rejected");
eq("isMinedRevert: Safe rejection is not one", isMinedRevert(safeFailed("CANCELLED")), false);
// A revert caught in simulation never reached the chain, even though viem's message says "reverted".
const simulatedNoData = new ContractFunctionExecutionError(
  new ContractFunctionRevertedError({ abi: BUY_ABI, functionName: "buySwap", message: "execution reverted" }),
  { abi: BUY_ABI, functionName: "buySwap", args: ARGS, contractAddress: SWAP_CORE },
);
eq("simulated revert without data: not mined", isMinedRevert(simulatedNoData), false);
eq("simulated revert without data: notSent", classifyBuyError(simulatedNoData), "notSent");
eq(
  "simulated revert without data: no detail (the address's E-runs are not codes)",
  buyErrorDetail(simulatedNoData),
  undefined,
);
// No ETH for the fee: refused by the wallet or the node before anything was sent.
const noGas = Object.assign(new Error("insufficient funds for gas * price + value"), {
  name: "InsufficientFundsError",
});
eq("insufficient funds: notSent", classifyBuyError(noGas), "notSent");
eq("insufficient funds: lacksGasFunds", lacksGasFunds(noGas), true);
eq(
  "insufficient funds in a cause",
  lacksGasFunds({ message: "Failed", cause: { message: "Insufficient funds for gas" } }),
  true,
);
eq("a revert is not a gas shortfall", lacksGasFunds(simulatedNoData), false);
eq("simulated E512 is not mined", isMinedRevert(revertOf("E512", parseAbi(["error E512()"]))), false);
eq("a code wins over the mined shape", classifyBuyError(new Error("Transaction reverted: E510")), "rateMoved");

// ── After broadcast: what useTransactor established once the transaction left the wallet ──
const TX_HASH = `0x${"ab".repeat(32)}` as const;
const cancelledInWallet = new TransactionCancelledError("cancelled", TX_HASH);
eq("cancelled in the wallet", classifyBuyError(cancelledInWallet), "cancelled");
eq("replaced by another call", classifyBuyError(new TransactionCancelledError("replaced", TX_HASH)), "cancelled");
eq("cancelled, wrapped in a cause", classifyBuyError({ message: "Failed", cause: cancelledInWallet }), "cancelled");

/** An error the transactor threw after broadcast with no receipt: the hash is recorded, the error left as is. */
const sentThen = <E>(error: E): E => {
  recordBroadcastHash(error, TX_HASH);
  return error;
};
const receiptTimeout = new WaitForTransactionReceiptTimeoutError({ hash: TX_HASH });
const pollFailed = new HttpRequestError({ url: "https://rpc.example", status: 429, details: "Too Many Requests" });
eq("receipt timeout before the record: other", classifyBuyError(receiptTimeout), "other");
eq("RPC 429 before the record: other", classifyBuyError(pollFailed), "other");
eq("receipt timeout after broadcast", classifyBuyError(sentThen(receiptTimeout)), "unconfirmed");
eq("RPC 429 while polling after broadcast", classifyBuyError(sentThen(pollFailed)), "unconfirmed");
eq(
  "after broadcast, text that reads like a decline",
  classifyBuyError(sentThen(new Error("Request rejected by the RPC: user denied access"))),
  "unconfirmed",
);
eq(
  "after broadcast, text with a code in it",
  classifyBuyError(sentThen(new Error("upstream said execution reverted: E510"))),
  "unconfirmed",
);
eq(
  "after broadcast, a Safe receipt wait that failed",
  classifyBuyError(sentThen(new Error("Timed out while waiting for transaction"))),
  "unconfirmed",
);
eq("a recorded mined revert stays a revert", classifyBuyError(sentThen(new Error("Transaction reverted"))), "reverted");
eq(
  "a recorded error in a cause",
  classifyBuyError({ message: "Failed to buy", cause: sentThen(new Error("socket hang up")) }),
  "unconfirmed",
);

// ── Which kinds send the user back to re-confirm (§4: the acknowledgement clears) ──
const kinds: BuyErrorKind[] = [
  "rejected",
  "rateMoved",
  "belowMin",
  "capacity",
  "hourlyLimit",
  "oracle",
  "terminated",
  "reverted",
  "cancelled",
  "unconfirmed",
  "notSent",
  "other",
];
const CLEARS = new Set<BuyErrorKind>(["rateMoved", "reverted", "cancelled", "unconfirmed", "other"]);
for (const kind of kinds) {
  eq(`clearsAcknowledgement(${kind})`, clearsAcknowledgement(kind), CLEARS.has(kind));
}

// ── Everything else ──
eq("network error", classifyBuyError(new Error("HTTP request failed. Status: 503")), "other");
eq("undefined", classifyBuyError(undefined), "other");
eq("null", classifyBuyError(null), "other");
eq("a bare string with a code", classifyBuyError("execution reverted: E511"), "rateMoved");

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("All trade errors tests passed");
