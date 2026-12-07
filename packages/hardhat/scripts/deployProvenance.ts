/**
 * deployProvenance.ts — derive, per deployed contract, the monorepo commit its source was compiled
 * from, and verify the committed hardhat-deploy record against what is actually on chain.
 *
 * Usage (from packages/hardhat):
 *   pnpm provenance [--network mainnet] [--rpc <url>] [--solc <path>] [--out <dir>] [--require-head-match]
 *
 * Writes deployments/<network>/PROVENANCE.md. (Markdown only — hardhat-deploy treats every *.json in a
 * deployments dir as a deployment record, so no JSON sidecar is written there.)
 *
 * HOW ATTRIBUTION WORKS
 *   Nothing records a commit SHA at deploy time, so provenance is derived from the solc metadata that
 *   hardhat-deploy embeds in every record: `metadata.sources[<path>].keccak256` is the hash of each
 *   compiled source file. For every `contracts/**` source we hash `git show <commit>:<path>` and walk
 *   `git log -- <paths>` newest-first until every path matches — that commit is the last change that
 *   produced the deployed source state ("source commit"). Commit messages and `git log -S` are NOT
 *   used (the pickaxe is fooled by ABI churn).
 *
 *   The hashes are taken from the metadata solc emits when the committed input is recompiled (see
 *   below), not from the record's `metadata` copy — which must match it — so attribution and bytecode
 *   verification share one root. Records written via `deployments.save()` (SwapStore) carry no
 *   metadata; SwapStore is compiled from the sibling SwapStoreGovernor record's input (the governor
 *   constructs the store, so that input contains it).
 *
 * ON-CHAIN CHECK
 *   The record's `solcInputHash` names a committed standard-JSON input (deployments/<net>/solcInputs/),
 *   which is recompiled with the exact solc the metadata names (looked up in hardhat's compiler cache,
 *   or --solc <path>). The compiled runtime must equal the record's deployedBytecode, and then
 *   eth_getCode(address) must equal it byte-for-byte except at compiler-reported ranges: link
 *   references (which must hold the recorded address of THAT library) and immutable references (every
 *   reference to one immutable must carry the same value). Results: `exact`, `immutables`, `linked`.
 *   The `SwapCore` record is the SwapCore ABI at the store address; it is verified via the ERC-1967
 *   implementation slot pointing at `SwapCoreImpl`.
 *
 * Only Node built-ins + ethers' keccak256 (+ a solc binary) are used; no hardhat runtime.
 */
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import { keccak256 } from "ethers";

const HARDHAT_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(HARDHAT_ROOT, "..", "..");
const ERC1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const DEFAULT_RPC: Record<string, string> = {
  mainnet: process.env.ETH_NODE_URL_MAINNET || "https://ethereum-rpc.publicnode.com",
  base: process.env.ETH_NODE_URL_BASE || "https://mainnet.base.org",
  sepolia: process.env.ETH_NODE_URL_SEPOLIA || "https://ethereum-sepolia-rpc.publicnode.com",
};

// ---------------------------------------------------------------------------
// args
// ---------------------------------------------------------------------------
interface Args {
  network: string;
  rpc: string;
  solc: string;
  out: string;
  requireHeadMatch: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { network: "mainnet", rpc: "", solc: "", out: "", requireHeadMatch: false };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--network") a.network = argv[++i];
    else if (t === "--rpc") a.rpc = argv[++i];
    else if (t === "--solc") a.solc = argv[++i];
    else if (t === "--out") a.out = argv[++i];
    else if (t === "--require-head-match") a.requireHeadMatch = true;
    else throw new Error(`Unknown argument: ${t}`);
  }
  a.rpc = a.rpc || DEFAULT_RPC[a.network] || "";
  if (!a.rpc) throw new Error(`No default RPC for network "${a.network}" — pass --rpc <url>.`);
  a.out = a.out ? path.resolve(a.out) : path.join(HARDHAT_ROOT, "deployments", a.network);
  return a;
}

// ---------------------------------------------------------------------------
// git helpers
// ---------------------------------------------------------------------------
function git(args: string[]): string {
  return execFileSync("git", ["-C", REPO_ROOT, ...args], { encoding: "utf8", maxBuffer: 64 << 20 }).trim();
}

