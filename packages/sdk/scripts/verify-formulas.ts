/**
 * Differential check of src/math/formulas.ts against the real SwapFormulas Solidity.
 *
 * Compiles SwapFormulas (with the monorepo's compiler settings: 0.8.34, viaIR, runs 200,
 * cancun) behind a small harness, runs it in an in-process EVM, and compares every
 * function's output (or revert) with the TypeScript mirror over seeded random inputs. It then
 * writes a sample of the cases to test/fixtures/formula-vectors.json, which the normal test
 * suite replays without needing a compiler.
 *
 * The compiler and EVM aren't SDK dependencies, so install them first:
 *   npm i --no-save solc@0.8.34 @ethereumjs/evm@10 @ethereumjs/util@10 \
 *     @openzeppelin/contracts@5.0.2 solady@0.1.26
 *   KAIROS_MONOREPO=/path/to/protocol npx tsx scripts/verify-formulas.ts [cases-per-function]
 */
import { createEVM } from "@ethereumjs/evm";
import { createAddressFromString, hexToBytes } from "@ethereumjs/util";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Abi, bytesToHex, decodeFunctionResult, encodeFunctionData } from "viem";
import * as F from "../src/math/formulas";

const here = dirname(fileURLToPath(import.meta.url));
const contracts = join(resolve(process.env.KAIROS_MONOREPO ?? join(here, "../../..")), "packages/hardhat/contracts/");
const require = createRequire(import.meta.url);
const solc = require("solc");

