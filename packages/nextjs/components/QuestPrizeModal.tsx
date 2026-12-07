import { useRef, useState } from "react";
import { Turnstile, TurnstileInstance } from "@marsidev/react-turnstile";
import toast from "react-hot-toast";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { useScaffoldWriteContract } from "~~/hooks/scaffold-eth/useScaffoldWriteContract";
import type { QuestPrizesForWallet } from "~~/hooks/useQuestPrizes";
import { API_BASE } from "~~/utils/apiBase";
import { PRIZE_LABELS, isPlacedPrize } from "~~/utils/questPrizes";
import { notification } from "~~/utils/scaffold-eth";
import { getParsedError } from "~~/utils/scaffold-eth/getParsedError";

/** The founders' calendar for the $25 feedback call. */
const FEEDBACK_CALL_URL = "https://calendly.com/d/cshw-5rm-6hr/kairos-founders";

const CONTACT_ENDPOINT = `${API_BASE}/contact`;
const TURNSTILE_SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
// Mirrors the server-side check in packages/api/src/routes/contact.ts
const isValidEmail = (str: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(str);

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
const deadlineFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const ordinal = (n: number) =>
  `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

type QuestPrizeModalProps = {
  isOpen: boolean;
  onClose: () => void;
  /** The connected wallet, which the prize is paid to. */
  account: string;
  prize: QuestPrizesForWallet;
};

/**
 * Congratulates a quest winner and claims its prizes from the quest's QuestPrizes deployment (`prize.quest`: the
 * Horizon Quest's unless the page asked for another), in three steps:
 * 1. The prizes, with a Claim button.
 * 2. For a quest with a feedback-call bonus (Horizon's $25, `prize.quest.feedbackCallUsd`), an optional offer before
 *    the wallet prompt: share an email and book a 30-minute feedback call for it, sent after the call. "No thanks" claims straight away. The email goes to the team through the contact form's
 *    path (packages/api/src/routes/contact.ts); nothing else is stored.
 * 3. Claimed, with the booking link for a winner who shared an email.
 */
export const QuestPrizeModal = ({ isOpen, onClose, account, prize }: QuestPrizeModalProps) => {
  // A quest's QuestPrizes joins deployedContracts after its deploy (generateTsAbis); until then the generated types
  // don't know the name. useQuestPrizes only returns a prize once the deployment matches the published file.
  const { writeContractAsync } = useScaffoldWriteContract({
    contractName: prize.quest.deploymentName,
    chainId: prize.chainId,
  } as any);
  const [step, setStep] = useState<"prize" | "offer">("prize");
  const [isClaiming, setIsClaiming] = useState(false);
  const [claimedNow, setClaimedNow] = useState(false);

  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  const [sending, setSending] = useState(false);
  const [shared, setShared] = useState(false);
  const turnstileRef = useRef<TurnstileInstance>(null);
  const emailValid = isValidEmail(email.trim());

  const claimed = claimedNow || prize.claimed === true;
  const count = prize.prizes.length;
  const busy = isClaiming || sending;
  const deadline = deadlineFormat.format(new Date(prize.claimDeadline * 1000));
  // The feedback-call offer is the Horizon Quest's; a quest without one (Playbook) claims straight from the prize step.
  const feedbackCallUsd = prize.quest.feedbackCallUsd;

  const claim = async () => {
    setIsClaiming(true);
    try {
      const hash = await (writeContractAsync as any)(
        { functionName: "claim", args: [account as `0x${string}`, prize.amount, prize.proof] },
        { analytics: { action: "claim_quest_prize" }, notifyErrors: false },
      );
      if (hash) {
        setClaimedNow(true);
        // The claim is mined by now: re-read it so the banner and the automatic prompt clear right away.
        prize.refetchClaimed();
      }
    } catch (error) {
      notification.error(getParsedError(error));
    } finally {
      setIsClaiming(false);
    }
  };

  /** Sends the winner's email to the team; true once it's through. */
  const shareEmail = async (): Promise<boolean> => {
    setSending(true);
    try {
      const response = await fetch(CONTACT_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `${prize.quest.name} winner`,
          email: email.trim(),
          message: `${prize.quest.name} winner ${account} (${count} ${count === 1 ? "prize" : "prizes"}, ${usd.format(prize.totalUsd)}) would like the $${feedbackCallUsd} feedback call. Booking link: ${FEEDBACK_CALL_URL}`,
          turnstileToken: token,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) {
        setShared(true);
        return true;
      }
      toast.error(
        response.status === 403
          ? "Captcha verification failed. Please try again."
          : "Something went wrong. Please try again.",
      );
    } catch {
      toast.error("Network error. Please try again.");
    } finally {
      setToken("");
      turnstileRef.current?.reset();
      setSending(false);
    }
    return false;
  };

  const handleShareAndClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    // Already shared (the wallet prompt was rejected): just claim again, without sending the email twice.
    if (shared) return claim();
    if (!emailValid || !token) return;
    if (await shareEmail()) await claim();
  };

  const prizeList = (
    <ul className="space-y-2">
      {prize.prizes.map((p, i) => (
        <li key={i} className="flex justify-between items-center bg-base-300/50 rounded-2xl px-4 py-3 text-sm">
          <span>
            {PRIZE_LABELS[p.category]}
            {p.rank !== null && isPlacedPrize(p.category) && (
              <span className="text-base-content/60"> · {ordinal(p.rank)}</span>
            )}
          </span>
          <span className="font-semibold tabular-nums">{usd.format(p.usd)}</span>
        </li>
      ))}
    </ul>
  );

  const buttonSize = "max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]";
  const spinner = <span className="loading loading-spinner loading-sm" aria-hidden="true" />;

  if (claimed) {
    return (
      <BottomSheet
        open={isOpen}
        onClose={onClose}
        title="🎉 Prize claimed"
        footer={
          <div className="flex flex-col-reverse gap-2 lg:flex-row lg:justify-end lg:gap-3">
            <button type="button" className={`btn btn-ghost ${buttonSize}`} onClick={onClose}>
              Close
            </button>
            {shared && (
              <a
                href={FEEDBACK_CALL_URL}
                target="_blank"
                rel="noreferrer"
                className={`btn btn-primary ${buttonSize}`}
                onClick={onClose}
              >
                Book your call
              </a>
            )}
          </div>
        }
      >
        <div className="pt-4 pb-5 text-center lg:pt-6">
          <div className="text-5xl font-extrabold tabular-nums">{usd.format(prize.totalUsd)}</div>
          <p className="text-sm text-base-content/60 mt-3">The USDC is on its way to your wallet on Ethereum.</p>
          {shared && (
            <p className="text-sm mt-4">
              Thanks for signing up for the feedback call. Pick a time with the founders and we&apos;ll send the $
              {feedbackCallUsd} to this wallet after the call.
            </p>
          )}
        </div>
      </BottomSheet>
    );
  }

  if (step === "offer") {
    return (
      <BottomSheet
        open={isOpen}
        onClose={onClose}
        dismissible={!busy}
        title={`Want another $${feedbackCallUsd}?`}
        footer={
          <div className="flex flex-col-reverse gap-2 lg:flex-row lg:justify-end lg:gap-3">
            <button type="button" className={`btn btn-ghost ${buttonSize}`} disabled={busy} onClick={claim}>
              {isClaiming && !shared ? (
                <>
                  {spinner}
                  Claiming...
                </>
              ) : (
                `No thanks, claim ${usd.format(prize.totalUsd)}`
              )}
            </button>
            <button
              type="submit"
              form="quest-feedback-offer"
              className={`btn btn-primary ${buttonSize}`}
              disabled={busy || (!shared && (!emailValid || !token))}
            >
              {sending || (isClaiming && shared) ? (
                <>
                  {spinner}
                  {sending ? "Sending..." : "Claiming..."}
                </>
              ) : shared ? (
                `Claim ${usd.format(prize.totalUsd)}`
              ) : (
                "Share email and claim"
              )}
            </button>
          </div>
        }
      >
        <div className="pt-4 pb-2 lg:pt-6">
          <p className="text-base-content/80">
            Book a 30-minute feedback call with the founders and we&apos;ll send another ${feedbackCallUsd} in USDC to
            this wallet after the call.
          </p>
          <p className="text-sm text-base-content/60 mt-2">
            Totally optional: your {usd.format(prize.totalUsd)} prize doesn&apos;t depend on it.
          </p>
          <form id="quest-feedback-offer" onSubmit={handleShareAndClaim} className="flex flex-col gap-3 mt-5">
            <input
              type="email"
              value={email}
              onChange={e => setEmail(e.target.value)}
              maxLength={200}
              autoComplete="email"
              className={`input input-bordered w-full ${email.trim() && !emailValid ? "input-error" : ""}`}
              placeholder="you@example.com"
              aria-label="Your email"
            />
            {TURNSTILE_SITE_KEY && (
              <Turnstile
                ref={turnstileRef}
                siteKey={TURNSTILE_SITE_KEY}
                onSuccess={setToken}
                onExpire={() => setToken("")}
              />
            )}
            <p className="text-xs text-base-content/50">
              We use your email only to arrange the call. Cloudflare Turnstile checks that you&apos;re not a bot.
            </p>
          </form>
        </div>
      </BottomSheet>
    );
  }

  return (
    <BottomSheet
      open={isOpen}
      onClose={onClose}
      title={`🏆 You won ${count === 1 ? "a prize" : `${count} prizes`} in the ${prize.quest.name}!`}
      footer={
        <div className="flex flex-col-reverse gap-2 lg:flex-row lg:justify-end lg:gap-3">
          <button type="button" className={`btn btn-ghost ${buttonSize}`} onClick={onClose}>
            Later
          </button>
          <button
            type="button"
            className={`btn btn-primary ${buttonSize}`}
            disabled={busy}
            onClick={() => (feedbackCallUsd ? setStep("offer") : claim())}
          >
            {isClaiming && <span className="loading loading-spinner loading-sm" />}
            Claim {usd.format(prize.totalUsd)}
          </button>
        </div>
      }
    >
      <div className="pt-4 pb-5 text-center lg:pt-6">
        <div className="text-xs uppercase tracking-widest opacity-70 mb-3">Your prize</div>
        <div className="text-5xl font-extrabold tabular-nums">{usd.format(prize.totalUsd)}</div>
        <p className="text-sm text-base-content/60 mt-3">Paid in USDC on Ethereum. Claim it by {deadline}.</p>
      </div>
      {prizeList}
    </BottomSheet>
  );
};

/** A standing way back to the winner sheet after the automatic prompt was dismissed, while the prize is unclaimed. */
export const QuestPrizeBanner = ({ prize, onClaim }: { prize: QuestPrizesForWallet; onClaim: () => void }) => (
  <div role="status" className="alert alert-success alert-soft mb-6 flex flex-wrap justify-between gap-3">
    <span>
      🏆 You won {usd.format(prize.totalUsd)} in the {prize.quest.name}. Claim it by{" "}
      {deadlineFormat.format(new Date(prize.claimDeadline * 1000))}.
    </span>
    <button type="button" className="btn btn-sm btn-primary" onClick={onClaim}>
      Claim prize
    </button>
  </div>
);
