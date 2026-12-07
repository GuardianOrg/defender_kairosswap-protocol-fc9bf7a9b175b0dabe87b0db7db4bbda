"use client";

import { type ReactNode, useEffect, useState } from "react";
import Link from "next/link";
import Modal, { useOpenModalCount } from "~~/components/Modal";
import { useOverlayHeld } from "~~/components/overlayHold";
import {
  CompetitionConfig,
  type CompetitionPhase,
  HORIZON_QUEST,
  formatCountdown,
  totalPotUsd,
} from "~~/utils/competition";
import {
  PLAYBOOK_QUEST,
  type RankedPrize,
  boostWord,
  clubFullPayouts,
  paidPlaces,
  totalPotUsd as playbookPotUsd,
  questsSentence,
} from "~~/utils/quests/playbookQuest";
import { playbookSchedule } from "~~/utils/quests/playbookSchedule";

const dismissedKey = (id: string) => `kairos:questAnnouncementDismissed:${id}`;
const LEADERBOARD_HREF = "/leaderboard?board=quest";
const TICK_MS = 60_000;

/** What an announcement says about one quest: its dates, where it links, its pot and prizes. */
export interface QuestAnnouncementView {
  id: string;
  name: string;
  emoji: string;
  startTs: number | null;
  endTs: number | null;
  href: string;
  /** The banner's link text and the modal's button. */
  bannerCta: string;
  modalCta: string;
  /** The rules page the modal's Rules button opens; none when the quest page itself states the rules (Playbook). */
  docsUrl?: string;
  potUsd: number;
  blurb: ReactNode;
  prizeLines: [string, string][];
}

const phaseOf = (v: QuestAnnouncementView, now: number): CompetitionPhase => {
  if (v.startTs === null || v.endTs === null || v.endTs <= v.startTs) return "unscheduled";
  if (now < v.startTs) return "upcoming";
  return now < v.endTs ? "live" : "ended";
};

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
/** The banner's highlights: the primary mixed toward the text colour, readable on base-200 in light and dark. */
const BANNER_TINT = "text-[color-mix(in_oklab,var(--color-primary)_55%,var(--color-base-content))]!";

/** A Playbook club's prize line, as the quest page states it: "$25 each, more than 6 share $150". */
const clubLine = (club: { usdEach: number; ceilingUsd: number }) =>
  `${usd.format(club.usdEach)} each, more than ${clubFullPayouts(club)} share ${usd.format(club.ceilingUsd)}`;
const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** Prize lines shown in the announcement. */
const prizeLines = (config: CompetitionConfig): [string, string][] => [
  ["Top P/L", config.prizes.pnl.map(p => usd.format(p)).join(" / ")],
  ["Most committed", config.prizes.committed.map(p => usd.format(p)).join(" / ")],
  ["Long-dated holders pool", `${usd.format(config.holdersPool.potUsd)} shared`],
  ["Booby prize 🍼 (biggest loss)", config.prizes.loser.map(p => usd.format(p)).join(" / ")],
  ["Raffle, every connected wallet", `${config.raffle.winners} × ${usd.format(config.raffle.prizeUsd)}`],
];

/** The Horizon Quest's announcement. */
const horizonView = (config: CompetitionConfig): QuestAnnouncementView => ({
  id: config.id,
  name: config.name,
  emoji: "🌅",
  startTs: config.startTs,
  endTs: config.endTs,
  href: LEADERBOARD_HREF,
  bannerCta: "Leaderboard →",
  modalCta: "View leaderboard",
  docsUrl: config.docsUrl,
  potUsd: totalPotUsd(config),
  blurb: (
    <>
      A two-week trading competition with{" "}
      <span className="text-primary font-semibold">{usd.format(totalPotUsd(config))} in USDC prizes</span>. Swaps on
      Ethereum and Predict trades on Base both count: trade rates, hold long-dated positions and climb the leaderboard.
    </>
  ),
  prizeLines: prizeLines(config),
});

/** The Playbook Quest's announcement, once it has dates (utils/quests/playbookSchedule.ts). */
const playbookView = (): QuestAnnouncementView => {
  const config = PLAYBOOK_QUEST;
  const schedule = playbookSchedule();
  const { prizes, referrals } = config;
  const bands = (ranked: readonly RankedPrize[]) =>
    ranked.flatMap(r => Array(r.places[1] - r.places[0] + 1).fill(usd.format(r.usdEach))).join(" / ");
  return {
    id: config.id,
    name: config.name,
    emoji: "🧭",
    startTs: schedule?.startTs ?? null,
    endTs: schedule?.endTs ?? null,
    href: "/quest",
    bannerCta: "Open the quest →",
    modalCta: "Open the quest",
    potUsd: playbookPotUsd(config),
    blurb: (
      <>
        {config.durationDays} days and{" "}
        <span className={`font-semibold ${BANNER_TINT}`}>
          {usd.format(playbookPotUsd(config))} in {prizes.paidIn} prizes
        </span>
        . {questsSentence(config)} When a friend you invite trades {usd.format(referrals.minFriendVolumeUsd)}, your
        points are {boostWord(referrals.boost)}.
      </>
    ),
    prizeLines: [
      [`Top ${paidPlaces(prizes.points)} on points`, bands(prizes.points)],
      [`Top ${paidPlaces(prizes.pnl)} by P/L`, bands(prizes.pnl)],
      [`All ${config.tasks.length} quests done`, clubLine(prizes.clubs.playbook)],
      ["A 24h prediction every day", clubLine(prizes.clubs.streak)],
    ],
  };
};
/**
 * Announces a scheduled quest site-wide: a modal the first time a browser sees it, then, once
 * dismissed (remembered in localStorage), a slim banner linking to the quest until it ends. Renders
 * nothing for an unscheduled or ended quest, or before mount (storage is client-only).
 */