const HARNESS = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;
import { SwapFormulas } from "lib/SwapFormulas.sol";
contract Harness {
  function buyer(uint256 n, int256 b, uint256 u, uint256 r, uint256 t, uint256 l) external pure returns (uint256) { return SwapFormulas.calculateBuyerCollateral(n, b, u, r, t, l); }
  function lp(uint256 n, int256 b, uint256 t, uint256 l) external pure returns (uint256) { return SwapFormulas.calculateLPCollateral(n, b, t, l); }
  function avail(uint256 c, int256 b, uint256 t, uint256 l) external pure returns (uint256) { return SwapFormulas.calculateAvailableLiquidity(c, b, t, l); }
  function maxLev(int256 s, uint256 t, uint256 l) external pure returns (uint256) { return SwapFormulas.calculateMaxLeverage(s, t, l); }
  function utilFee(uint256 s, uint256 a, uint256 tot, uint256 sl, uint256 k, uint256 mk) external pure returns (uint256) { return SwapFormulas.calculateUtilizationFee(s, a, tot, sl, k, mk); }
}`;

function compile() {
  const resolveImport = (p: string) => {
    for (const base of [contracts, join(process.cwd(), "node_modules/")]) {
      if (existsSync(base + p)) return { contents: readFileSync(base + p, "utf8") };
    }
    return { error: `not found: ${p}` };
  };
  const input = {
    language: "Solidity",
    sources: { "Harness.sol": { content: HARNESS } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
      evmVersion: "cancun",
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.bytecode.linkReferences"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: resolveImport }));
  const errors = (out.errors ?? []).filter((e: { severity: string }) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e: { formattedMessage: string }) => e.formattedMessage).join("\n"));
  return { lib: out.contracts["lib/SwapFormulas.sol"].SwapFormulas, harness: out.contracts["Harness.sol"].Harness };
}

// Mulberry32 over 32-bit chunks, so runs are reproducible from the seed.
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const big = (max: bigint) => {
    // Log-uniform magnitude so small, realistic and huge values are all exercised.
    const bits = BigInt(Math.floor(next() * max.toString(2).length));
    let v = 0n;
    for (let i = 0n; i < bits; i += 32n) v = (v << 32n) | BigInt(Math.floor(next() * 2 ** 32));
    return v % (max + 1n);
  };
  return { next, big, pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

const WAD = 10n ** 18n;
const TERMS = [0n, 1n, 86_400n, 2_592_000n, 7_776_000n, 31_536_000n, 4_294_967_295n];

type Case = { fn: string; args: string[]; out: string | "revert" };

async function main() {
  const perFn = Number(process.argv[2] ?? 4000);
  const { lib, harness } = compile();
  const evm = await createEVM();
  const caller = createAddressFromString("0x1000000000000000000000000000000000000001");

  const deploy = async (bytecode: string) => {
    const res = await evm.runCall({ caller, data: hexToBytes(`0x${bytecode}`), gasLimit: 30_000_000n });
    if (res.execResult.exceptionError || !res.createdAddress) throw new Error("deploy failed");
    return res.createdAddress.toString();
  };
  const libAddr = (await deploy(lib.evm.bytecode.object)).slice(2).toLowerCase();
  let code: string = harness.evm.bytecode.object;
  for (const refs of Object.values(harness.evm.bytecode.linkReferences as Record<string, Record<string, { start: number; length: number }[]>>)) {
    for (const r of Object.values(refs).flat()) code = code.slice(0, r.start * 2) + libAddr + code.slice((r.start + r.length) * 2);
  }
  const target = createAddressFromString(await deploy(code));
  const abi = harness.abi as Abi;

  const call = async (fn: string, args: bigint[]): Promise<bigint | "revert"> => {
    const data = encodeFunctionData({ abi, functionName: fn, args });
    const res = await evm.runCall({ caller, to: target, data: hexToBytes(data), gasLimit: 30_000_000n });
    if (res.execResult.exceptionError) return "revert";
    return decodeFunctionResult({ abi, functionName: fn, data: bytesToHex(res.execResult.returnValue) }) as bigint;
  };
  const ts = (f: () => bigint): bigint | "revert" => {
    try {
      return f();
    } catch {
      return "revert";
    }
  };

  const r = rng(0x6b616972);
  const sign = (v: bigint) => (r.next() < 0.3 ? -v : v);
  const rate = () => sign(r.big(5n * WAD)); // up to ±500% APR
  const fee = () => r.big(WAD / 2n);
  const lev = () => r.pick([1n, WAD, 2n * WAD, 8n * WAD, 12n * WAD, r.big(18_446_744_073_709_551_615n)]);
  const amt = () => r.big(10n ** 30n);

  const gens: Record<string, () => bigint[]> = {
    buyer: () => [amt(), rate(), fee(), fee(), r.pick(TERMS), lev()],
    lp: () => [amt(), rate(), r.pick(TERMS), lev()],
    avail: () => [amt(), rate(), r.pick(TERMS), lev()],
    maxLev: () => [rate(), r.pick(TERMS), lev()],
    utilFee: () => {
      const total = r.big(10n ** 24n);
      const available = r.next() < 0.1 ? total + 1n : r.big(total);
      const size = r.next() < 0.1 ? available + 1n : r.big(available);
      const kink = r.big(WAD - 1n);
      return [size, available, total, r.big(WAD), kink, r.big(WAD)];
    },
  };
  const mirrors: Record<string, (a: bigint[]) => bigint> = {
    buyer: a => F.calculateBuyerCollateral(a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!),
    lp: a => F.calculateLpCollateral(a[0]!, a[1]!, a[2]!, a[3]!),
    avail: a => F.calculateAvailableLiquidity(a[0]!, a[1]!, a[2]!, a[3]!),
    maxLev: a => F.calculateMaxLeverage(a[0]!, a[1]!, a[2]!),
    utilFee: a => F.calculateUtilizationFee(a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!),
  };
  const UINT256 = 2n ** 256n;

  const fixture: Case[] = [];
  let mismatches = 0;
  for (const fn of Object.keys(gens)) {
    let reverts = 0;
    for (let i = 0; i < perFn; i++) {
      const args = gens[fn]!();
      const sol = await call(fn, args);
      let mine = ts(() => mirrors[fn]!(args));
      // Solidity reverts on 256-bit overflow where bigint doesn't; that is not a mirror bug.
      if (sol === "revert" && typeof mine === "bigint" && mine >= UINT256) mine = "revert";
      if (sol === "revert") reverts++;
      if (sol !== mine) {
        mismatches++;
        if (mismatches <= 10) console.error(`MISMATCH ${fn}(${args.join(", ")}): solidity=${sol} sdk=${mine}`);
      }
      if (i < 60) fixture.push({ fn, args: args.map(String), out: sol === "revert" ? "revert" : String(sol) });
    }
    console.log(`${fn}: ${perFn} cases, ${reverts} reverts`);
  }
  if (mismatches) throw new Error(`${mismatches} mismatches`);
  writeFileSync(join(here, "../test/fixtures/formula-vectors.json"), JSON.stringify(fixture) + "\n");
  console.log(`all match; wrote ${fixture.length} cases to test/fixtures/formula-vectors.json`);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
