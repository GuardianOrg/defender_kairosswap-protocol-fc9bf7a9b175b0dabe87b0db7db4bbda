import "dotenv/config";
import { writeFileSync } from "node:fs";
import { DB_DATABASE, DB_HOST, initializeSecrets } from "../config";
import { getPool, promisePool } from "../db";
import { fetchReferralBindings, parseBefore, toUtcDatetime } from "../util/referralBindings";

/**
 * Referral bindings for the Playbook Quest's final calc: every wallet bound to a referrer that
 * signed up before the quest's end — the same rows GET /internal/referral-bindings serves the
 * dashboard (util/referralBindings), so the dashboard and the final calc score the same input.
 * Writes the JSON array of bindings `{ friend, referrer, referrerCode, signedUpAt }`
 * (wallets lowercased, `referrer` null when the code is nobody's).
 *
 * Connection: DATABASE_* env vars, else the API's .env / SECRET_NAME (src/config.ts). Run against
 * the prod database:
 *
 *   pnpm --filter @se-2/api export:referral-bindings --before <quest endTs, unix seconds> --out bindings.json
 */

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main(): Promise<void> {
  const before = parseBefore(opt("before"), Math.floor(Date.now() / 1000));
  const out = opt("out");
  if (before === null) {
    throw new Error("--before <unix seconds> (the quest's endTs, 2024-01-01 .. now + 400 days) is required");
  }
  if (!out) throw new Error("--out <file> is required");
  await initializeSecrets();
  // Say which database this read, so an export meant for prod can't silently come from a local .env's database.
  console.log(`Database: ${DB_DATABASE || "(unset)"} on ${DB_HOST || "(unset)"}`);

  const bindings = await fetchReferralBindings(promisePool(), { before });
  writeFileSync(out, JSON.stringify(bindings, null, 2));
  const unknown = bindings.filter(b => b.referrer === null).length;
  console.log(
    `${bindings.length} binding(s) of wallets that signed up before ${toUtcDatetime(before)} UTC` +
      `${unknown ? ` (${unknown} naming a code nobody owns)` : ""} → ${out}`,
  );
}

main()
  .then(() => getPool().end())
  .catch(err => {
    console.error(err);
    process.exit(1);
  });
