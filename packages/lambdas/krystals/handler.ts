/**
 * Krystals lambda: runs every 6 hours (deploy/deploy.sh). Each invocation closes the finished
 * 6-hour periods, publishes the cumulative tree to S3 and sets the distributor root (run.ts).
 * Idempotent: invoke it any number of times.
 *
 * Secret `kairos/lambda/krystals/<env>` provides:
 *   INDEXER_URL, ETH_NODE_URL_<NETWORK> and ETH_NODE_URL_MAINNET (contract-wallet checks), KRYSTALS_NETWORK
 *   (base: Krystals live on Base only), KRYSTALS_DISTRIBUTOR,
 *   KRYSTALS_T0 (unix seconds), KRYSTALS_BUCKET, KMS_KRYSTALS_SIGNER_KEY_ID, KRYSTALS_INSIDERS (csv),
 *   optional KRYSTALS_INDEXER_LAG_SEC (default 600) and SLACK_WEBHOOK_URL.
 * Writes are fail-closed (shared/writeGuard): CONTRACT_WRITES_ENABLED=true, or {"enable_writes": true}.
 */
import { NETWORK_CONFIGS, createLogger, flushSlack, initializeSecrets, resolveWritesEnabled, setWritesEnabled, writesEnabled } from "../shared";
import { KairosIndexer, S3Store, distributorChain, mainnetAccounts } from "./aws";
import { SEASON1_T0 } from "../../nextjs/utils/krystals/season1";
import { type Hex, run } from "./run";

const ENVIRONMENT = process.env.ENVIRONMENT || "dev";
const SECRET_NAME = process.env.SECRET_NAME || `kairos/lambda/krystals/${ENVIRONMENT}`;
const logger = createLogger("krystals", ENVIRONMENT, SECRET_NAME);

const required = (name: string) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

async function handlerInner(event: unknown) {
  await initializeSecrets(SECRET_NAME);
  setWritesEnabled(resolveWritesEnabled(event));

  const network = required("KRYSTALS_NETWORK");
  const net = NETWORK_CONFIGS[network];
  if (!net || network !== "base") throw new Error(`KRYSTALS_NETWORK must be base`);
  const distributor = required("KRYSTALS_DISTRIBUTOR") as Hex;
  const t0 = Number(required("KRYSTALS_T0"));
  if (!Number.isSafeInteger(t0) || t0 <= 0) throw new Error(`KRYSTALS_T0 is not unix seconds`);
  // The app freezes Season 0 Points at SEASON1_T0; the head start must use the same cutoff.
  if (t0 !== SEASON1_T0) throw new Error(`KRYSTALS_T0 ${t0} differs from SEASON1_T0 ${SEASON1_T0} in season1.ts`);
  const insiders = new Set(
    (process.env.KRYSTALS_INSIDERS || "")
      .split(",")
      .map(s => s.trim().toLowerCase())
      .filter(Boolean),
  );

  const result = await run(
    {
      store: new S3Store(required("KRYSTALS_BUCKET"), ENVIRONMENT),
      indexer: new KairosIndexer(required("INDEXER_URL")),
      chain: await distributorChain(network, net.chainId, distributor, required("KMS_KRYSTALS_SIGNER_KEY_ID")),
      mainnet: mainnetAccounts(),
      log: m => logger(m),
    },
    {
      t0,
      insiders,
      writesEnabled: writesEnabled(),
      indexerLagSec: Number(process.env.KRYSTALS_INDEXER_LAG_SEC || 600),
      maxPeriodsPerRun: 500,
    },
    Math.floor(Date.now() / 1000),
  );

  if (result.action === "set-root") {
    logger(`*Krystals root set* on ${network}: period ${result.lastPeriod}, total ${result.totalCumulative}, tx \`${result.txHash}\``, "success");
  }
  if (result.held?.length) {
    logger(
      `Krystals held for ${result.held.length} mainnet contract wallet(s) with no Base recipient. Add them to ` +
        `${ENVIRONMENT}/config/recipients.json in the bucket: ${result.held.join(", ")}`,
      "alert",
    );
  }
  if (result.action === "dry-run") {
    logger(`Would set root ${result.root} on ${network} (period ${result.lastPeriod}, total ${result.totalCumulative})`, "dryrun");
  } else if (result.action !== "set-root") {
    logger(result);
  }
  return result;
}

export const lambdaHandler = async (event: unknown) => {
  try {
    return await handlerInner(event);
  } catch (err) {
    const e = err as Error;
    logger(`Krystals run failed: ${e.message}\n${e.stack}`, "error");
    throw err;
  } finally {
    await flushSlack();
  }
};
