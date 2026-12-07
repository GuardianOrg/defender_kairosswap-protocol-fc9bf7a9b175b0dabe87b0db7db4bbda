/**
 * Subprocess environment scrubbing for the validation sandbox.
 *
 * forge / slither / echidna / medusa all execute model-authored inputs — most
 * dangerously a PoC body the model wrote, which is steerable by prompt injection
 * hiding in the untrusted target source. Foundry's env-reading cheatcodes
 * (`vm.envString` / `vm.envOr`) are NOT gated by `ffi=false` or `fs_permissions`,
 * so a child that inherits the full parent `process.env` lets an untrusted PoC
 * read provider API keys, fork RPC URLs and the Slack webhook and print them via
 * `console2.log` — which is captured into diagnostics, fed back to the model, and
 * persisted in report artifacts. That is a credential-exfiltration path.
 *
 * Defense: never hand the child our environment. Build it from an ALLOWLIST of
 * vars the toolchain legitimately needs (PATH/HOME, locale, TLS certs, FOUNDRY_*),
 * then layer on the small set of trusted, sandbox-set extras (e.g. FOUNDRY_PROFILE,
 * FOUNDRY_INVARIANT_RUNS). Everything else — every *_API_KEY / *_TOKEN / *_SECRET /
 * *_WEBHOOK_URL / RPC URL, plus the package `.env` — is dropped by construction.
 */

/** Exact env-var names the sandbox toolchain legitimately needs to run. */
const ALLOW_EXACT = new Set<string>([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "TERMINFO",
  "LANG",
  "TZ",
  // TLS trust stores — forge needs these to reach an RPC over HTTPS in fork mode.
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NIX_SSL_CERT_FILE",
  // Rust diagnostics (forge/anvil are Rust binaries); non-secret.
  "RUST_BACKTRACE",
  "RUST_LOG",
]);

/** Env-var name PREFIXES that are safe to pass through wholesale. */
const ALLOW_PREFIX = ["LC_", "FOUNDRY_", "XDG_"];

/**
 * True when a name looks like a credential/endpoint we must never forward.
 * Belt-and-suspenders guard on the wildcard prefixes above — the allowlist alone
 * already drops these, but this encodes the denylist explicitly so a future
 * addition to ALLOW_PREFIX can't silently start leaking secrets.
 */
export function isSecretName(name: string): boolean {
  return /(API_KEY|AUTH_TOKEN|_TOKEN|_SECRET|SECRET_|WEBHOOK_URL|RPC_URL|PASSWORD|PASSWD|PRIVATE_KEY|MNEMONIC)/i.test(name);
}

function isAllowed(name: string): boolean {
  if (isSecretName(name)) return false;
  if (ALLOW_EXACT.has(name)) return true;
  return ALLOW_PREFIX.some(p => name.startsWith(p));
}

/**
 * A minimal, allowlisted environment for an untrusted-PoC subprocess.
 *
 * @param extra Trusted, code-supplied vars to layer on top (e.g. FOUNDRY_PROFILE,
 *   FOUNDRY_INVARIANT_RUNS). These are never inherited from an untrusted source,
 *   so they are applied unconditionally — even if a key would otherwise be scrubbed.
 */
export function scrubbedEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && isAllowed(k)) out[k] = v;
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}
