import "dotenv/config";
import { writeFileSync } from "node:fs";
import { initializeSecrets } from "../config";
import { db, getPool } from "../db";

/**
 * Raffle entrants for a quest: every wallet that has ever connected to Kairos — the connect flow
 * signs the Terms attestation, whose first acceptance creates the `users` row — up to the quest's
 * end. Writes a JSON array of lowercased addresses for the final calc
 * (`pnpm --filter @se-2/nextjs competition --final --raffle-entries <file>`).
 *
 * Connection: DATABASE_* env vars, else the API's .env / SECRET_NAME (src/config.ts). Run against
 * the prod database:
 *
 *   pnpm --filter @se-2/api export:raffle-entrants --before <quest endTs, unix seconds> --out entrants.json
 */

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const query = <T = any>(sql: string, params: any[] = []): Promise<T> =>
  new Promise((resolve, reject) => {
    db.query(sql, params, (err, results) => (err ? reject(err) : resolve(results as T)));
  });

async function main(): Promise<void> {
  const before = Number(opt("before"));
  const out = opt("out");
  if (!Number.isInteger(before) || before <= 0) throw new Error("--before <unix seconds> (the quest's endTs) is required");
  if (!out) throw new Error("--out <file> is required");
  await initializeSecrets();

  // created_at is written with UTC_TIMESTAMP(), so compare against the end in UTC.
  const cutoff = new Date(before * 1000).toISOString().slice(0, 19).replace("T", " ");
  const rows = await query<Array<{ wallet_address: string }>>(
    "SELECT DISTINCT wallet_address FROM users WHERE created_at < ?",
    [cutoff],
  );
  const wallets = [...new Set(rows.map(r => r.wallet_address.toLowerCase()))].sort();
  writeFileSync(out, JSON.stringify(wallets, null, 2));
  console.log(`${wallets.length} wallet(s) connected before ${cutoff} UTC → ${out}`);
}

main()
  .then(() => getPool().end())
  .catch(err => {
    console.error(err);
    process.exit(1);
  });
