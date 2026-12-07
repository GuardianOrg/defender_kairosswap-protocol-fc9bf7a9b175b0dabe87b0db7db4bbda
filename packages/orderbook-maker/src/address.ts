/** Prints a KMS key's Ethereum address: AWS_PROFILE=kairos pnpm --filter @kairosswap/orderbook-maker address alias/... */
import { KmsSigner } from "./kmsSigner";

const keyId = process.argv[2];
if (!keyId) throw new Error("usage: address.ts <key id or alias/...>");
new KmsSigner(keyId).init().then(address => console.log(address));
