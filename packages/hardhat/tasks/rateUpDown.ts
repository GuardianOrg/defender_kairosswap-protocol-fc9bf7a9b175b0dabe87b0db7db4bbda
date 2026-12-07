import { task, types } from "hardhat/config";
import { Contract, formatUnits, parseUnits } from "ethers";

/**
 * Operate a deployed RateUpDown market (deploy/updown) from the deployer key: show its state, seed the open round
 * with courtesy bets (the same amount Up and Down, as two ordinary bets), place a bet on the open round, or poke it.
 * Every transaction prints its gas used.
 *
 *   pnpm run deploy updown --network sepolia --market RateUpDownUSDC --action status
 *   pnpm run deploy updown --network sepolia --market RateUpDownUSDC --action seed --amount 50
 *   pnpm run deploy updown --network sepolia --market RateUpDownUSDC --action bet --side up --amount 10
 *   pnpm run deploy updown --network sepolia --market RateUpDownUSDC --action poke
 *
 * (`pnpm run deploy <task>` runs scripts/runHardhatDeployWithPK.ts, which decrypts the deployer key.) Amounts are whole
 * tokens. On mainnet every transaction also needs --yes.
 */

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
];

const OUTCOMES = ["Pending", "Up", "Down", "Tie", "Refund"];
/** hardhat.config.ts falls back to this public test key when run without scripts/runHardhatDeployWithPK.ts. */
const HARDHAT_ACCOUNT_0 = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

task("updown", "Show, seed, bet on or poke a deployed RateUpDown market")
  .addParam("market", "Deployment record name, e.g. RateUpDownUSDC")
  .addOptionalParam("action", "status | seed | bet | poke", "status", types.string)
  .addOptionalParam("amount", "Whole tokens: per side for seed, the stake for bet", undefined, types.string)
  .addOptionalParam("side", "up | down, for bet", undefined, types.string)
  .addFlag("yes", "Required to send transactions on mainnet")
  .setAction(async ({ market: name, action, amount, side, yes }, hre) => {
    const chainId = Number(await hre.getChainId());
    const [signer] = await hre.ethers.getSigners();
    const record = await hre.deployments.get(name);
    const market = new Contract(record.address, record.abi, signer);
    const token = new Contract(await market.TOKEN(), ERC20_ABI, signer);
    const [symbol, decimals] = await Promise.all([token.symbol(), token.decimals()]);
    const fmt = (v: bigint) => `${formatUnits(v, decimals)} ${symbol}`;

    console.log(`🎲 ${name} ${record.address} on ${hre.network.name} (chainId ${chainId}), signer ${signer.address}`);

    const send = async (label: string, txPromise: () => Promise<any>) => {
      if (chainId !== 31337 && signer.address.toLowerCase() === HARDHAT_ACCOUNT_0) {
        throw new Error("The signer is Hardhat's default account #0: run through `pnpm run deploy updown ...`");
      }
      if (chainId === 1 && !yes) throw new Error(`Mainnet: re-run with --yes to send ${label}`);
      const tx = await txPromise();
      console.log(`   ${label}: ${tx.hash}`);
      const rcpt = await tx.wait();
      console.log(`   mined in block ${rcpt?.blockNumber}, gas used ${rcpt?.gasUsed}`);
    };

    const ensureAllowance = async (needed: bigint) => {
      const current: bigint = await token.allowance(signer.address, record.address);
      if (current >= needed) return;
      // USDT refuses to change a nonzero allowance to another nonzero value.
      if (current !== 0n) await send("approve(0)", () => token.approve(record.address, 0n));
      await send(`approve(${fmt(needed)})`, () => token.approve(record.address, needed));
    };

    const parseAmount = () => {
      if (!amount) throw new Error(`--amount is required for ${action}`);
      const value = parseUnits(amount, decimals);
      if (value <= 0n) throw new Error("--amount must be positive");
      return value;
    };

    if (action === "seed") {
      // Courtesy liquidity: ordinary bets, `amount` on each side of the open round. Nothing about it is privileged.
      const value = parseAmount();
      const round: bigint = await market.openRound();
      await ensureAllowance(2n * value);
      await send(`bet(${round}, up, ${fmt(value)})`, () => market.bet(round, true, value));
      await send(`bet(${round}, down, ${fmt(value)})`, () => market.bet(round, false, value));
    } else if (action === "bet") {
      const value = parseAmount();
      if (side !== "up" && side !== "down") throw new Error("--side must be up or down");
      const round: bigint = await market.openRound();
      await ensureAllowance(value);
      await send(`bet(${round}, ${side}, ${fmt(value)})`, () => market.bet(round, side === "up", value));
    } else if (action === "poke") {
      await send("poke()", () => market.poke());
    } else if (action !== "status") {
      throw new Error(`Unknown --action ${action} (status | seed | bet | poke)`);
    }

    const [feesAccrued, open, due, checkpointDue, lastHour, paused, balance] = await Promise.all([
      market.feesAccrued(),
      market.openRound(),
      market.dueRound(),
      market.checkpointDue(),
      market.lastHour(),
      market.paused(),
      token.balanceOf(signer.address),
    ]);
    const iso = (t: bigint) => new Date(Number(t) * 1000).toISOString().replace(".000Z", "Z");
    console.log(`   fees accrued ${fmt(feesAccrued)}`);
    console.log(`   open round ${open} (closes ${iso(open)}), paused=${paused}`);
    console.log(`   last checkpoint hour ${iso(lastHour)}, checkpoint due now: ${checkpointDue}, due round: ${due}`);
    for (let i = 0; i < 4; i++) {
      const t = open - BigInt(i) * 86400n;
      const r = await market.getRound(t);
      if (!r.started) continue;
      console.log(`   round ${iso(t)}: ${OUTCOMES[Number(r.outcome)]}, Up ${fmt(r.poolUp)} / Down ${fmt(r.poolDown)}`);
    }
    console.log(`   signer balance ${fmt(balance)}`);
  });
