import "dotenv/config";
import { initializeSecrets } from "../config";
import { db, getPool } from "../db";
import { generateReferralId } from "../util/referralId";

/**
 * Backfill of `users.referral_id` for a database that is at V9_00 but was never backfilled.
 *
 * Both live databases ran this once, right after V9, and V10_00 made the column NOT NULL on a
 * per-wallet `users` table — so on a migrated database this is a no-op. It exists for the
 * upgrade-from-V8 path (a snapshot restore migrated in one go): V10's guard refuses to run while
 * any referral_id is NULL, because MySQL cannot compute the keccak-derived id (util/referralId).
 * Run this, then re-run infra/schema/migrate.sh. Idempotent: every wallet with a NULL gets
 * generateReferralId(wallet_address) on all of its rows.
 *
 * Connection: DATABASE_HOST / DATABASE_PORT / DATABASE_USER / DATABASE_PASS / DATABASE_DB env
 * vars, else the API's .env / SECRET_NAME (src/config.ts):
 *
 *   pnpm --filter @se-2/api backfill:referral-ids
 *
 * Exits non-zero if a query fails or any NULL remains.
 */

const query = <T = any>(sql: string, params: any[] = []): Promise<T> =>
  new Promise((resolve, reject) => {
    db.query(sql, params, (err, results) => (err ? reject(err) : resolve(results as T)));
  });

async function main(): Promise<void> {
  await initializeSecrets();

  const wallets = await query<Array<{ wallet_address: string }>>(
    "SELECT DISTINCT wallet_address FROM users WHERE referral_id IS NULL",
  );
  console.log(`${wallets.length} wallet(s) without a referral_id`);

  let rowsUpdated = 0;
  for (const { wallet_address } of wallets) {
    const result = await query<{ affectedRows: number }>(
      "UPDATE users SET referral_id = ? WHERE wallet_address = ? AND referral_id IS NULL",
      [generateReferralId(wallet_address), wallet_address],
    );
    rowsUpdated += result.affectedRows;
  }
  console.log(`${rowsUpdated} row(s) updated`);

  const [{ remaining }] = await query<Array<{ remaining: number }>>(
    "SELECT COUNT(*) AS remaining FROM users WHERE referral_id IS NULL",
  );
  if (Number(remaining) !== 0) {
    throw new Error(`${remaining} row(s) still have a NULL referral_id`);
  }
  console.log("done: every users row has a referral_id");
}

main()
  .then(() => getPool().end())
  .catch(err => {
    console.error(err);
    process.exit(1);
  });