const blobCache = new Map<string, string | null>();
/** keccak256 of `<relPath>` (repo-relative) at `<commit>`, or null if the path does not exist there. */
function keccakAt(commit: string, relPath: string): string | null {
  const key = `${commit}:${relPath}`;
  if (blobCache.has(key)) return blobCache.get(key)!;
  let out: string | null;
  try {
    const buf = execFileSync("git", ["-C", REPO_ROOT, "show", key], { stdio: ["ignore", "pipe", "ignore"] });
    out = keccak256(buf);
  } catch {
    out = null;
  }
  blobCache.set(key, out);
  return out;
}

interface SourceRef {
  path: string; // repo-relative (packages/hardhat/contracts/...)
  keccak256: string;
}

function mismatchedAt(commit: string, sources: SourceRef[]): string[] {
  return sources.filter(s => keccakAt(commit, s.path) !== s.keccak256).map(s => s.path);
}

interface CommitRef {
  sha: string;
  short: string;
  date: string;
  subject: string;
}

function describeCommit(sha: string): CommitRef {
  const [short, date, subject] = git(["log", "-1", "--format=%h%x00%ad%x00%s", "--date=short", sha]).split("\0");
  return { sha, short, date, subject };
}

/** Newest commit at which every source hashes to its deployed value, walking the paths' history. */
function findSourceCommit(sources: SourceRef[]): CommitRef | null {
  if (!sources.length) return null;
  const log = git(["log", "--format=%H", "--", ...sources.map(s => s.path)]);
  for (const sha of log.split("\n").filter(Boolean)) {
    if (mismatchedAt(sha, sources).length === 0) return describeCommit(sha);
  }
  return null;
}

/** Commit that landed the current address: walk the record's history newest-first and return the
 *  oldest commit of the contiguous run whose `address` equals today's (record paths are reused when a
 *  deployment is superseded — the old content is renamed to `*_legacy_*` and the path rewritten). */
function artifactCommit(recordRelPath: string, address: string): CommitRef | null {
  let landed: string | null = null;
  for (const sha of git(["log", "--format=%H", "--", recordRelPath]).split("\n").filter(Boolean)) {
    let at: string | undefined;
    try {
      at = JSON.parse(git(["show", `${sha}:${recordRelPath}`])).address;
    } catch {
      break;
    }
    if (typeof at !== "string" || at.toLowerCase() !== address.toLowerCase()) break;
    landed = sha;
  }
  return landed ? describeCommit(landed) : null;
}

