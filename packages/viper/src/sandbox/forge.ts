/**
 * Foundry (`forge`) invocation + output parsing.
 *
 * This is the thin shell around the real toolchain. It writes a synthesized PoC
 * into the hardhat Foundry project, runs exactly that test, and parses the
 * result (compiled/ran/passed/gas) plus the VIPER_* outcome markers the PoC
 * emits via console2.log. Forge is the arbiter — this module just drives it.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scrubbedEnv } from "./env";

export interface ForgeRunResult {
  available: boolean;
  compiled: boolean;
  ran: boolean;
  passed: boolean;
  gasUsed?: number;
  /** Parsed markers. VIPER_* are self-reported by the (model-authored) PoC.
   *  VIPERBASE_* come from the sandbox-owned ViperBase measurement contract and
   *  are trusted over the self-reported ones when present (§P1.1). */
  markers: Partial<{
    tokenDelta: string;
    capital: string;
    flashNotional: string;
    invariantBroken: boolean;
    /** Attacker net token delta MEASURED by ViperBase from real balances. */
    measuredTokenDelta: string;
    /** Protocol (SwapCore) token balance delta measured by ViperBase — negative
     *  means the protocol was drained (value conservation for a real extraction). */
    measuredProtocolDelta: string;
    /** True when the PoC routed its outcome through ViperBase (sandbox-measured). */
    sandboxMeasured: boolean;
  }>;
  /** Tail of stdout+stderr for diagnostics / refinement. */
  diagnostics: string;
}

function run(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    // Untrusted PoCs run here: hand forge a scrubbed, allowlisted env so an
    // injected `vm.envString(...)` can't read provider keys / RPC URLs / webhooks
    // out of the parent process and exfiltrate them via console2.log.
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: scrubbedEnv() }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: number }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
      resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

export async function isForgeAvailable(hardhatDir: string): Promise<boolean> {
  try {
    const r = await run("forge", ["--version"], hardhatDir, 10_000);
    return r.code === 0;
  } catch {
    return false;
  }
}

/**
 * Extract the solc ERROR blocks (message + source pointer) from a compile failure,
 * skipping the project's hundreds of warnings, so the refine step sees what to fix.
 * Each matched error line pulls itself + ~7 lines of source-pointer context.
 */
