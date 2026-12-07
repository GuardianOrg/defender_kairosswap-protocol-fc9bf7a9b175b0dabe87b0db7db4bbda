/**
 * The success timeline's "Add a reminder" (tasks/plan-get-started.md §4.9, §9.2.7): a calendar event at the moment it
 * ends, saying to claim it in Portfolio. Pure (the caller hands it the times), and it carries no address and
 * no amount: a calendar file is easily shared, synced and read by other apps.
 */

const SUMMARY = "Claim your Kairos position";
const PRODID = "-//Kairos//Get started//EN";

const pad2 = (n: number) => String(n).padStart(2, "0");

/** A unix time's calendar day in UTC as an iCalendar DATE ("20261112"): the reminder file's name. */
export const icsDate = (unixSec: number) => {
  const d = new Date(unixSec * 1000);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
};

/** A unix time as an iCalendar UTC DATE-TIME ("20261013T140209Z"). */
export const icsDateTime = (unixSec: number) => {
  const d = new Date(Math.floor(unixSec) * 1000);
  return `${icsDate(unixSec)}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`;
};

/** RFC 5545 §3.3.11 TEXT: backslash, semicolon, comma and line breaks escaped. */
export const icsText = (text: string) =>
  text
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");

const utf8Length = (s: string) => new TextEncoder().encode(s).length;

/**
 * RFC 5545 §3.1 line folding: no content line longer than 75 octets; each continuation starts with one space. Splits
 * between code points, never inside a UTF-8 sequence or a surrogate pair.
 */
export const foldLine = (line: string) => {
  const out: string[] = [];
  let current = "";
  let limit = 75;
  for (const ch of line) {
    if (utf8Length(current) + utf8Length(ch) > limit) {
      out.push(current);
      current = "";
      // A continuation line's leading space counts toward its 75 octets.
      limit = 74;
    }
    current += ch;
  }
  out.push(current);
  return out.join("\r\n ");
};

const HHMM = (unixSec: number) => {
  const d = new Date(unixSec * 1000);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
};

export type ClaimIcsInput = {
  /** When the position ends: the block time it opened at plus its term (unix seconds). */
  endsAtSec: number;
  /** Where to claim it (the site's Portfolio page). */
  url: string;
  /** DTSTAMP: when the file was made. Defaults to now; it says nothing about the position. */
  nowSec?: number;
};

/**
 * A "Claim your Kairos position" event, a calendar event at the moment it ends (A4: timed in UTC, so it never floats a
 * local day late; 15 minutes long), as an .ics file's text (CRLF line endings, folded at 75 octets). The description gives the end time in UTC and the claim instruction; the URL is the
 * Portfolio page. No address, amount or position number, so the file is safe to sync or forward.
 */
export const buildClaimIcs = ({ endsAtSec, url, nowSec = Math.floor(Date.now() / 1000) }: ClaimIcsInput) => {
  const description = `Your Kairos position ends at ${HHMM(endsAtSec)}. Claim it in Portfolio (a keeper may do it for you).`;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:kairos-claim-${Math.floor(endsAtSec)}@kairosswap.com`,
    `DTSTAMP:${icsDateTime(nowSec)}`,
    `DTSTART:${icsDateTime(endsAtSec)}`,
    `DTEND:${icsDateTime(endsAtSec + 900)}`,
    `SUMMARY:${icsText(SUMMARY)}`,
    `DESCRIPTION:${icsText(description)}`,
    `URL:${url}`,
    "TRANSP:TRANSPARENT",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.map(foldLine).join("\r\n")}\r\n`;
};

/** "kairos-claim-2026-11-12.ics": the file name for the end day (UTC). */
export const claimIcsFileName = (endsAtSec: number) => {
  const d = icsDate(endsAtSec);
  return `kairos-claim-${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}.ics`;
};
