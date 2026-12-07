/**
 * Dry-run the position registry against a live RPC — the check to run before shipping a new
 * adapter or address. For every chain in the registry it (1) reads symbol()/decimals() of each
 * asset and compares the symbol to the registry's `assetSymbol`, and (2) executes every probe for
 * a throwaway address and reports which reads revert. A reverting read means a wrong address or
 * ABI: in the widget it would fail silently as "no position".
 *
 *   RPC_URL_1=https://... RPC_URL_8453=https://... pnpm --filter @se-2/nextjs verify:positions
 *
 * Exits non-zero if any symbol mismatches or any probe reverts.
 */
import { applyDiscovery, buildDiscoveryPlan, buildProbePlan } from "./plan";
import { POSITION_SOURCE_ADAPTERS } from "./registry";
import { type Abi, type Address, createPublicClient, erc20Abi, http } from "viem";
import { base, mainnet } from "viem/chains";

const CHAINS = { [mainnet.id]: mainnet, [base.id]: base } as const;
// Any address works for a dry run; a burn address has no positions, so every read should return 0.
const PROBE_USER: Address = "0x000000000000000000000000000000000000dEaD";

const main = async () => {
  let problems = 0;
  const chainIds = new Set<number>();
  for (const a of POSITION_SOURCE_ADAPTERS) Object.keys(a.probes).forEach(c => chainIds.add(Number(c)));

  for (const chainId of chainIds) {
    const chain = CHAINS[chainId as keyof typeof CHAINS];
    const url = process.env[`RPC_URL_${chainId}`];
    if (!chain || !url) {
      console.log(`\n[chain ${chainId}] skipped — set RPC_URL_${chainId}`);
      continue;
    }
    const client = createPublicClient({ chain, transport: http(url) });

    // 0. Discovery (on-chain reserve tables). Report how many probes each adapter produced — zero
    //    from an adapter that declares discovery means a wrong spoke address or ABI.
    const discoveryPlan = buildDiscoveryPlan(chainId);
    let discovered = new Map<string, never[]>() as ReturnType<typeof applyDiscovery>;
    if (discoveryPlan.calls.length > 0) {
      const dres = await client.multicall({
        allowFailure: true,
        contracts: discoveryPlan.calls.map(c => ({
          address: c.address,
          abi: c.abi as Abi,
          functionName: c.functionName,
          args: c.args,
        })),
      });
      discovered = applyDiscovery(
        discoveryPlan,
        dres.map(r => (r.status === "success" ? r.result : undefined)),
      );
      for (const { adapter } of discoveryPlan.entries) {
        const n = discovered.get(adapter.id)?.length ?? 0;
        if (n === 0) problems++;
        console.log(`  ${n > 0 ? "OK  " : "FAIL"} discovery ${adapter.id} → ${n} probes`);
      }
    }

    const plan = buildProbePlan(chainId, PROBE_USER, undefined, discovered);
    console.log(`\n[${chain.name}] ${plan.probes.length} probes, ${plan.calls.length} calls`);

    // 1. Asset metadata.
    const assets = new Map<string, string | undefined>();
    for (const { probe } of plan.probes) assets.set(probe.asset.toLowerCase(), probe.assetSymbol);
    const assetList = Array.from(assets.entries());
    const meta = await client.multicall({
      allowFailure: true,
      contracts: assetList.flatMap(([address]) => [
        { address: address as Address, abi: erc20Abi, functionName: "symbol" as const },
        { address: address as Address, abi: erc20Abi, functionName: "decimals" as const },
      ]),
    });
    assetList.forEach(([address, want], i) => {
      const sym = meta[2 * i];
      const dec = meta[2 * i + 1];
      const got = sym.status === "success" ? String(sym.result) : `ERR ${sym.error?.message.split("\n")[0]}`;
      // Discovered assets carry no symbol hint: only require the symbol read to succeed.
      const ok = sym.status === "success" && (want === undefined || got.toLowerCase() === want.toLowerCase());
      if (!ok) problems++;
      console.log(
        `  ${ok ? "OK  " : "FAIL"} asset ${address} symbol=${got} want=${want ?? "(discovered)"} decimals=${dec.status === "success" ? dec.result : "?"}`,
      );
    });

    // 2. Every probe read.
    const results = await client.multicall({
      allowFailure: true,
      contracts: plan.calls.map(c => ({
        address: c.address,
        abi: c.abi as Abi,
        functionName: c.functionName,
        args: c.args,
      })),
    });
    for (const { adapter, probe, callIndices } of plan.probes) {
      const failed = callIndices.filter(i => results[i].status !== "success");
      if (failed.length > 0) {
        problems++;
        const first = results[failed[0]];
        const msg = first.status === "failure" ? first.error.message.split("\n")[0] : "";
        console.log(
          `  FAIL ${adapter.id}/${probe.key} — ${failed.length}/${callIndices.length} reads reverted: ${msg}`,
        );
      } else {
        const own = callIndices.map(i => results[i].result);
        let decoded: bigint | null;
        try {
          decoded = probe.decode(own);
        } catch {
          decoded = null;
        }
        console.log(`  OK   ${adapter.id}/${probe.key} → ${decoded === null ? "decode=null" : decoded.toString()}`);
      }
    }
  }

  if (problems > 0) {
    console.error(`\n${problems} problem(s) — fix the registry before shipping.`);
    process.exit(1);
  }
  console.log("\nRegistry verified.");
};

main().catch(err => {
  console.error(err);
  process.exit(1);
});
