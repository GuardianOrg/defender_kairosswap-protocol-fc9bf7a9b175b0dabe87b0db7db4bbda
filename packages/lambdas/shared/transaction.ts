import { ethers } from "ethers";
import { writesEnabled } from "./writeGuard";

/**
 * Shared transaction utilities for Lambda functions.
 * Each lambda should create its own NonceManager and wallet instances.
 */

/** In-memory nonce tracker — cleared at the start of each Lambda invocation */
export class NonceManager {
  private nonces = new Map<string, number>();

  clear() {
    this.nonces.clear();
  }

  has(key: string) {
    return this.nonces.has(key);
  }

  get(key: string) {
    return this.nonces.get(key);
  }

  set(key: string, val: number) {
    this.nonces.set(key, val);
  }

  delete(key: string) {
    this.nonces.delete(key);
  }
}

/** Derive an HD wallet from mnemonic at the given derivation index */
export function deriveWallet(
  provider: ethers.AbstractProvider,
  mnemonic: string,
  accountIndex: number = 0,
): ethers.HDNodeWallet {
  const path = `m/44'/60'/0'/0/${accountIndex}`;
  const wallet = ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, path).connect(provider);
  console.log(`Derived wallet address: ${wallet.address} (path: ${path})`);
  return wallet;
}

/**
 * Wallet balance (ETH, formatted) for a contract's signer/runner. Pass a
 * `blockTag` (e.g. a receipt's blockNumber) to read the balance as of a specific
 * block — important right after a tx confirms, since the default "latest" read
 * can race the node's state update and return the pre-tx balance.
 */
export async function runnerBalanceEth(
  contract: ethers.Contract,
  blockTag?: ethers.BlockTag,
): Promise<string> {
  try {
    const runner = contract.runner as ethers.Signer;
    const provider = runner?.provider;
    if (!provider || !runner?.getAddress) return "unknown";
    const addr = await runner.getAddress();
    return ethers.formatEther(await provider.getBalance(addr, blockTag));
  } catch {
    return "unknown";
  }
}

/** Get current gas price with 20% buffer */
export async function getGasPrice(provider: ethers.AbstractProvider): Promise<bigint> {
  try {
    const feeData = await provider.getFeeData();
    const baseGasPrice = feeData.maxFeePerGas || feeData.gasPrice;
    if (!baseGasPrice) {
      throw new Error("Unable to get gas price from provider");
    }
    const bufferedGasPrice = (baseGasPrice * 120n) / 100n;
    console.log(
      `Gas price: ${ethers.formatUnits(baseGasPrice, "gwei")} gwei (base), ${ethers.formatUnits(bufferedGasPrice, "gwei")} gwei (buffered)`,
    );
    return bufferedGasPrice;
  } catch (error: any) {
    console.error(`Failed to get gas price: ${error.message}`);
    return ethers.parseUnits("20", "gwei");
  }
}

/** Estimate gas with 20% buffer and method-specific fallbacks */
export async function estimateGasWithBuffer(
  contract: ethers.Contract,
  methodName: string,
  args: any[],
  fallbackGas?: bigint,
): Promise<bigint> {
  try {
    const gasEstimate = await contract[methodName].estimateGas(...args);
    const bufferedGas = (gasEstimate * 120n) / 100n;
    console.log(`Gas estimate for ${methodName}: ${gasEstimate.toString()} (estimated), ${bufferedGas.toString()} (buffered)`);
    return bufferedGas;
  } catch (error: any) {
    console.error(`Failed to estimate gas for ${methodName}: ${error.message}`);
    const limit = fallbackGas ?? 500000n;
    console.log(`Using fallback gas limit for ${methodName}: ${limit.toString()}`);
    return limit;
  }
}

/**
 * Send a transaction with nonce management. Fire-and-forget (does not wait for confirmation).
 * When contract writes are disabled (see writeGuard), no-ops and returns `skipped: true`.
 *
 * `minGas` floors the gas limit for calls whose cost depends on the block they land in: the
 * estimate is taken against the latest block, and a call that does more work once the clock
 * crosses a boundary (e.g. RateUpDown.poke() at the top of an hour) would otherwise run out
 * of gas. Only gas used is paid, so a floor costs nothing beyond the upfront balance check.
 */
export async function sendTransaction(
  contract: ethers.Contract,
  methodName: string,
  args: any[],
  nonceManager: NonceManager,
  options?: { value?: bigint; fallbackGas?: bigint; minGas?: bigint },
): Promise<{ tx: any; receipt: null; skipped?: boolean }> {
  if (!writesEnabled()) {
    let target = "unknown";
    try {
      target = await contract.getAddress();
    } catch {
      /* keep "unknown" */
    }
    console.log(
      `[WRITES_DISABLED] skipped ${methodName} on ${target} args=${JSON.stringify(args, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`,
    );
    return { tx: null, receipt: null, skipped: true };
  }

  console.log(`Sending ${methodName} transaction...`);

  const gasPrice = await getGasPrice(contract.runner?.provider as ethers.AbstractProvider);
  let gasLimit = await estimateGasWithBuffer(contract, methodName, args, options?.fallbackGas);
  if (options?.minGas !== undefined && gasLimit < options.minGas) {
    console.log(
      `Raising gas limit for ${methodName} from ${gasLimit.toString()} to the ${options.minGas.toString()} floor`,
    );
    gasLimit = options.minGas;
  }

  const wallet = contract.runner as ethers.Wallet;
  if (!wallet) {
    throw new Error("Contract runner must be a wallet for nonce management");
  }

  const walletKey = wallet.address;
  let nonce: number;

  if (!nonceManager.has(walletKey)) {
    const pendingNonce = await wallet.getNonce("pending");
    const latestNonce = await wallet.getNonce("latest");
    console.log(`Nonce check for ${wallet.address}: latest=${latestNonce}, pending=${pendingNonce}`);
    nonce = pendingNonce;
    nonceManager.set(walletKey, nonce);
  } else {
    nonce = nonceManager.get(walletKey)!;
    console.log(`Using managed nonce for ${wallet.address}: ${nonce}`);
  }

  const txOptions: any = {
    gasPrice,
    gasLimit,
    nonce,
  };

  if (options?.value !== undefined) {
    txOptions.value = options.value;
    console.log(`Including value: ${ethers.formatEther(options.value)} ETH`);
  }

  try {
    const tx = await contract[methodName](...args, txOptions);
    console.log(`Transaction sent: ${tx.hash}`);
    nonceManager.set(walletKey, nonce + 1);
    console.log(`Incremented nonce to ${nonce + 1}`);
    return { tx, receipt: null };
  } catch (error: any) {
    if (
      error.code === "NONCE_EXPIRED" ||
      error.code === "REPLACEMENT_UNDERPRICED" ||
      error.message?.includes("nonce")
    ) {
      console.log(`Nonce error detected: ${error.message}. Clearing managed nonce for ${wallet.address}`);
      nonceManager.delete(walletKey);
    }
    throw error;
  }
}
