import { Contract, JsonRpcProvider, TypedDataDomain, TypedDataEncoder, TypedDataField, verifyTypedData } from "ethers";

/**
 * Server-side canonical copy of the Terms attestation EIP-712 message.
 *
 * MUST stay byte-for-byte identical to packages/nextjs/utils/termsAttestation.ts —
 * verification reconstructs the signed message from THESE constants (never from
 * client-supplied text), so a client that signed modified wording can never produce
 * a row: its signature won't verify against the canonical message. When the frontend
 * bumps TERMS_VERSION with new wording, add the new version's texts here.
 */
export const ATTESTATION_DOMAIN = {
  name: "Kairos Terms Attestation",
  version: "1",
} as const;

export const ATTESTATION_TYPES: Record<string, TypedDataField[]> = {
  Attestation: [
    { name: "wallet", type: "address" },
    { name: "termsVersion", type: "string" },
    { name: "agreement", type: "string" },
    { name: "statement", type: "string" },
    { name: "riskAcknowledgment", type: "string" },
    { name: "signedAt", type: "string" },
    { name: "referrer", type: "string" },
  ],
};

// A referrer is either the empty string (no referral) or an 8-char base62 id.
const REFERRER_RE = /^[0-9A-Za-z]{8}$/;

type CanonicalTexts = {
  agreement: string;
  statement: string;
  riskAcknowledgment: string;
};

// Attestation wording, revision 1. A Terms revision that leaves these sentences untouched
// maps its own version key to the same object: the version string is part of the signed
// message, so a fresh signature is still required. Define a V2 when any sentence changes.
const ATTESTATION_TEXTS_V1: CanonicalTexts = {
  agreement:
    "I have read and agree to the Kairos Terms of Service (https://kairosswap.com/terms) and Privacy Policy (https://kairosswap.com/privacy).",
  statement:
    "I certify that I am not a U.S. Person and am not located in, or a resident of, any Restricted Territory, as described in the Terms of Service.",
  riskAcknowledgment:
    "I understand and accept the risks of using the Services, including the possible loss of some or all of my funds.",
};

/** Canonical sentence texts per terms version. Every version here requires a signature. */
export const SIGNED_TERMS: Record<string, CanonicalTexts> = {
  "2026-07-15": ATTESTATION_TEXTS_V1,
  "2026-09-07": ATTESTATION_TEXTS_V1,
  "2026-10-20": ATTESTATION_TEXTS_V1,
};

const ERC1271_MAGIC_VALUE = "0x1626ba7e";
const ERC1271_ABI = ["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"];

// Bound every ERC-1271 eth_call. This endpoint is public and every non-recovering
// signature reaches the RPC path, so an unbounded call (ethers' default fetch timeout
// is minutes) would let garbage submissions pin requests open and burn RPC quota.
const ERC1271_TIMEOUT_MS = 5_000;

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ERC-1271 check timed out")), ms);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      err => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });

// Lazily-created providers for ERC-1271 checks only — EOA verification is pure math and
// needs no RPC. Reuses the repo-wide RPC_URL_* naming (see nextjs/app/api/rpc/[chainId]):
// set the same values on the API environment. A contract wallet is checked on every
// configured chain and accepted if any validates — the attestation is chain-agnostic
// (no chainId in the domain), and a Safe's owners are the same wherever it's deployed.
// Set as env vars or as keys of the API's Secrets Manager secret (config.ts copies them in).
export const RPC_URL_ENV_VARS = ["RPC_URL_BASE", "RPC_URL_MAINNET", "RPC_URL_SEPOLIA"] as const;
let providers: JsonRpcProvider[] | null = null;
const getProviders = (): JsonRpcProvider[] => {
  providers ??= RPC_URL_ENV_VARS.map(name => process.env[name])
    .filter((url): url is string => !!url)
    .map(url => new JsonRpcProvider(url));
  return providers;
};

export type AttestationPayload = {
  address: string;
  termsVersion: string;
  agreement: unknown;
  statement: unknown;
  riskAcknowledgment: unknown;
  signedAt: unknown;
  referrer: unknown;
  signature: unknown;
};

export type VerifyResult = { valid: true } | { valid: false; reason: string };

/**
 * Verifies the EIP-712 attestation signature for a terms acceptance.
 *
 * The message is reconstructed from the SERVER's canonical texts for the claimed
 * version; the client-sent texts are only compared for equality to give a precise
 * error (they are never what gets verified). EOA signatures verify by recovery;
 * contract wallets fall back to ERC-1271 isValidSignature via RPC_URL. ERC-6492
 * (counterfactual/undeployed wallets) is not supported — those users must deploy
 * their wallet first.
 */