export function errorDigest(output: string): string {
  const lines = output.split("\n");
  const isErr = (l: string): boolean =>
    /Error \(\d+\)|error\[|ParserError|DeclarationError|TypeError|Stack too deep|Compiler run failed/i.test(l) &&
    !/Warning/i.test(l);
  const picked: string[] = [];
  for (let i = 0; i < lines.length && picked.length < 90; i++) {
    if (isErr(lines[i] ?? "")) {
      // Pull the error line + its source-pointer context, but stop at the next
      // warning so trailing warning noise doesn't leak into the block.
      for (let j = i; j < Math.min(i + 8, lines.length); j++) {
        const l = lines[j] ?? "";
        if (j > i && /Warning/i.test(l)) break;
        picked.push(l);
      }
      picked.push("");
    }
  }
  return picked.join("\n").trim();
}

export function parseMarkers(output: string): ForgeRunResult["markers"] {
  const markers: ForgeRunResult["markers"] = {};
  // Use the LAST occurrence of each marker. The genuine ViperBase._viperEnd()
  // emission is the last thing logged, so a PoC that prints forged VIPERBASE_*
  // values BEFORE calling _viperEnd() can't override the real measurement. (Not a
  // complete defense — a PoC can still log after; see the trust-boundary notes in
  // sandbox.ts and the ROADMAP keystone.)
  const num = (name: string): string | undefined => {
    const ms = [...output.matchAll(new RegExp(`${name}\\s+(-?\\d+)`, "g"))];
    return ms.length ? ms[ms.length - 1]?.[1] : undefined;
  };
  const lastBool = (name: string): boolean | undefined => {
    const ms = [...output.matchAll(new RegExp(`${name}\\s+(true|false)`, "g"))];
    return ms.length ? ms[ms.length - 1]?.[1] === "true" : undefined;
  };
  const td = num("VIPER_TOKEN_DELTA");
  const cap = num("VIPER_CAPITAL");
  const fn = num("VIPER_FLASH_NOTIONAL");
  if (td !== undefined) markers.tokenDelta = td;
  if (cap !== undefined) markers.capital = cap;
  if (fn !== undefined) markers.flashNotional = fn;
  const inv = lastBool("VIPER_INVARIANT_BROKEN");
  if (inv !== undefined) markers.invariantBroken = inv;
  // Sandbox-owned measurements (ViperBase) — trusted over self-reported markers.
  const mtd = num("VIPERBASE_TOKEN_DELTA");
  const mpd = num("VIPERBASE_PROTOCOL_DELTA");
  if (mtd !== undefined) markers.measuredTokenDelta = mtd;
  if (mpd !== undefined) markers.measuredProtocolDelta = mpd;
  if (lastBool("VIPERBASE_MEASURED") === true) markers.sandboxMeasured = true;
  return markers;
}

export interface ForgeRunOptions {
  hardhatDir: string;
  /** Absolute path of the Foundry test directory (usually <hardhatDir>/test-foundry). */
  testDir: string;
  contractName: string;
  testFn: string;
  source: string;
  timeoutMs: number;
}

/**
 * Write the PoC into the test dir, run just that test, parse, then always remove
 * the generated file. Never overwrites an existing (tracked) test.
 */
export async function runForgeTest(opts: ForgeRunOptions): Promise<ForgeRunResult> {
  const fileName = `${opts.contractName}.t.sol`;
  const filePath = path.join(opts.testDir, fileName);
  // testDir is gitignored (test-foundry/viper/generated), so it may not exist on a
  // fresh checkout — create it before writing the PoC.
  fs.mkdirSync(opts.testDir, { recursive: true });

  // Debug: when VIPER_KEEP_POCS is set, persist each PoC's source + forge output
  // (as inert .sol.txt/.log so forge never recompiles them) into the gitignored
  // generated dir — so an all-inconclusive run can be diagnosed post-mortem instead
  // of the PoC being written, run, and deleted with no trace.
  const keepPocs = /^(1|true|yes|on)$/i.test(process.env.VIPER_KEEP_POCS ?? "");

  if (fs.existsSync(filePath)) {
    return {
      available: true,
      compiled: false,
      ran: false,
      passed: false,
      markers: {},
      diagnostics: `refusing to overwrite existing test file ${fileName}`,
    };
  }

  fs.writeFileSync(filePath, opts.source);
  try {
    // Match the EXACT generated path (relative to the forge cwd), not a basename glob —
    // a glob like **/<file> could select any same-named test elsewhere in the repo and
    // make validation nondeterministic. This pins execution to just this PoC.
    const matchPath = path.relative(opts.hardhatDir, filePath);
    const r = await run(
      "forge",
      ["test", "--match-path", matchPath, "--match-test", opts.testFn, "-vv"],
      opts.hardhatDir,
      opts.timeoutMs,
    );
    const output = `${r.stdout}\n${r.stderr}`;
    const compiled = !/(Compiler run failed|Error \(\d+\)|error\[|ParserError|DeclarationError)/i.test(output);
    const passed = /\[PASS\]/.test(output) && !/\[FAIL\]/.test(output);
    const ran = /\[PASS\]|\[FAIL\]/.test(output);
    const gasMatch = output.match(/\(gas:\s*(\d+)\)/);
    // On a compile failure the project emits 256+ warnings, so a raw tail is mostly
    // noise and the real error scrolls out of the window — the refine step then fixes
    // blind. Surface the actual error blocks instead.
    const diagnostics = compiled ? output.slice(-4000) : (errorDigest(output) || output.slice(-4000)).slice(0, 4000);
    if (keepPocs) {
      try {
        const verdict = compiled ? (ran ? (passed ? "PASS" : "FAIL") : "COMPILED, NOT RUN") : "COMPILE ERROR";
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const base = path.join(opts.testDir, `${opts.contractName}.${stamp}`);
        // .sol.txt (NOT .sol) so forge never compiles the kept copy — rename it to
        // <name>.t.sol under test-foundry/viper/generated/ to re-run it by hand.
        fs.writeFileSync(`${base}.sol.txt`, opts.source);
        fs.writeFileSync(
          `${base}.log`,
          `# ${opts.contractName}.${opts.testFn} — ${verdict}\n` +
            `# forge test --match-path ${matchPath} --match-test ${opts.testFn}\n\n${output}`,
        );
      } catch {
        /* best-effort: debug persistence must never fail the run */
      }
    }
    return {
      available: true,
      compiled,
      ran,
      passed,
      gasUsed: gasMatch?.[1] ? Number(gasMatch[1]) : undefined,
      markers: parseMarkers(output),
      diagnostics,
    };
  } finally {
    try {
      fs.unlinkSync(filePath);
    } catch {
      /* best-effort cleanup */
    }
  }
}
