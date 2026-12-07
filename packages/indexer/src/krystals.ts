import schema from "ponder:schema";
import { safeOn } from "./lib/safeOn";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;
const STATS_ID = "global";

// Contract defaults (from KairosTimeKrystals.sol constructor):
//   transfersEnabled = false   (transfers disabled until owner toggles)
//   mintingEnabled   = true    (minting open until owner toggles)
//   paused           = false   (Pausable starts unpaused)
const DEFAULT_TRANSFERS_ENABLED = false;
const DEFAULT_MINTING_ENABLED = true;
const DEFAULT_PAUSED = false;

function addr(a: string): `0x${string}` {
  return a.toLowerCase() as `0x${string}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadStats(context: any) {
  const existing = await context.db.find(schema.krystalStats, { id: STATS_ID });
  if (existing) return existing;
  return {
    id: STATS_ID,
    totalSupply: 0n,
    holderCount: 0,
    transferCount: 0,
    mintCount: 0,
    burnCount: 0,
    transfersEnabled: DEFAULT_TRANSFERS_ENABLED,
    mintingEnabled: DEFAULT_MINTING_ENABLED,
    paused: DEFAULT_PAUSED,
    lastUpdatedBlock: 0n,
    lastUpdatedAt: 0,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function writeStats(context: any, stats: any) {
  const existing = await context.db.find(schema.krystalStats, { id: STATS_ID });
  if (existing) {
    await context.db.update(schema.krystalStats, { id: STATS_ID }).set(stats);
  } else {
    await context.db.insert(schema.krystalStats).values({ id: STATS_ID, ...stats });
  }
}

// ─── Transfer: maintains balances, holder count, total supply ──────────────
// Ponder fires Transfer for mints (from = 0x0) and burns (to = 0x0) too.
safeOn("KairosKrystalsBase:Transfer", async ({ event, context }: any) => {
  const from = addr(event.args.from);
  const to = addr(event.args.to);
  const amount = event.args.value as bigint;
  const blockNumber = event.block.number;
  const timestamp = Number(event.block.timestamp);
  const isMint = from === ZERO_ADDRESS;
  const isBurn = to === ZERO_ADDRESS;

  let supplyDelta = 0n;
  let holderDelta = 0;

  if (!isMint) {
    const fromHolder = await context.db.find(schema.krystalHolder, { address: from });
    // ERC20 _transfer reverts on insufficient balance, so a real Transfer log
    // implies fromHolder exists and balance >= amount. If our indexed state
    // disagrees we have a handler bug — fail loudly rather than persist a
    // negative balance or corrupt holderCount.
    if (!fromHolder) {
      throw new Error(
        `KairosKrystals Transfer from unknown holder ${from} at block ${blockNumber} ` +
          `(tx ${event.transaction.hash}) — missing prior credit, refusing to corrupt balance state.`,
      );
    }
    if (fromHolder.balance < amount) {
      throw new Error(
        `KairosKrystals Transfer from ${from} of ${amount} exceeds indexed balance ${fromHolder.balance} ` +
          `at block ${blockNumber} (tx ${event.transaction.hash}) — refusing to persist negative balance.`,
      );
    }
    const newBalance = fromHolder.balance - amount;
    if (fromHolder.balance > 0n && newBalance === 0n) holderDelta -= 1;
    await context.db.update(schema.krystalHolder, { address: from }).set({
      balance: newBalance,
      lastUpdatedBlock: blockNumber,
      lastUpdatedAt: timestamp,
    });
  } else {
    supplyDelta += amount;
  }

  if (!isBurn) {
    const toHolder = await context.db.find(schema.krystalHolder, { address: to });
    if (toHolder) {
      const newBalance = toHolder.balance + amount;
      if (toHolder.balance === 0n && newBalance > 0n) holderDelta += 1;
      await context.db.update(schema.krystalHolder, { address: to }).set({
        balance: newBalance,
        lastUpdatedBlock: blockNumber,
        lastUpdatedAt: timestamp,
      });
    } else {
      await context.db.insert(schema.krystalHolder).values({
        address: to,
        balance: amount,
        firstSeenBlock: blockNumber,
        firstSeenAt: timestamp,
        lastUpdatedBlock: blockNumber,
        lastUpdatedAt: timestamp,
      });
      if (amount > 0n) holderDelta += 1;
    }
  } else {
    supplyDelta -= amount;
  }

  await context.db.insert(schema.krystalTransfer).values({
    id: event.id,
    from,
    to,
    amount,
    blockNumber,
    timestamp,
    txHash: event.transaction.hash,
  });

  const stats = await loadStats(context);
  await writeStats(context, {
    ...stats,
    totalSupply: stats.totalSupply + supplyDelta,
    holderCount: stats.holderCount + holderDelta,
    // transferCount counts user-to-user transfers only; mints and burns
    // are tracked separately in mintCount / burnCount to avoid double-counting.
    transferCount: stats.transferCount + (isMint || isBurn ? 0 : 1),
    mintCount: stats.mintCount + (isMint ? 1 : 0),
    burnCount: stats.burnCount + (isBurn ? 1 : 0),
    lastUpdatedBlock: blockNumber,
    lastUpdatedAt: timestamp,
  });
});

// ─── TokensMinted: append a mint record with the reason string ─────────────
safeOn("KairosKrystalsBase:TokensMinted", async ({ event, context }: any) => {
  await context.db.insert(schema.krystalMint).values({
    id: event.id,
    to: addr(event.args.to),
    amount: event.args.amount as bigint,
    reason: event.args.reason as string,
    isBatch: false,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
    txHash: event.transaction.hash,
  });
});

// ─── BatchMinted: fan out one mint record per recipient ────────────────────
safeOn("KairosKrystalsBase:BatchMinted", async ({ event, context }: any) => {
  const recipients = event.args.recipients as readonly string[];
  const amounts = event.args.amounts as readonly bigint[];
  const reason = event.args.reason as string;
  const blockNumber = event.block.number;
  const timestamp = Number(event.block.timestamp);
  const txHash = event.transaction.hash;
  // The contract enforces recipients.length == amounts.length, but if the
  // indexed ABI ever drifts from the deployed bytecode we'd silently insert
  // rows with `amount: undefined`. Fail loudly instead.
  if (recipients.length !== amounts.length) {
    throw new Error(
      `KairosKrystals BatchMinted at block ${blockNumber} (tx ${txHash}) has ` +
        `recipients.length=${recipients.length} but amounts.length=${amounts.length} — ABI drift?`,
    );
  }
  for (let i = 0; i < recipients.length; i++) {
    await context.db.insert(schema.krystalMint).values({
      id: `${event.id}-${i}`,
      to: addr(recipients[i]!),
      amount: amounts[i]!,
      reason,
      isBatch: true,
      blockNumber,
      timestamp,
      txHash,
    });
  }
});

// ─── ApprovedMinterAdded / Removed: maintain the minter set ────────────────
safeOn("KairosKrystalsBase:ApprovedMinterAdded", async ({ event, context }: any) => {
  const address = addr(event.args.account);
  const blockNumber = event.block.number;
  const timestamp = Number(event.block.timestamp);
  const existing = await context.db.find(schema.krystalMinter, { address });
  if (existing) {
    await context.db.update(schema.krystalMinter, { address }).set({
      isApproved: true,
      addedBlock: blockNumber,
      addedAt: timestamp,
    });
  } else {
    await context.db.insert(schema.krystalMinter).values({
      address,
      isApproved: true,
      addedBlock: blockNumber,
      addedAt: timestamp,
      removedBlock: null,
      removedAt: null,
    });
  }
});

safeOn("KairosKrystalsBase:ApprovedMinterRemoved", async ({ event, context }: any) => {
  const address = addr(event.args.account);
  const blockNumber = event.block.number;
  const timestamp = Number(event.block.timestamp);
  const existing = await context.db.find(schema.krystalMinter, { address });
  if (existing) {
    await context.db.update(schema.krystalMinter, { address }).set({
      isApproved: false,
      removedBlock: blockNumber,
      removedAt: timestamp,
    });
  } else {
    // Removed without ever being added (shouldn't happen on a fresh contract,
    // but tolerate for indexing on a partially-initialized state).
    await context.db.insert(schema.krystalMinter).values({
      address,
      isApproved: false,
      addedBlock: null,
      addedAt: null,
      removedBlock: blockNumber,
      removedAt: timestamp,
    });
  }
});

// ─── Toggles & pause: update singleton stats ───────────────────────────────
safeOn("KairosKrystalsBase:TransfersToggled", async ({ event, context }: any) => {
  const stats = await loadStats(context);
  await writeStats(context, {
    ...stats,
    transfersEnabled: event.args.enabled as boolean,
    lastUpdatedBlock: event.block.number,
    lastUpdatedAt: Number(event.block.timestamp),
  });
});

safeOn("KairosKrystalsBase:MintingToggled", async ({ event, context }: any) => {
  const stats = await loadStats(context);
  await writeStats(context, {
    ...stats,
    mintingEnabled: event.args.enabled as boolean,
    lastUpdatedBlock: event.block.number,
    lastUpdatedAt: Number(event.block.timestamp),
  });
});

safeOn("KairosKrystalsBase:Paused", async ({ event, context }: any) => {
  const stats = await loadStats(context);
  await writeStats(context, {
    ...stats,
    paused: true,
    lastUpdatedBlock: event.block.number,
    lastUpdatedAt: Number(event.block.timestamp),
  });
});

safeOn("KairosKrystalsBase:Unpaused", async ({ event, context }: any) => {
  const stats = await loadStats(context);
  await writeStats(context, {
    ...stats,
    paused: false,
    lastUpdatedBlock: event.block.number,
    lastUpdatedAt: Number(event.block.timestamp),
  });
});