export async function verifyAttestationSignature(p: AttestationPayload): Promise<VerifyResult> {
  const canonical = SIGNED_TERMS[p.termsVersion];
  if (!canonical) {
    return { valid: false, reason: "Unsupported termsVersion" };
  }
  // A bare "0x" is legitimate for a contract wallet that signed the message ON-CHAIN (a Safe
  // records it in its `signedMessages` registry and validates it with empty signature bytes);
  // it never recovers to an EOA below, so it only ever reaches the ERC-1271 path.
  if (typeof p.signature !== "string" || !/^0x[0-9a-fA-F]{0,8192}$/.test(p.signature)) {
    return { valid: false, reason: "Missing or malformed signature" };
  }
  if (typeof p.signedAt !== "string" || p.signedAt.length > 40 || Number.isNaN(Date.parse(p.signedAt))) {
    return { valid: false, reason: "Missing or malformed signedAt" };
  }
  // The referrer is client-supplied but signature-bound (exactly like signedAt): it is
  // part of the signed message, so a mismatched value simply fails recovery below. An
  // empty string means "no referral". Reject anything that is neither "" nor a valid id.
  if (typeof p.referrer !== "string" || (p.referrer !== "" && !REFERRER_RE.test(p.referrer))) {
    return { valid: false, reason: "Invalid referrer" };
  }
  if (
    p.agreement !== canonical.agreement ||
    p.statement !== canonical.statement ||
    p.riskAcknowledgment !== canonical.riskAcknowledgment
  ) {
    return { valid: false, reason: "Attestation text does not match this termsVersion" };
  }

  const message = {
    wallet: p.address,
    termsVersion: p.termsVersion,
    ...canonical,
    signedAt: p.signedAt,
    referrer: p.referrer,
  };

  return (await verifyWalletTypedData(p.address, ATTESTATION_DOMAIN, ATTESTATION_TYPES, message, p.signature))
    ? { valid: true }
    : { valid: false, reason: "Signature does not match address" };
}

/**
 * Did `address` sign this EIP-712 message? EOA signatures verify by recovery (pure math, no
 * RPC); anything that does not recover falls back to ERC-1271 isValidSignature on every
 * configured chain (RPC_URL_*), accepted if any validates. Shared by every signed message the
 * API accepts (Terms attestation, referral attachment — util/referralAttestation).
 *
 * Throws — a server fault, not a bad signature — when a contract-wallet check is needed but no
 * RPC is configured, so the route answers 500 and the client keeps its signature to retry.
 */
export async function verifyWalletTypedData(
  address: string,
  domain: TypedDataDomain,
  types: Record<string, TypedDataField[]>,
  message: Record<string, unknown>,
  signature: string,
): Promise<boolean> {
  // EOA path: pure recovery, no RPC. Throws on structurally invalid signatures.
  try {
    const recovered = verifyTypedData(domain, types, message, signature);
    if (recovered.toLowerCase() === address.toLowerCase()) {
      return true;
    }
  } catch {
    // Not a recoverable ECDSA signature (e.g. a contract wallet's aggregate blob) —
    // fall through to the ERC-1271 check.
  }

  const rpcs = getProviders();
  if (rpcs.length === 0) {
    // Fail closed, but as a server fault, not a bad signature: without an RPC we cannot
    // distinguish a contract wallet from a forgery. Throwing makes the route answer 500
    // (and alert Slack), so the client keeps its signature and retries instead of dropping
    // it and disconnecting as it does on a 400. EOA users are unaffected (handled above).
    throw new Error(`No RPC_URL_* configured — cannot run ERC-1271 verification for ${address}`);
  }
  // Check all configured chains in parallel and accept the first magic-value match —
  // worst-case latency is one timeout, not one per chain (the frontend aborts at 10s).
  // A rejection on one chain (no contract there, revert, RPC failure, timeout) doesn't
  // veto another chain validating; fail closed only when none does.
  const digest = TypedDataEncoder.hash(domain, types, message);
  try {
    await Promise.any(
      rpcs.map(async rpc => {
        const wallet = new Contract(address, ERC1271_ABI, rpc);
        const magic: string = await withTimeout(wallet.isValidSignature(digest, signature), ERC1271_TIMEOUT_MS);
        if (magic?.toLowerCase() !== ERC1271_MAGIC_VALUE) {
          throw new Error("no magic value");
        }
      }),
    );
    return true;
  } catch {
    // AggregateError: every chain rejected or timed out.
    return false;
  }
}
