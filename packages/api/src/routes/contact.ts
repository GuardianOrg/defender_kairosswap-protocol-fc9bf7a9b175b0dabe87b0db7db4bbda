import express, { Request, Response } from "express";
import { slackLogger } from "../util/slackLogger";
import { sendContactEmail } from "../util/ses";

// Explicit type: with `declaration: true` tsc otherwise needs to name @types/express-serve-static-core
// from a pnpm store path (TS2742), which depends on the install layout.
const router: express.Router = express.Router();

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

// Basic email shape check — not exhaustive, just rejects obvious garbage
function isValidEmail(str: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(str);
}

function isNonEmptyString(value: unknown, maxLen: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLen;
}

// Verify a Turnstile token server-side with Cloudflare
async function verifyTurnstile(token: string, remoteip?: string): Promise<boolean> {
  // Read at call-time: index.ts imports this router before initializeSecrets() runs,
  // so a value cached at module load could miss async-populated env vars.
  const secret = process.env.CLOUDFLARE_TURNSTILE_SECRET;
  if (!secret) {
    slackLogger.error(new Error("CLOUDFLARE_TURNSTILE_SECRET is not configured"), "POST /contact");
    return false;
  }

  const params = new URLSearchParams();
  params.append("secret", secret);
  params.append("response", token);
  if (remoteip) params.append("remoteip", remoteip);

  // Cloudflare normally answers in well under a second. Without a deadline a stalled
  // siteverify call would pin this request (and its caller) until the 30 s server
  // timeout; treat a timeout or transport error as "not verified" rather than a 500.
  try {
    const resp = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params,
      signal: AbortSignal.timeout(5_000),
    });
    const data = (await resp.json()) as { success?: boolean };
    return data.success === true;
  } catch (err) {
    slackLogger.warn(`Turnstile verification failed to complete: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

// Canonical path is /contact. /kairos/contact is a DEPRECATED alias kept only
// for frontend bundles deployed before the unprefixed convention — remove once
// those clients have aged out.
router.post(["/contact", "/kairos/contact"], async (req: Request, res: Response) => {
  // Default to {} — req.body is undefined for an empty/non-JSON POST, and a throw
  // from destructuring here (before the try) would escape as an unhandled rejection.
  const { name, email, message, turnstileToken } = req.body ?? {};

  // Validate inputs
  if (!isNonEmptyString(name, 100)) {
    return res.status(400).json({ error: "Invalid name" });
  }
  if (!isNonEmptyString(email, 200) || !isValidEmail(email)) {
    return res.status(400).json({ error: "Invalid email" });
  }
  if (!isNonEmptyString(message, 5000)) {
    return res.status(400).json({ error: "Invalid message" });
  }
  if (!isNonEmptyString(turnstileToken, 2048)) {
    return res.status(400).json({ error: "Missing captcha token" });
  }

  try {
    // Verify captcha before doing any work
    const passed = await verifyTurnstile(turnstileToken, req.ip);
    if (!passed) {
      return res.status(403).json({ error: "Captcha verification failed" });
    }

    await sendContactEmail({ name: name.trim(), email: email.trim(), message: message.trim() });
    return res.status(201).json({ success: true });
  } catch (err) {
    slackLogger.error(err, `POST ${req.path}`);
    console.error(err);
    return res.status(500).json({ error: "Failed to send message" });
  }
});

export default router;
