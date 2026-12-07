// Copied from keeper/kms_signer.ts (KmsSigner stays out of shared/; see shared/index.ts). Keep the two in sync.
/**
 * AWS KMS-backed Ethereum signer (secp256k1).
 *
 * An `ethers.AbstractSigner` whose private key never leaves the KMS HSM —
 * signing is done via KMS `Sign` API calls. Mirrors the victory lambda's
 * Python `KmsSigner` (DER parsing, low-S normalization, v recovery) but ported
 * to TypeScript/ethers v6, which provides `computeAddress`, `Transaction`,
 * `Signature`, and `recoverAddress` helpers so the digest plumbing stays small.
 *
 * Each keeper invocation uses one isolated KMS key (separate from victory's
 * oracle signer). A single key yields the SAME address on every chain, so the
 * caller must isolate nonces per chain.
 *
 * Usage:
 *   const signer = new KmsSigner(keyId);
 *   await signer.init();                 // derive + cache address once
 *   const chainSigner = signer.connect(provider);
 */

import {
  KMSClient,
  SignCommand,
  GetPublicKeyCommand,
} from "@aws-sdk/client-kms";
import { ethers } from "ethers";

// secp256k1 curve order — used to normalize `s` to its low form (EIP-2).
const SECP256K1_N = BigInt(
  "0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141",
);
const SECP256K1_HALF_N = SECP256K1_N / 2n;

export class KmsSigner extends ethers.AbstractSigner {
  readonly keyId: string;
  private kms: KMSClient;
  private _address: string | null = null;

  constructor(
    keyId: string,
    provider: ethers.Provider | null = null,
    region: string = process.env.AWS_REGION || "us-east-1",
    kms?: KMSClient,
  ) {
    super(provider);
    this.keyId = keyId;
    this.kms = kms ?? new KMSClient({ region });
  }

  /**
   * Synchronous address accessor. `shared/transaction.ts` reads `wallet.address`
   * directly for nonce bookkeeping, so the property must exist. Throws if the
   * address has not yet been derived — call `init()` (or `getAddress()`) first.
   */
  get address(): string {
    if (!this._address) {
      throw new Error("KmsSigner not initialized — call init() before reading .address");
    }
    return this._address;
  }

  /** Derive and cache the Ethereum address from the KMS public key. Idempotent. */
  async init(): Promise<string> {
    if (this._address) return this._address;
    const res = await this.kms.send(new GetPublicKeyCommand({ KeyId: this.keyId }));
    if (!res.PublicKey) {
      throw new Error(`KMS GetPublicKey returned no key for ${this.keyId}`);
    }
    const uncompressed = parseDerPublicKey(res.PublicKey as Uint8Array);
    this._address = ethers.computeAddress(ethers.hexlify(uncompressed));
    console.log(`KMS signer address: ${this._address}`);
    return this._address;
  }

  async getAddress(): Promise<string> {
    return this._address ?? (await this.init());
  }

  /** Bind this signer to a provider, reusing the cached address + KMS client (no extra KMS call). */
  connect(provider: ethers.Provider | null): KmsSigner {
    const next = new KmsSigner(this.keyId, provider, undefined, this.kms);
    next._address = this._address;
    return next;
  }

  async signTransaction(tx: ethers.TransactionRequest): Promise<string> {
    // `tx` may be an ethers.Transaction instance (ethers' AbstractSigner.sendTransaction
    // passes one) or a plain TransactionLike. Transaction.from() reads fields by name,
    // so it clones either shape (including across duplicate ethers installs) — but it
    // rejects a `from` on an unsigned tx. A Transaction instance never carries `from`,
    // so only the plain-object branch needs to strip it (where spreading is safe).
    let source: ethers.TransactionLike<string> = tx as ethers.TransactionLike<string>;
    if (tx.from != null) {
      const addr = await this.getAddress();
      if (ethers.getAddress(tx.from as string) !== addr) {
        throw new Error(`signTransaction from ${tx.from} does not match signer ${addr}`);
      }
      source = { ...(tx as ethers.TransactionLike<string>), from: undefined };
    }
    const txObj = ethers.Transaction.from(source);
    txObj.signature = await this.signDigest(txObj.unsignedHash);
    return txObj.serialized;
  }