export default function QuestAnnouncement({ config = HORIZON_QUEST }: { config?: CompetitionConfig }) {
  return <Announcement view={horizonView(config)} />;
}

/** The Playbook Quest's announcement: nothing until the quest has dates, and nothing once it ends. */
export const PlaybookAnnouncement = () => <Announcement view={playbookView()} />;

const Announcement = ({ view }: { view: QuestAnnouncementView }) => {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  // null until read on mount, so the server render and the first client render agree.
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  const otherModalsOpen = useOpenModalCount();
  // A first screen that must not be covered (the /get-started intro) holds it back until it leaves.
  const overlayHeld = useOverlayHeld();
  const [modalOpen, setModalOpen] = useState(false);

  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), TICK_MS);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    let seen = false;
    try {
      seen = localStorage.getItem(dismissedKey(view.id)) === "1";
    } catch {}
    setDismissed(seen);
  }, [view.id]);

  const phase = phaseOf(view, now);
  const active = phase === "upcoming" || phase === "live";

  // Open once nothing else is showing (Terms) and nothing holds it back, so the announcement never
  // stacks on a required modal or covers a newcomer's intro; it stays open on its own afterwards. A hold that starts
  // while it is open (a first screen that mounted after it had opened) puts it away without dismissing it: it shows
  // again once the hold ends (`shown` below).
  useEffect(() => {
    if (active && dismissed === false && otherModalsOpen === 0 && !overlayHeld) setModalOpen(true);
  }, [active, dismissed, otherModalsOpen, overlayHeld]);
  const shown = modalOpen && !overlayHeld;

  if (!active || dismissed === null) return null;

  const dismiss = () => {
    try {
      localStorage.setItem(dismissedKey(view.id), "1");
    } catch {}
    setModalOpen(false);
    setDismissed(true);
  };

  const timing =
    phase === "upcoming" ? (
      `starts in ${formatCountdown(view.startTs! - now)}`
    ) : (
      <>
        <span className="hidden sm:inline">is live · </span>ends in {formatCountdown(view.endTs! - now)}
      </>
    );

  // The banner is on every page for the whole quest, the prizes always in it (Vince, 2026-11-09: "a banner appears on
  // all pages directing people to the quest, banner must show the $1000 prizes"). The modal is a one-time intro on top.
  const banner = (
    <Link
      href={view.href}
      className="block bg-base-200 text-base-content! border-b border-base-300 hover:bg-base-300 transition-colors"
    >
      <div className="container mx-auto px-4 py-2 text-sm text-center truncate">
        {view.emoji} <span className="font-semibold">{view.name}</span> ·{" "}
        <span className={`font-semibold ${BANNER_TINT}`}>{usd.format(view.potUsd)} in prizes</span>
        <span className="hidden sm:inline"> · {timing}</span>{" "}
        <span className={`font-semibold ${BANNER_TINT}`}>
          <span className="hidden sm:inline">· {view.bannerCta}</span>
          <span className="sm:hidden" aria-hidden="true">
            →
          </span>
        </span>
      </div>
    </Link>
  );

  if (dismissed) return banner;

  return (
    <>
      {banner}
      <Modal
        isOpen={shown}
        onClose={dismiss}
        title={`${view.emoji} ${view.name}`}
        size="md"
        footer={
          <div className="flex justify-end gap-2 w-full">
            {view.docsUrl && (
              <a
                href={view.docsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-ghost"
                onClick={dismiss}
              >
                Rules
              </a>
            )}
            <Link href={view.href} className="btn btn-primary" onClick={dismiss}>
              {view.modalCta}
            </Link>
          </div>
        }
      >
        <div className="space-y-4">
          <p className="text-base-content/80">{view.blurb}</p>
          <p className="font-mono text-sm text-base-content/60">
            {dateFormat.format(new Date(view.startTs! * 1000))} – {dateFormat.format(new Date(view.endTs! * 1000))}
          </p>
          <ul className="space-y-1.5">
            {view.prizeLines.map(([label, prize]) => (
              // Two fixed columns, the amount right-aligned: a long amount wraps in its own column, not into the label's.
              <li key={label} className="flex items-baseline justify-between gap-4 text-sm">
                <span className="basis-2/5 text-base-content/70">{label}</span>
                <span className="basis-3/5 text-right font-mono">{prize}</span>
              </li>
            ))}
          </ul>
        </div>
      </Modal>
    </>
  );
};