function isAncestor(a: string, b: string): boolean {
  try {
    execFileSync("git", ["-C", REPO_ROOT, "merge-base", "--is-ancestor", a, b], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// chain helpers
// ---------------------------------------------------------------------------
async function rpc(url: string, method: string, params: unknown[]): Promise<string> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: string; error?: { message: string } };
  if (body.error) throw new Error(`${method}(${JSON.stringify(params)}): ${body.error.message}`);
  return (body.result ?? "").toLowerCase();
}

type OnChain = "exact" | "immutables" | "linked" | "mismatch" | "no-code" | "alias-of-store" | "unverifiable";

// ---------------------------------------------------------------------------
// solc: recompile the committed standard-JSON input to get link/immutable references
// ---------------------------------------------------------------------------
interface CompiledRuntime {
  /** solc's metadata JSON for the target — the trusted source of file hashes for attribution. */
  metadata: string;
  object: string;
  linkReferences: Record<string, Record<string, { start: number; length: number }[]>>;
  immutableReferences: Record<string, { start: number; length: number }[]>;
}

/** hardhat caches native compilers under ~/.cache (Linux) or ~/Library/Caches (macOS). */
function findSolc(version: string, override: string): string {
  if (override) return override;
  const platform = { darwin: "macosx-amd64", linux: "linux-amd64", win32: "windows-amd64" }[process.platform as string];
  const home = process.env.HOME || "";
  const roots = [
    path.join(home, "Library", "Caches", "hardhat-nodejs", "compilers-v2"),
    path.join(home, ".cache", "hardhat-nodejs", "compilers-v2"),
  ];
  for (const root of roots) {
    const bin = path.join(root, platform ?? "", `solc-${platform}-v${version}`);
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error(
    `solc ${version} not found in hardhat's compiler cache — run \`npx hardhat compile\` once, or pass --solc <path>.`,
  );
}

const compileCache = new Map<string, any>();
function compileInput(solcBin: string, inputPath: string): any {
  if (!compileCache.has(inputPath)) {
    process.stderr.write(`compiling ${path.basename(inputPath)} …\n`);
    const out = execFileSync(solcBin, ["--standard-json"], { input: fs.readFileSync(inputPath), maxBuffer: 1 << 30 });
    const parsed = JSON.parse(out.toString());
    const errors = (parsed.errors ?? []).filter((e: any) => e.severity === "error");
    if (errors.length) throw new Error(`solc failed on ${inputPath}: ${errors[0].formattedMessage}`);
    compileCache.set(inputPath, parsed);
  }
  return compileCache.get(inputPath);
}

/** Compiled runtime for the metadata's compilationTarget from the record's committed solc input. */
function compiledRuntime(solcBin: string, inputPath: string, metadata: string): CompiledRuntime {
  const target = JSON.parse(metadata).settings.compilationTarget as Record<string, string>;
  const [srcPath, name] = Object.entries(target)[0];
  const c = compileInput(solcBin, inputPath).contracts?.[srcPath]?.[name];
  if (!c) throw new Error(`${srcPath}:${name} not in the output of ${inputPath}`);
  const d = c.evm.deployedBytecode;
  return {
    metadata: c.metadata,
    object: "0x" + d.object,
    linkReferences: d.linkReferences ?? {},
    immutableReferences: d.immutableReferences ?? {},
  };
}

/** On-chain code vs compiled runtime: byte-equal everywhere except compiler-reported ranges. Each
 *  link reference must hold the recorded address of that specific library; every reference to one
 *  immutable must carry the same 32-byte value. Anything else — a changed opcode, an operand, the
 *  metadata trailer — is a `mismatch`. */
function compareCode(onchain: string, compiled: CompiledRuntime, libraries: Record<string, string>): OnChain {
  if (!onchain || onchain === "0x") return "no-code";
  const exp = compiled.object.toLowerCase();
  if (onchain.length !== exp.length) return "mismatch";
  const allowed = new Set<number>(); // byte offsets that may differ
  let linked = false;
  for (const byName of Object.values(compiled.linkReferences)) {
    for (const [name, refs] of Object.entries(byName)) {
      const addr = libraries[name]?.toLowerCase().slice(2);
      if (!addr) return "mismatch";
      for (const { start, length } of refs) {
        if (onchain.slice(2 + start * 2, 2 + (start + length) * 2) !== addr) return "mismatch";
        for (let b = start; b < start + length; b++) allowed.add(b);
        linked = true;
      }
    }
  }
  for (const refs of Object.values(compiled.immutableReferences)) {
    const values = new Set(refs.map(({ start, length }) => onchain.slice(2 + start * 2, 2 + (start + length) * 2)));
    if (values.size !== 1) return "mismatch";
    for (const { start, length } of refs) for (let b = start; b < start + length; b++) allowed.add(b);
  }
  let differs = false;
  for (let b = 0; b < (exp.length - 2) / 2; b++) {
    if (onchain.slice(2 + b * 2, 4 + b * 2) === exp.slice(2 + b * 2, 4 + b * 2)) continue;
    if (!allowed.has(b)) return "mismatch";
    differs = true;
  }
  if (!differs) return "exact";
  return linked ? "linked" : "immutables";
}

// ---------------------------------------------------------------------------
// records
// ---------------------------------------------------------------------------
interface DeployRecord {
  name: string;
  file: string;
  address: string;
  metadata?: string;
  bytecode?: string;
  deployedBytecode?: string;
  libraries?: Record<string, string>;
  solcInputHash?: string | null;
  transactionHash?: string;
  receipt?: { blockNumber?: number; from?: string };
}

interface Row {
  name: string;
  address: string;
  status: "current" | "legacy" | "no-metadata";
  attributedVia: string | null;
  compiler: string | null;
  solcInputHash: string | null;
  sourceCommit: CommitRef | null;
  artifactCommit: CommitRef | null;
  block: number | null;
  txHash: string | null;
  deployer: string | null;
  matchesHead: boolean | null;
  headMismatches: string[];
  onChain: OnChain;
  onChainNote: string;
  /** Embedded source refs (not rendered) — used to validate the common source commit. */
  sources: SourceRef[];
}

function loadRecords(dir: string): DeployRecord[] {
  return fs
    .readdirSync(dir)
    .filter(f => f.endsWith(".json"))
    .sort()
    .map(f => ({
      ...JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")),
      name: path.basename(f, ".json"),
      file: f,
    }));
}

function contractSources(metadata: string): { sources: SourceRef[] } {
  const m = JSON.parse(metadata);
  const sources: SourceRef[] = Object.entries(m.sources as Record<string, { keccak256: string }>)
    .filter(([p]) => p.startsWith("contracts/"))
    .map(([p, s]) => ({ path: `packages/hardhat/${p}`, keccak256: s.keccak256 }));
  return { sources };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dir = path.join(HARDHAT_ROOT, "deployments", args.network);
  if (!fs.existsSync(dir)) throw new Error(`No deployments dir: ${dir}`);
  const chainId = fs.readFileSync(path.join(dir, ".chainId"), "utf8").trim();
  const head = describeCommit(git(["rev-parse", "HEAD"]));
  const dirty = git([
    "status",
    "--porcelain",
    "--",
    "packages/hardhat/contracts",
    `packages/hardhat/deployments/${args.network}`,
  ])
    .split("\n")
    .filter(l => l && !/PROVENANCE\.md$/.test(l));
  if (dirty.length)
    throw new Error("contracts/ or deployments/ have uncommitted changes — provenance would be inaccurate.");

  const records = loadRecords(dir);
  const byName = new Map(records.map(r => [r.name, r]));
  const inputsDir = path.join(dir, "solcInputs");
  const rows: Row[] = [];

  for (const r of records) {
    const relRecord = `packages/hardhat/deployments/${args.network}/${r.file}`;
    const row: Row = {
      name: r.name,
      address: r.address,
      status: /_legacy/.test(r.name) ? "legacy" : r.metadata ? "current" : "no-metadata",
      attributedVia: null,
      compiler: null,
      solcInputHash: r.solcInputHash ?? null,
      sourceCommit: null,
      artifactCommit: artifactCommit(relRecord, r.address),
      block: r.receipt?.blockNumber ?? null,
      txHash: r.transactionHash ?? null,
      deployer: r.receipt?.from ?? null,
      matchesHead: null,
      headMismatches: [],
      onChain: "unverifiable",
      onChainNote: "",
      sources: [],
    };

    // --- recompile + source attribution -------------------------------------
    // Attribution and bytecode verification share one root: the committed solc input. The record's
    // metadata only tells us which compiler and compilation target to use; the file hashes come from
    // the recompile's own metadata, and the record's copy must agree with it.
    let metadata = r.metadata;
    const governor = byName.get("SwapStoreGovernor");
    let solcInputHash = r.solcInputHash;
    if (!metadata && r.name === "SwapStore" && governor?.metadata?.includes('"contracts/SwapStore.sol"')) {
      // SwapStore is created inside SwapStoreGovernor's constructor, so the governor's solc input
      // compiles the store too: same input, target the store.
      const m = JSON.parse(governor.metadata);
      m.settings.compilationTarget = { "contracts/SwapStore.sol": "SwapStore" };
      metadata = JSON.stringify(m);
      solcInputHash = governor.solcInputHash;
      row.attributedVia = "SwapStoreGovernor";
      row.status = "current";
    }
    let compiled: CompiledRuntime | null = null;
    let compileNote = "";
    if (metadata && solcInputHash) {
      row.compiler = JSON.parse(metadata).compiler?.version ?? null;
      compiled = compiledRuntime(
        findSolc(row.compiler!, args.solc),
        path.join(inputsDir, `${solcInputHash}.json`),
        metadata,
      );
      if (r.deployedBytecode && r.deployedBytecode.toLowerCase() !== compiled.object.toLowerCase()) {
        compileNote = "record deployedBytecode ≠ recompiled solc input";
      } else if (!row.attributedVia && r.metadata !== compiled.metadata) {
        compileNote = "record metadata ≠ recompiled metadata";
      }
      const { sources } = contractSources(compiled.metadata);
      row.sources = sources;
      row.headMismatches = mismatchedAt(head.sha, sources);
      row.matchesHead = row.headMismatches.length === 0;
      row.sourceCommit = findSourceCommit(sources);
    }

    // --- on-chain verification ---------------------------------------------
    const onchain = await rpc(args.rpc, "eth_getCode", [r.address, "latest"]);
    const store = byName.get("SwapStore");
    if (compileNote) {
      row.onChain = "mismatch";
      row.onChainNote = compileNote;
    } else if (r.name === "SwapCore" && store && store.address.toLowerCase() === r.address.toLowerCase()) {
      const impl = byName.get("SwapCoreImpl");
      const slot = await rpc(args.rpc, "eth_getStorageAt", [r.address, ERC1967_IMPL_SLOT, "latest"]);
      const ok = !!impl && slot.endsWith(impl.address.toLowerCase().slice(2));
      row.onChain = ok ? "alias-of-store" : "mismatch";
      row.onChainNote = ok
        ? `ABI alias at the SwapStore address; ERC-1967 impl slot → SwapCoreImpl ${impl!.address}`
        : `ERC-1967 impl slot ${slot} does not point at SwapCoreImpl`;
    } else if (onchain === "0x") {
      row.onChain = "no-code";
    } else if (compiled) {
      row.onChain = compareCode(onchain, compiled, r.libraries ?? {});
      if (row.attributedVia) row.onChainNote = "compiled from SwapStoreGovernor's solc input";
    } else {
      row.onChain = "unverifiable";
      row.onChainNote = "record has no metadata/solcInputHash (written via deployments.save)";
    }
    rows.push(row);
    process.stderr.write(`${row.status.padEnd(11)} ${row.onChain.padEnd(14)} ${row.name}\n`);
  }

  // --- summary --------------------------------------------------------------
  const current = rows.filter(r => r.status === "current");
  const allCurrentMatchHead = current.every(r => r.matchesHead === true);
  const sourceCommits = [...new Set(current.map(r => r.sourceCommit?.sha).filter((s): s is string => !!s))];
  // The single source state covering every current contract: the newest of their source commits,
  // and every current record's sources must hash-match there (ancestry alone is not enough — a
  // later commit may have changed a library one record uses and another does not).
  const newest = sourceCommits.find(c => sourceCommits.every(o => isAncestor(o, c)));
  const commonMismatches = newest
    ? current.flatMap(r => mismatchedAt(newest, r.sources).map(p => `${r.name}:${p}`))
    : [];
  const commonSourceCommit = newest && !commonMismatches.length ? describeCommit(newest) : null;
  const unattributed = current.filter(r => !r.sourceCommit).map(r => r.name);
  const onChainFailures = rows
    .filter(r => r.status !== "legacy" && ["mismatch", "no-code", "unverifiable"].includes(r.onChain))
    .map(r => r.name);
  const divergedPaths = [...new Set(current.flatMap(r => r.headMismatches))].sort();

  const summary = {
    network: args.network,
    chainId,
    generatedAt: new Date().toISOString(),
    head,
    rpc: args.rpc.replace(/\/v2\/.*$/, "/v2/***"),
    records: rows.length,
    current: current.length,
    legacy: rows.filter(r => r.status === "legacy").length,
    allCurrentMatchHead,
    commonSourceCommit,
    divergedPaths,
    unattributed,
    onChainFailures,
  };

  fs.mkdirSync(args.out, { recursive: true });
  fs.writeFileSync(path.join(args.out, "PROVENANCE.md"), renderMarkdown(summary, rows));
  console.log(`\nwrote ${path.relative(REPO_ROOT, args.out)}/PROVENANCE.md`);
  console.log(
    `current records: ${current.length}, all match HEAD: ${allCurrentMatchHead}, common source commit: ${commonSourceCommit?.short ?? "NONE"}`,
  );

  if (onChainFailures.length) throw new Error(`on-chain verification failed for: ${onChainFailures.join(", ")}`);
  if (unattributed.length) throw new Error(`could not attribute a source commit for: ${unattributed.join(", ")}`);
  if (!commonSourceCommit)
    throw new Error(
      `current records do not share a single source state: ${commonMismatches.join(", ") || "no common ancestor"}`,
    );
  if (args.requireHeadMatch && !allCurrentMatchHead)
    throw new Error(`HEAD diverges from deployed source in: ${divergedPaths.join(", ")}`);
}

type Summary = {
  network: string;
  chainId: string;
  generatedAt: string;
  head: CommitRef;
  records: number;
  current: number;
  legacy: number;
  allCurrentMatchHead: boolean;
  commonSourceCommit: CommitRef | null;
  divergedPaths: string[];
  unattributed: string[];
  onChainFailures: string[];
};

function c(ref: CommitRef | null): string {
  return ref ? `\`${ref.short}\` ${ref.date}` : "—";
}

function renderMarkdown(s: Summary, rows: Row[]): string {
  const lines: string[] = [];
  lines.push(`# Deploy provenance — ${s.network} (chainId ${s.chainId})`);
  lines.push("");
  lines.push(
    `Generated ${s.generatedAt} by \`pnpm provenance --network ${s.network}\` at monorepo HEAD ${c(s.head)} (${s.head.subject}).`,
  );
  lines.push("");
  lines.push("| | |");
  lines.push("|---|---|");
  lines.push(`| Records | ${s.records} (${s.current} current, ${s.legacy} legacy) |`);
  lines.push(
    `| **Single source commit for every current contract** | ${c(s.commonSourceCommit)}${s.commonSourceCommit ? ` — ${s.commonSourceCommit.subject}` : " — NONE (see rows)"} |`,
  );
  lines.push(`| All current contracts match HEAD source | **${s.allCurrentMatchHead ? "yes" : "no"}** |`);
  if (s.divergedPaths.length)
    lines.push(
      `| Sources changed since deploy | ${s.divergedPaths.map(p => `\`${p.replace("packages/hardhat/", "")}\``).join(", ")} |`,
    );
  lines.push(
    `| On-chain verification failures | ${s.onChainFailures.length ? s.onChainFailures.join(", ") : "none"} |`,
  );
  lines.push("");
  lines.push(
    "**Source commit** = newest commit whose `contracts/**` files hash to the `metadata.sources` keccak256 values embedded in the deploy record (exact, not inferred from messages). **Artifact commit** = commit that landed the record. **On-chain** = `eth_getCode` vs the runtime recompiled from the record's committed solc input (which must reproduce the record's `deployedBytecode`): `exact`; `immutables` = differs only inside compiler-reported immutable references (one consistent value per immutable); `linked` = additionally, each link reference holds the recorded address of that specific library. Any other differing byte is a `mismatch`.",
  );
  lines.push("");

  const table = (title: string, subset: Row[]) => {
    if (!subset.length) return;
    lines.push(`## ${title}`);
    lines.push("");
    lines.push("| Contract | Address | Source commit | Artifact commit | Block | Matches HEAD | On-chain |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const r of subset) {
      const via = r.attributedVia ? ` (via ${r.attributedVia})` : "";
      const mh =
        r.matchesHead === null
          ? "—"
          : r.matchesHead
            ? "yes"
            : `**no** (${r.headMismatches.map(p => path.basename(p)).join(", ")})`;
      const oc = r.onChainNote ? `${r.onChain} — ${r.onChainNote}` : r.onChain;
      lines.push(
        `| \`${r.name}\` | \`${r.address}\` | ${c(r.sourceCommit)}${via} | ${c(r.artifactCommit)} | ${r.block ?? "—"} | ${mh} | ${oc} |`,
      );
    }
    lines.push("");
  };
  table(
    "Current contracts",
    rows.filter(r => r.status === "current"),
  );
  table(
    "Records without metadata",
    rows.filter(r => r.status === "no-metadata"),
  );
  table(
    "Legacy (superseded) records",
    rows.filter(r => r.status === "legacy"),
  );
  return lines.join("\n");
}

main().catch(e => {
  console.error(`\nprovenance failed: ${e.message}`);
  process.exit(1);
});