  async signMessage(message: string | Uint8Array): Promise<string> {
    const sig = await this.signDigest(ethers.hashMessage(message));
    return sig.serialized;
  }

  async signTypedData(
    domain: ethers.TypedDataDomain,
    types: Record<string, ethers.TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string> {
    const digest = ethers.TypedDataEncoder.hash(domain, types, value);
    const sig = await this.signDigest(digest);
    return sig.serialized;
  }

  /**
   * Sign a 32-byte digest with KMS and return an ethers Signature.
   * KMS is called with MessageType=DIGEST so it treats the input as pre-hashed.
   * `s` is normalized to low-S and `v` recovered by matching the cached address.
   */
  private async signDigest(digest: string): Promise<ethers.Signature> {
    const res = await this.kms.send(
      new SignCommand({
        KeyId: this.keyId,
        Message: ethers.getBytes(digest),
        MessageType: "DIGEST",
        SigningAlgorithm: "ECDSA_SHA_256",
      }),
    );
    if (!res.Signature) {
      throw new Error("KMS Sign returned no signature");
    }

    const { r, s: sRaw } = parseDerSignature(res.Signature as Uint8Array);
    let s = sRaw;
    if (s > SECP256K1_HALF_N) s = SECP256K1_N - s; // low-S (EIP-2)

    const rHex = ethers.toBeHex(r, 32);
    const sHex = ethers.toBeHex(s, 32);
    const addr = await this.getAddress();

    // KMS does not return the recovery bit; try both parities and match the address.
    for (const yParity of [0, 1] as const) {
      const sig = ethers.Signature.from({ r: rHex, s: sHex, yParity });
      if (ethers.recoverAddress(digest, sig).toLowerCase() === addr.toLowerCase()) {
        return sig;
      }
    }
    throw new Error(
      `KMS signer: could not recover v for ${addr} — key may not be secp256k1 or digest is wrong`,
    );
  }
}

/**
 * Extract the 65-byte uncompressed EC point (0x04 || x || y) from a DER-encoded
 * SubjectPublicKeyInfo. For secp256k1 KMS keys the point is the trailing 65 bytes.
 */
function parseDerPublicKey(der: Uint8Array): Uint8Array {
  if (der.length < 65) throw new Error("DER public key too short");
  const point = der.slice(der.length - 65);
  if (point[0] !== 0x04) {
    throw new Error(`expected 0x04 uncompressed-point prefix, got 0x${point[0].toString(16)}`);
  }
  return point;
}

/**
 * Parse a DER-encoded ECDSA signature into (r, s).
 * DER: 30 <len> 02 <rLen> <r> 02 <sLen> <s>. Leading zero padding is absorbed
 * by BigInt conversion.
 */
function parseDerSignature(der: Uint8Array): { r: bigint; s: bigint } {
  if (der[0] !== 0x30) throw new Error("invalid DER signature: missing SEQUENCE tag");
  let offset = 2; // skip SEQUENCE tag + length

  if (der[offset] !== 0x02) throw new Error("invalid DER signature: missing INTEGER tag for r");
  offset += 1;
  const rLen = der[offset];
  offset += 1;
  const rBytes = der.slice(offset, offset + rLen);
  offset += rLen;

  if (der[offset] !== 0x02) throw new Error("invalid DER signature: missing INTEGER tag for s");
  offset += 1;
  const sLen = der[offset];
  offset += 1;
  const sBytes = der.slice(offset, offset + sLen);

  return { r: BigInt(ethers.hexlify(rBytes)), s: BigInt(ethers.hexlify(sBytes)) };
}
