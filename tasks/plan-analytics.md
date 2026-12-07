Status: **draft proposal for founder review (2026-10-02). Nothing built.** Produced by a 9-agent pass: 4 researchers (codebase, vendors, DeFi practice, privacy/legal), 1 drafter, 3 critics (privacy, engineering, product value) and 1 finalizer. Raw reports are in the session scratchpad under `analytics/`.

# KairosSwap analytics proposal

*Final version for the founder. Dated 2026-10-02. Code references point to the working tree of `chore/homepage-use-case-plan`, and paths are relative to `packages/nextjs/` unless marked otherwise. Several cited files are uncommitted and still changing, so line numbers may move. Web facts not checked against the live source are marked **(not verified)** and collected in Appendix A. This is not legal advice.*

---

## TL;DR

- **Nothing is measured today.**
  - Formo was removed on 2026-09-14 (commit `a252a40`, PR #1266).
  - `components/AnalyticsProvider.tsx:20-23` passes its children through and does nothing else. It is commented out in `app/layout.tsx:4-5,102`.
  - The only first-party signals are MySQL rows: `term_preferences`, `desired_markets`, and the Terms signatures in `users` / `terms_acceptances`.
- **Recommendation: a small first-party tracker that posts to a collector route on our own domain, which forwards to PostHog Cloud EU.**
  - The tracker sends about 15 typed events.
  - PostHog receives no cookies, IP addresses, wallet addresses, transaction hashes or amounts.
  - We take the onchain numbers from our own indexer, and only in aggregate.
- **It answers your two questions and nothing more:**
  - *Which use case attracts people?* The share of hero-tile clicks, with the tile order rotated so that position doesn't skew the result.
  - *Where do people drop off?* One funnel per use case, from the tile click to a confirmed transaction. A separate funnel covers new wallets going through the connect gates, including early access, which is probably the biggest new-wallet drop-off.
- **Cost and timing:**
  - $0 for the vendor (PostHog's free tier is 1M events a month).
  - About **9–11 engineering days**, which is roughly two calendar weeks for one frontend engineer, plus counsel time.
  - The first readout comes 14 days after production go-live, so about 4–5 weeks from the go-ahead, depending on how fast counsel replies.
- **Deferred:** channel and wallet attribution, session replay, persistent IDs and sticky A/B tests. Your question didn't need them, and they carry the hardest legal questions.
- **Day 1, before any code is written:**
  1. Check two flags in Amplify.
  2. Pull a 12-week onchain baseline from the indexer.
  3. Send counsel the one-page privacy spec (§5).
- **You need to decide six things** (listed at the end). The two that matter most are the privacy posture for counsel and whether to rotate the hero tiles.

---

## 1. Goals: what this must answer

| # | Question | Primary metric | Decision it drives |
|---|---|---|---|
| 1 | **Which use case attracts people?** | Share of hero-tile clicks per use case (forced choice, order rotated), split by device. Secondary: section click-through per section view. | Homepage order and copy; which use case gets investment next |
| 2 | **Where do they drop off?** | Step-to-step conversion in each use-case funnel, plus the new-wallet gate funnel. `tx:fail` broken down by stage and reason. | What to fix first: quotes, gates, approvals, mobile |

**Out of scope for now:**
- which channels bring wallets that transact;
- per-wallet cohorts;
- replay, heatmaps and ad pixels;
- `/learn` reading depth and nav-click analysis.

Existing demand data (`term_preferences`, `desired_markets`) gets a SQL dashboard and no new collection.

---

## 2. Architecture

### Recommended (A): first-party tracker → same-origin collector → PostHog Cloud EU

```
Browser (tab-scoped ID only, no cookies)
  track(evt) ── batched fetch(keepalive, referrerPolicy:"no-referrer") ──► app/api/kx/route.ts  (Next route handler, Amplify)
                                                                          ├─ allowlist + value validation, reject 0x…/ENS strings
                                                                          ├─ bot UA drop; derive $browser/$os/$device_type; raw UA/IP never forwarded
                                                                          └─► PostHog EU /batch/  (personless, GeoIP off, "Discard client IP" on)
Weekly SQL (no client data): indexer counts by class ──► D5-lite data-quality check
```

**Tracker: new file `utils/analytics/track.ts`**

It follows the `reportTermPreference` pattern (`utils/fixedRateLoan/termPreference.ts:36-53`): fire-and-forget and never throws. All state lives in the module, not in React, so strict mode (`next.config.ts:97`) and widget remounts don't double-count.

- **Session ID**
  - A UUIDv7. PostHog drops custom session IDs that aren't valid UUIDv7 from its session aggregations ([sessions.mdx](https://github.com/PostHog/posthog.com/blob/master/contents/docs/data/sessions.mdx)).
  - Kept in **sessionStorage**, which is tied to the tab and cleared when the tab closes. It rotates after 30 minutes idle or 24 hours.
  - It survives the full reloads that happen mid-flow: the reload buttons at `app/predict/page.tsx:164` and `app/market/home/page.tsx:330`, and iOS discarding a tab while the user is in a wallet app.
  - It is never a cross-visit identifier. Counsel needs to confirm this (Decision 2); the fallback is to keep it in memory only.
- **Batching**
  - Sends every 5 seconds or every 10 events.
  - Flushes on `visibilitychange: hidden` and on `pagehide`. iOS often fires only the first when the user switches to a wallet.
  - Uses `fetch` with `keepalive` and `referrerPolicy: "no-referrer"` rather than `sendBeacon`. Three reasons:
    - EasyPrivacy's `$ping` rules target beacons.
    - The site's `Referrer-Policy` (`next.config.ts:153-154`) would otherwise attach URLs containing `?amount=` or `?rid=` to the request.
    - Beacons can't override the referrer policy.
- **Sends nothing when any of these is true:**
  - the visitor opted out;
  - the browser sends GPC or DNT;
  - the country is on `CONSENT_REQUIRED_COUNTRIES` (default `["DE"]`) and the visitor hasn't accepted;
  - the geo verdict is "restricted";
  - `navigator.webdriver` is true.
- **Before the geo verdict arrives**, events wait in a buffer. They are sent if the verdict allows it and thrown away if it doesn't. If geo never resolves, the tracker sends one count with no session and no properties (`geo:unresolved`), so an ipinfo outage shows up as an outage rather than as traffic falling to zero.
- **Page view and URLs**
  - Reads `window.location` once on mount, not `useSearchParams`, which would need a Suspense boundary in the root tree.
  - Maps each path to its route template, e.g. `/market/[marketId]`.
  - Never forwards a query string. `$current_url` is the origin plus the template.

**Collector: new file `app/api/kx/route.ts`**

The path is deliberately neutral.
- `/api/events` and `/api/collect` are already on EasyPrivacy (`easyprivacy_specific.txt:2395`, `easyprivacy_general.txt:347`). The homepage plan currently names `/api/events` (`tasks/plan-homepage-use-cases.md:485`).
- Of 57 paths tested against EasyPrivacy, uBO and AdGuard lists, `/api/kx` matched none.

What the collector does:
- **Validates every event** against the typed allowlist in `utils/analytics/events.ts`, which the client also imports. It checks values as well as keys (see "Value rules" in §3).
- **Rejects any string** matching `/0x[0-9a-f]{40,}/i` or `/\.eth\b/`.
- **Hardening:**
  - a body limit of about 16 KB and at most 25 events per batch;
  - accepts only UUIDv7 IDs created within the last 24 hours;
  - `isAllowedOrigin` (`utils/isAllowedOrigin.ts:7-17`);
  - a per-IP `createRateLimiter`, with the IP taken from `getTrustedClientIp` (`utils/trustedClientIp.ts:38`). The IP is used in memory only.
- **Bots:** drops headless and crawler user agents in memory. It then sends PostHog derived `$browser`, `$os` and `$device_type` values, never the raw UA. PostHog would otherwise mark every event as a bot, because it treats an empty UA as one ([bot-detection.mdx](https://github.com/PostHog/posthog.com/blob/master/contents/docs/web-analytics/bot-detection.mdx)).
- **PostHog settings on every event:**
  - `distinct_id` and `$session_id` are both the session ID;
  - `$process_person_profile: false` ([anonymous capture](https://github.com/PostHog/posthog.com/blob/master/contents/docs/product-analytics/_snippets/how-to-capture-anonymous-backend-and-api.mdx));
  - `$geoip_disable: true`, with `$geoip_country_code` set from our own geo verdict;
  - the project setting "Discard client IP data" switched on ([web-redact-properties.md](https://github.com/PostHog/posthog.com/blob/master/contents/tutorials/web-redact-properties.md)).
- **Failure behaviour:**
  - awaits the forward with a 2-second timeout, then returns 204;
  - returns a no-op 204 when `POSTHOG_PROJECT_KEY` is unset;
  - the tracker turns itself off on a 404 or 405, which covers the IPFS export, since that can't run route handlers (`next.config.ts:220-223`).

**Why this design**
- **No CSP change.** `connect-src 'self'` is already allowed (`next.config.ts:87`).
- **No Amplify rewrite risk.** PostHog warns that rewrites misbehave on some hosts ([nextjs.mdx](https://raw.githubusercontent.com/PostHog/posthog.com/master/contents/docs/advanced/proxy/nextjs.mdx)); a route handler doesn't use rewrites.
- **Holds up better than a CNAME subdomain against ad blockers.** Brave and uBO can see through CNAMEs ([Brave](https://brave.com/privacy-updates/6-cname-trickery/)). Only pseudonymous statistics go through the route, so this is not smuggling identifiers past a blocker.
- **Easy to change vendor.** Switching means rewriting one adapter.

**Limits we accept**
- **No linking across visits.** Someone who reads on Monday and borrows on Friday shows up as two sessions.
- **Mobile hand-offs split sessions.** For example, Safari → MetaMask's in-app browser starts a new session. Mobile bottom-of-funnel numbers are therefore directional.
- **Privacy browsers are excluded.** Brave and the DuckDuckGo browser send GPC by default (from memory, not verified). Those visitors send nothing, so every comparison leaves them out. The D5-lite check measures how large that loss is.

### Alternatives

| | **A: our collector → PostHog EU (recommended)** | B: posthog-js, consent-gated | C: self-hosted Umami |
|---|---|---|---|
| What the vendor sees | Pseudonymous tab IDs and values from a fixed list; no wallet, IP, hash or amount | Wallet (via `identify`), behaviour, and replay for those who consent | Nothing leaves our AWS |
| Consent | No banner outside DE (counsel to confirm); opt-out and GPC | EU/UK banner for full features | Same as A in cookieless mode |
| Analysis | Funnels, trends, paths and breakdowns within a session | Everything, including across visits, replay and experiments | Funnels, journeys, retention, replay |
| Effort and cost | About 9–11 days; $0 | About 8–10 days plus a consent UI (about 2 days); $0 under 1M events | About 10–14 days plus ops; about $15–40 a month (estimate) |

**Rejected:**
- **GA4:** needs a banner and is heavily blocked.
- **Fathom and Cloudflare Web Analytics:** can't be served from our domain and have no funnels.
- **Formo:** a wallet-intelligence SDK, reportedly $199 a month (not verified), and only just removed.
- **Spindl, Cookie3 and Flipside:** acquired, pivoted or dormant.

---

## 3. Event taxonomy (Phase 1, complete)

**Added to every event by the tracker:**
- `session_id`, `pageview_id`, `path` (template), `host`, `app_live` (`useShowAppLinks`)
- `country` (ISO-2 from `useGeolocation`; no new lookup)
- `device` (from viewport width), `is_safe_app`
- `is_internal` (the `isDev` flag, `hooks/useShowAppLinks.ts:23`). Team traffic is tagged and filtered out, not dropped.
- `hero_order` (if rotation is on), `flow`, `schema_version`
- First touch: `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `referrer_domain`, `has_rid`. These are captured on the first page, kept with the session, and UTMs are removed from the URL afterwards. `?rid=` is left alone because the referral code needs it.

**`flow`** is the use case the session is pursuing: `fixed`, `carry`, `predict`, `markets` or `earn`.
- It is set by the latest `cta_click` that carries a `use_case`.
- Without one, it defaults from the page: `/borrow` and `/fix-rate` → fixed, `/carry` → carry, `/predict` → predict, `/markets` and `/market/[id]` → markets, `/earn` → earn.
- The carry "Lock borrow" click sets `flow=carry`. The carry funnel therefore holds wherever that button points; today it points to `/fix-rate`, at `app/carry/page.tsx:344-346`.

**`entry_point`** on `page_view` is the `placement` of the last tracked click, reset once used. It is `history` for back/forward navigation and `direct` otherwise.

**Value rules** (`utils/analytics/events.ts`):
- UTM values must match `^[a-z0-9._-]{1,64}$` after lowercasing, otherwise they become `other`.
- `gclid`, `fbclid`, `mc_eid` and `twclid` are dropped and stripped from the URL.
- `referrer_domain` is reduced to its eTLD+1.
- `destination` is a path template, or the hostname for an external link.
- `reason`, `stage`, `connector` and `outcome` must each come from a fixed list.
- The click listener reads only `data-analytics-*` attributes, never element text.

**Data class:** everything sent to PostHog is **pseudonymous personal data**, not anonymous (see §5). No market ID, amount (exact or bucketed), chain ID, transaction or Safe hash, wallet or ENS name is ever sent.

| Event | Fires at | Properties | Answers |
|---|---|---|---|
| `page_view` | Tracker on route change and on `pageshow` with `persisted` (bfcache restore) | `prev_path`, `entry_point`, `is_not_found` (`/borrow` returns 404 when its flag is off, `app/borrow/layout.tsx:12-14`) | Entry and destination |
| `home:section_view` | One page-level IntersectionObserver over `section[id]` on `/` (`components/landing/LandingPage.tsx:22-29`). Fires once per page view when the visible height is ≥50% of min(section height, viewport height) for ≥1 s. A per-section hook won't work, because sections can be taller than the screen on phones and `/learn` is a server component. | `section`, `position` 1–8 | Interest (secondary) and scroll depth |
| `cta_click` | One delegated listener for `click` and `auxclick`, in the capture phase, that does **not** skip `defaultPrevented` (`SmoothScrollProvider.tsx:66-86` calls `preventDefault` on hash links). **Attributes already in place:** `HeroUseCaseTile.tsx:32-33`, `UseCaseSection.tsx:90-91`, `LandingRatesBoard.tsx:93,105`, `ratesBoard/RatesBoardLive.tsx:129`, `LandingFooterCTA.tsx:44`. **To add:** hero text links `LandingHero.tsx:83,87`; `components/learn/LearnCta.tsx:17`; `LandingLearnTeaser`; carry "Get asset" and "Lock borrow" (`app/carry/page.tsx:120-129`) | `placement` (hero_tile, section_cta, hero_link, rates_board_cta, rates_board_cell, footer_cta, learn_cta, carry_get_asset, carry_lock_borrow), `use_case`, `position`, `destination`, `is_app` | **Interest (primary)** and carry intent |
| `borrow:term_pick` | `selectTerm` and `selectLongerTerm`, `app/borrow/page.tsx:200,206`, next to `recordTerm` at `:174` | `term_days`, `is_available`, `is_longer` | First real input on `/borrow` |
| `predict:direction_pick` | `components/PredictionCard.tsx:353` (up) and `:359` (down) | `direction` | First real input on `/predict` |
| `flow:quote_view` | Once per (`pageview_id`, `surface`), from `useFixedRateLoanQuote` (`app/borrow/page.tsx:267`), `useFixRateQuote` (`app/fix-rate/page.tsx:183`) and `OrderWidget.tsx:506/826` | `surface`, `ok`, `reason` (from a fixed list) | Quote friction |
| `wallet:connect_click` | `onConnect`, `components/ConnectGate.tsx:118`, which is the only connect entry point | `surface` | Start of first-time connects |
| `gate:early_access` | `EarlyAccessGate.tsx` when the gate opens (about `:53`), on cancel (`:66-70`) and on unlock. Applies only on kairosswap.com (`utils/earlyAccess.ts:63-66`). | `outcome` (shown, unlocked, cancelled), `method` (code or referral; the code itself is never sent) | **Probably the biggest new-wallet drop-off** |
| `gate:terms` | Modal Agree/Cancel `TermsAcceptanceModal.tsx:34,43`; signature rejected `hooks/useTermsAcceptanceSync.ts:321-331`; signed `:333-341`. Not at the POST on `:347`, which retries and would double-count. | `outcome` (shown, agreed, cancelled, sign_rejected, signed), `is_safe` | Signature friction |
| `wallet:ready` | Once per session, when `useConnectGate` first reports `"clear"` for the current address, which means screening **and** Terms have both passed (`hooks/useConnectGate.ts:42-47`) | `is_new_wallet` (Terms signed in this session), `is_reconnect`, `connector` (fixed list from `services/web3/wagmiConnectors.tsx`) | All gates cleared. A wallet screened out by geo or TRM simply never reaches this step. |
| `tx:submit` | A new optional `analytics` field on `TransactorFuncOptions` (`utils/scaffold-eth/contract.ts:242-245`), which needs plumbing in several places (listed under this table) | `surface`, `flow`, `action` (open_loan, lock_rate, buy_swap, approve, supply, withdraw), `is_safe` | Conversion |
| `tx:safe_queued` | `useTransactor.tsx`, the `outcome.status === "queued"` branch | Same as `tx:submit` | Safe proposals waiting for co-signers (otherwise they look like drop-offs) |
| `tx:confirm` | Successful receipt (`useTransactor.tsx`, about `:145-158`); for a Safe, after execution (about `:135`) | Same as `tx:submit`, plus a `secs_to_confirm` bucket | Confirmed conversion |
| `tx:fail` | **Preflight:** `simulateContractWriteAndNotifyError` (`contract.ts:387-426`) gets the analytics context. **Wallet or chain:** the `useTransactor` catch (about `:166`), only for errors raised inside `writeTx`. **`/borrow`:** the catch in `utils/fixedRateLoan/open.ts:435-445`, using the hook's existing `step` state as the stage. | `surface`, `flow`, `action`, `stage` (preflight, approve, sign, wallet, chain), `reason` (user_rejected, quote_moved [E510/E513], liquidity, insufficient_funds, reverted, rpc, other; mapped with `extractErrorCode`) | Where conversion fails. Without the preflight hook, the most common failures (quote drift, liquidity, balance) would never be seen. |
| `geo:unresolved` | Tracker, once per page load when geo doesn't resolve within the 8 s timeout (`contexts/GeolocationContext.tsx:46`) | None. No session ID, no path. | Outage detection |

**Plumbing for the transaction events:**
- `useScaffoldWriteContract` must pass the new field through. It currently destructures only two options (`hooks/scaffold-eth/useScaffoldWriteContract.ts:149`) and forwards only those to `writeTx` (`:176`).
- `useOpenFixedRateLoan` takes a `surface` argument and passes it to `writeTx` at `open.ts:343` and `:430`. It is called from `app/borrow/page.tsx:369` and `components/fixedRateLoan/LockRateModal.tsx:97`.
- Approvals go through `useAllowanceGate`'s `writeTx` (`utils/swapMarkets/index.ts:550,643-644`).
- The direct callers are `utils/fixRate.ts:610-616`, `OrderWidget.tsx:1640-1649` and `SupplyLiquidityWidget.tsx:419-462`.
- **Out of scope:** vault flows call `walletClient.writeContract` directly (`hooks/useCreateVault.ts:179`). Vaults aren't one of the three use cases.

**Volume:**
- About 10–20 events per session. At an assumed 5k–50k sessions a month, that is roughly 50k–1M events. We have no traffic data after 2026-09-14.
- The tracker caps a session at about 60 events, and the PostHog billing limit is set to $0.
- If volume approaches about 800k a month, section views are cut to the three use-case sections plus the rates board.

---

## 4. Identity and the onchain side

- **Identity:**
  - A session is one tab: the UUIDv7 in sessionStorage.
  - The only other thing stored is the opt-out flag `kairos:analyticsOptOut`, plus the DE consent choice where it applies.
  - **Nothing is hashed.** A hash of a public address or transaction hash can be reversed by hashing every address on the chain, so those values simply never leave our systems.
- **Onchain truth, in aggregate only (D5-lite):**
  - Once a week, compare client `tx:confirm` counts by `action` with indexer counts by class:

    | Class | How the indexer identifies it |
    |---|---|
    | Router | `swaps.caller` = `0x1f8651daaD4500140E083A7303d9c53240654a6C` (`contracts/deployedContracts.ts:222-223`) |
    | Direct | `caller = originalBuyer` |
    | LP | `collateral_supplied` |

  - Neither hash column is indexed, so the query pages through by `createdTimestamp` using `chainCreatedIdx` (`packages/indexer/ponder.schema.ts:137`).
  - No transaction hash, no join, and no MySQL migration are needed.
  - The gap between the two counts measures loss from ad blockers, GPC, opt-outs and closed tabs.
- **Onchain baseline (day 1, retroactive):** 12 weekly buckets of:
  - new wallets by `unique_user.userType` (`firstSeenTimestamp`, `ponder.schema.ts:1008`);
  - swaps, router versus direct;
  - LP deposits;
  - MySQL `users.created_at` and `term_preferences`.

  This doubles as the before-and-after for the new homepage. It also shows real volume, which tells us which sample sizes in §6 are reachable.
- **Later, only once paid acquisition starts:**
  - **(a) Aggregate channel attribution.**
    - The browser posts `{tx_hash, flow, action, surface, channel}` to `api.kairosswap.com/conversions`, **without a session ID**. The CSP (`next.config.ts:38`) and CORS (`packages/api/src/index.ts:40-48`) already allow this, and the route goes on the no-store list at `:59`.
    - A resolver matches the hash against the indexer, increments counters keyed by (day, channel, flow, class, is_new_wallet), and deletes the hash within 24 hours. No wallet is stored.
    - Forgery guards: a unique (chain, tx_hash) key and a 15-minute window after block time.
    - About 2 days.
  - **(b) Wallet-level attribution** only with separate opt-in consent and a DPIA. Until then, the signed `users.referred_by` is the only wallet-level channel data.
  - **(c) Optionally**, index the router's `FixedRateLoanOpened` event. It is not in `ponder.config.ts` today. This needs a blue/green re-index, about 1–2 days including the backfill.

---

## 5. Privacy and compliance

*The primary EDPB, ICO, CNIL and DSK pages were blocked by the network proxy. The legal points below come from search summaries and secondary commentary.*

**Classification: pseudonymous, not anonymous.**
- At our volume, a `tx:confirm` timestamp plus `action` could be matched to a swap through the public indexer (`swaps.createdTimestamp`, `originalBuyer`), and from there to the session's other events.
- Wallet addresses count as personal data under the EDPB blockchain guidelines 02/2025 v2, adopted on 7 July 2026 ([PDF](https://www.edpb.europa.eu/system/files/2026-07/edpb_guidelines_202502_blockchain_v2_en.pdf)).
- Mitigations:
  - no market, amount, chain or hash on any event;
  - PostHog access restricted by role;
  - retention of 13 months or less;
  - a DPA with PostHog;
  - the wording "pseudonymous" used everywhere, including the policy.

**Two tiers**
- **Tier A (this proposal; no banner except in Germany).**
  - Basis: legitimate interest.
  - Designed to fit two exemptions:
    - France: the CNIL audience-measurement exemption. Since 2026 publishers assess themselves against it ([Matomo summary](https://matomo.org/blog/2026/01/privacy-regulations-changes-2026-analytics/)).
    - UK: the PECR statistical-purposes exception, in force since 5 Feb 2026 ([ICO](https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/guidance-on-the-use-of-storage-and-access-technologies/what-are-the-exceptions/)).
  - **Germany:** the regulators (DSK) treat measurement scripts as needing consent ([DSK OH Digitale Dienste](https://datenschutzkonferenz-online.de/media/oh/OH_Digitale_Dienste.pdf)). So `CONSENT_REQUIRED_COUNTRIES = ["DE"]` shows a small, non-blocking prompt there. Counsel can extend the list.
  - The EDPB treats a JavaScript-triggered send as "access" ([Guidelines 2/2023](https://edpb.europa.eu/system/files/2024-10/edpb_guidelines_202302_technical_scope_art_53_eprivacydirective_v2_en_0.pdf)). Counsel weighs that residual risk.
- **Tier B (opt-in only; not now):** persistent IDs, wallet-level attribution, replay, sticky A/B tests and pixels.
  - It must not rely on the Terms signature (`infra/schema/migrations/V6_00__terms_versions_signed_attestation.sql:33`). Consent bundled into terms is not valid consent (GDPR Art. 7(2)).
- **Do not rely on the Digital Omnibus Art. 88a exemption.** It is not law ([acompli.ie](https://acompli.ie/news/digital-omnibus-gdpr-cookies-status-september-2026/)).

**The right to object has to be easy to reach.**
- Add "Privacy choices" in four places:
  1. the footer columns (`components/Footer.tsx:34`), which are hidden below `lg` once the app is live (`:48`);
  2. the mobile legal line (`:94-107`);
  3. the MobileTabBar More sheet (`components/MobileTabBar.tsx:155`);
  4. a toggle on `/privacy`.
- Opting out also discards the in-memory event queue.

**Keep screening and geo out of analytics.**
- No `geo:restricted_visit` event.
- No geo, VPN or TRM outcome is sent.
- Only the country code from the access-control lookup is reused. The IP and the ipinfo response are not.
- If you want per-country demand from the U.S. or other blocked regions, the geolocation route (`app/api/geolocation/route.ts`, verdict at about `:152`) can increment a CloudWatch metric keyed only by country.

**Existing collection to bring into line (Phase 0/1)**
- `term_preferences` and `desired_markets` are keyed by wallet and run today with no opt-out:
  - `desired_markets` stores holdings on other protocols, including USD amounts (`infra/schema/migrations/V8_00__desired_markets.sql:14-35`).
  - `term_preferences` sends the wallet when one is connected (`utils/fixedRateLoan/termPreference.ts:20-28`).
- Gate both behind the same `analyticsAllowed()` check.
- Drop `address` from the `term_preferences` payload.
- Add a job that deletes rows whose `last_seen_at` is more than 13 months old.
- Disclose both tables.
- **WalletConnect/Reown** sends a persistent `client_id` to `pulse.walletconnect.org` (allowed at `next.config.ts:43`) on load. I read this from the code but did not observe it in a browser. Fix:
  1. Check the network tab on prod.
  2. Set `walletConnectParameters: { telemetryEnabled: false }` in `services/web3/wagmiConnectors.tsx:31-43`. It needs a type cast.
  3. Name Reown in the policy.
- **Formo:** ask Formo what it still holds from before 2026-09-14, request deletion, and record the request.

**Privacy-policy changes** (`app/privacy/page.tsx`; draft text in Appendix C)
1. Resolve the contradiction between legitimate interest (`:94-101`) and consent (`:109-113`). Analytics moves to legitimate interest, and consent is kept for Tier B.
2. Add an "Analytics" section with a separate, visually distinct right-to-object sentence (Art. 21(4)).
3. Add a table of browser storage: `kairos_referral_id`, `kairos:terms*`, `kairos:earlyAccess*`, the wagmi and RainbowKit keys, the `isDev` cookie, the session ID and the opt-out flag.
4. Name the recipients: AWS Amplify, ipinfo, TRM Labs, WalletConnect/Reown, Cloudflare Turnstile and PostHog.
5. Set retention per data category, replacing `:253-260`.
6. Update transfers (`:237-251`):
   - DPF with SCCs as a fallback. The DPF is under review after *Trump v. Slaughter* ([Hunton](https://www.hunton.com/privacy-and-cybersecurity-law-blog/edpb-calls-for-review-of-eu-u-s-data-privacy-framework-after-u-s-supreme-court-decision-on-ftc-independence)).
   - Note that the collector (Amplify) and MySQL run in the US, while PostHog is in the EU.
7. Fix "app.kairosswap.com" (`:19`) and update the date (`:14`).
8. Show a one-time "Updated Privacy Policy" notice. No re-signing is needed.

**Paperwork (Phase 0, founder and counsel)**
- An Art. 30 record of processing.
- A legitimate-interest assessment for Tier A.
- The PostHog DPA and a review of its sub-processors. Whether PostHog is DPF-certified is not verified.
- EU and UK **Art. 27 representatives.** Continuous analytics is arguably not "occasional" processing, so counsel should decide whether this blocks go-live (Decision 6).
- A DPIA only if Tier B or wallet-level attribution goes ahead.

**Retention**

| Data | Retention |
|---|---|
| PostHog events | 13 months or less. Set in the project if the plan allows; otherwise scheduled deletion (not verified). |
| Session ID (sessionStorage) | Tab lifetime; rotates after 30 minutes idle or 24 hours |
| Opt-out and DE consent choice | Until the visitor clears it |
| `term_preferences`, `desired_markets` | Rows deleted 13 months after `last_seen_at` |
| Amplify and CloudWatch logs | 30 days or less (current setting not verified) |
| Aggregates (D5-lite, weekly report) | No limit (not personal data) |

**Session replay:** none. If Tier B ever adds it, it would be consent-only and fully masked, never run on connect, sign, order, portfolio or contact screens, and follow the CNIL draft ([PDF](https://www.cnil.fr/sites/default/files/2026-02/recommendation_draft_session_replay.pdf)).

**Go-live gate:** no events from any host with real visitors, meaning prod **and** beta (beta is linked from `LandingFooterCTA.tsx`), until the policy is published. Password-protected dev may run earlier with its own PostHog project.

---

## 6. Dashboards and decision rules

**Day-1 production check.**
- App routes on kairosswap.com only work when `NEXT_PUBLIC_PROTOCOL_LAUNCHED=true`. Otherwise they redirect to `/` (`middleware.ts:13-25`), and `LearnCta` renders nothing (`components/learn/LearnCta.tsx:15`).
- Founder decision 1 says `/borrow` is live, so confirm `PROTOCOL_LAUNCHED` and `FIXED_RATE_LOANS_ENABLED` in the Amplify `main` environment. This is a one-minute check and is still open in the plan at `tasks/plan-homepage-use-cases.md:550`.
- If launch is off, production funnels stop at the homepage, and the full funnels exist only on beta and dev. Neither has the early-access gate.

**D1 Use-case interest**
- **Primary:** hero-tile click share by use case, broken down by `hero_order` and `device`.
- **Secondary:** section click-through per `home:section_view`; hero text links (markets, earn); rates-board clicks.

**D2 Funnels (window = one session; all exclude `is_internal`; split by `host`)**

| Funnel | Steps |
|---|---|
| Fixed | `cta_click` (use_case=fixed) → `page_view /borrow` → `borrow:term_pick` → `flow:quote_view` (ok) → `tx:submit` (open_loan) → `tx:confirm` |
| Carry | `cta_click` (use_case=carry) → `page_view /carry` → `cta_click` (carry_lock_borrow) → `flow:quote_view` (flow=carry) → `tx:submit` → `tx:confirm`. Side exit: `carry_get_asset`. |
| Predict | `cta_click` (use_case=predict) → `page_view /predict` → `predict:direction_pick` → `flow:quote_view` → `tx:submit` (buy_swap) → `tx:confirm` |
| New-wallet gates | `wallet:connect_click` → `gate:early_access` (prod only) → `gate:terms` (signed) → `wallet:ready` (is_new_wallet). This is separate because returning wallets reconnect automatically and never click connect (`ScaffoldEthAppWithProviders.tsx:56`). |

A second set of funnels starts at the destination `page_view`, to cover direct traffic.

**D3 Drop-off diagnostics**
- `tx:fail` by `stage` × `reason` × `surface`
- `flow:quote_view` with `ok:false`, by reason
- approved but never submitted
- outcomes at the early-access and Terms gates
- `tx:safe_queued`
- mobile versus desktop step rates
- share of `wallet:ready` sessions with no use-case click, by device (sessions split by a mobile hand-off)

**D5-lite Data quality:** weekly client `tx:confirm` by action versus indexer counts by class (§4), plus the `geo:unresolved` rate.

**Demand (existing data, SQL):** `term_preferences` by term and asset; `desired_markets` by protocol and asset.

**Weekly report:**
- A PostHog dashboard subscription to Slack every Monday. The free plan allows 5 subscriptions ([subscriptions.mdx](https://github.com/PostHog/posthog.com/blob/master/contents/docs/product-analytics/subscriptions.mdx)).
- Aggregates only. Counts are labelled **"sessions"**, not "visitors".
- Owner: the founder.

**Decision rules (agreed before the data arrives)**
1. **Homepage order.** Reorder only if a tile leads on share across the rotated orders, on both desktop and mobile, and only after enough clicks (two-sided α=0.05, 80% power; my arithmetic):
   - about 250 tile clicks to detect a 15-point lead (45/30/25);
   - about 1,200 to detect a 7-point lead (40/33/27).
2. **Next investment.** Rank use cases by `tx:confirm` per tile click. If any use case has fewer than about 30 confirms, rank by successful `quote_view` per tile click instead.
3. **What to fix first.** The largest step-to-step loss. If early-access cancellations dominate for new wallets, the decision is about the gate (keep it, prefill codes, or turn it into a waitlist), not about page UX.
4. **How far to trust the numbers.** If D5-lite shows the client captures less than 50% of the indexer count for a class, treat that use case's bottom-of-funnel numbers as directional only.

**Readout on day 14 after production go-live:**
- Apply the rules above.
- Use the measured volume to decide whether the planned hero Option B test (`tasks/plan-homepage-use-cases.md:518`) can finish within about 4 weeks. Option B needs about 1,700 page views per arm to detect a click-through change from 20% to 24%, and about 6,500 per arm for 20% to 22%.
- Under Tier A, assignment is per page view (as in the rotation, below), not sticky.

**Baseline:** the retroactive onchain baseline (§4). The first 14 days on the new homepage become the offchain baseline for later changes. There is no measurement on the old homepage, because founder decision 5 puts analytics after the homepage work.

**Optional hero-order rotation (Decision 3, about 0.5 day):**
- An inline `<head>` script sets `data-hero-order` to one of three rotations of the tile order (F-C-P, C-P-F, P-F-C) on each page load.
- CSS `order` on `.landing-doors__item` (`components/landing/LandingHero.tsx:74-76`; `styles/globals.landing.css:241`) reorders the tiles.
- Nothing is stored, nothing flickers, and React doesn't change. `'unsafe-inline'` is already allowed (`next.config.ts:84`).
- Check with a keyboard: the visual order will differ from the DOM order (WCAG 2.4.3).

---

## 7. Rollout

| Phase | Scope | Main files | Effort | Done when |
|---|---|---|---|---|
| **0. Decide and disclose** (runs alongside the build) | Day-1 checks: Amplify flags and the indexer baseline. One-page Tier A spec to counsel. PostHog EU projects (dev, prod) and DPA. Policy update, storage table, recipients. Formo deletion request. Art. 30 record and LIA. Art. 27 decision. | `app/privacy/page.tsx` | About 0.5 engineering day; counsel time not estimated | Policy published; DPA signed; counsel has signed off |
| **Spike** (dev) | Do personless events aggregate per `distinct_id` in funnels? Does `$geoip_country_code` hold with GeoIP off? Does a keepalive fetch pass Amplify basic auth? Does Amplify forward `cloudfront-viewer-country` to compute (if so, enforce geo in the collector instead of the client buffer)? Do `$pageview`-named events fill PostHog's Web Analytics (if so, rename `page_view`)? | — | 0.5 | Findings recorded; design adjusted |
| **1. Build** (one PR off `dev`, after the homepage PR merges) | Tracker (2 days); collector (1); homepage and `/learn` listener, attributes and section observer (0.5–1); picks and quotes (0.5–1); gates and `wallet:ready` (0.5); transaction plumbing including preflight and `/borrow` stages (1.5–2); Privacy choices ×4, DE prompt, gating of the existing tables, WalletConnect telemetry off, MySQL retention job (1–1.5); `test:analytics` and ad-block check (0.5); dashboards and Slack (0.5) | **New:** `utils/analytics/{track,events,uuidv7}.ts`, `app/api/kx/route.ts`, `components/analytics/SectionViews.tsx`. **Repurpose:** `components/AnalyticsProvider.tsx` as the tracker, mounted inside `ScaffoldEthAppWithProviders.tsx:55-62`. **Remove:** the Formo notes at `app/layout.tsx:4-5,102` and `next.config.ts:18,51`, and the stale `https://ipinfo.io` (`:25`). **Modify:** the files cited in §3. **Add:** `POSTHOG_PROJECT_KEY` to `amplify.yml:42-52` and `.env.example`. | **About 8.5–10.5** | See the dev checklist below the table |
| **Go-live** | Prod and beta after Phase 0 | — | — | 14 days of data, then the readout |
| **Later** | Aggregate channel attribution (§4a, about 2 days); Tier B; hero Option B test; `FixedRateLoanOpened` indexing; `/learn` reading and nav clicks if a decision comes to depend on them | — | — | When paid acquisition starts, or when D2 points somewhere deeper |

**Phase 1 is done on dev when all of these hold:**
- Events arrive in PostHog with no `$ip`, no address, no hash and no query string.
- Opt-out, GPC, Germany without consent, and restricted geo all send nothing.
- The collector works with uBlock Origin; Brave sends nothing (by design, because of GPC).
- It has been tested from a non-US vantage point, or with `NEXT_PUBLIC_ALLOW_GEO_BYPASS`.
- Each D2 funnel completes end to end, including one Safe transaction.
- `pnpm next:check-types`, `next:lint` and `test:analytics` pass.

**Testing:**
- `packages/nextjs` already runs `tsx` unit tests (`package.json:13-21`). Add a `test:analytics` script covering the allowlist and value validator, reason mapping, UUIDv7 and path templates.
- Keep the ad-block filter-list check as a pre-ship step. Brave's own lists and AdGuard's full build were not tested.

---

## 8. Costs

| Item | Monthly | Notes |
|---|---|---|
| PostHog Cloud EU | **$0** | 1M events a month free ([start-here.mdx](https://github.com/PostHog/posthog.com/blob/master/contents/docs/product-analytics/start-here.mdx)). Billing limit set to $0. Expected volume is 50k–1M events, which is an assumption. Pricing was read from PostHog's docs repo, not the live page. |
| Amplify compute for the collector | A few dollars | About 3–5 requests per session after batching. Not priced live. |
| Engineering | — | About **9–11 days** in total (Phase 0 engineering, spike, and Phase 1). Optional rotation: +0.5. |
| Counsel; EU/UK representatives | Needs quotes | Not estimated |
| *For comparison:* B / C / Formo | $0 / about $15–40 plus ops / reportedly $199 | C is an estimate from memory; Formo's price comes from search excerpts. Neither verified. |

---

## Decisions needed

1. **Scope.** Phase 1 answers "which use case" and "where they drop off" (about 9–11 days, $0). Channel and wallet attribution are deferred until paid acquisition starts.
   **Recommended default:** approve.
2. **Privacy posture to send to counsel on day 1.** Legitimate interest; no banner outside Germany and a consent prompt in Germany; a session ID scoped to the tab in sessionStorage; GPC honoured, which means Brave users are not counted; opt-out in four places; existing wallet-keyed tables brought under the same opt-out.
   **Recommended default:** approve as written. If counsel rejects sessionStorage, fall back to memory only. If counsel names more countries, extend the consent list.
3. **Rotating the hero tile order.** Without rotation, a Fixed win, which is the likeliest outcome, can't be separated from Fixed always being first.
   **Recommended default:** rotate per page load until about 250 tile clicks or 4 weeks, then lock in the winning order. The alternative is to keep Fixed first and accept the confound.
4. **Vendor.** PostHog Cloud EU (a US parent company, EU hosting, DPF under review) or self-hosted Umami.
   **Recommended default:** PostHog EU with SCCs as a fallback. The collector makes a later switch a one-adapter change.
5. **Go-live if counsel hasn't answered by about day 10.**
   **Recommended default:** run on dev only, with no prod or beta events until the policy is published. The alternative is to ship with the policy update and accept the risk.
6. **Compliance prerequisites that cost money.** EU/UK Art. 27 representatives, the Art. 30 record and LIA, the PostHog DPA, the Formo deletion request, and WalletConnect telemetry off.
   **Recommended default:** do all of them in Phase 0, and treat the representatives as a go-live blocker unless counsel says they aren't required.

---

## Appendix A: not verified live

- **PostHog:** whether funnels work on personless events; whether `$geoip_country_code` survives with GeoIP off; what happens above 1M events; retention settings on the free plan; DPF status. All read from PostHog's GitHub docs, because posthog.com was blocked.
- **Amplify:** the values of `PROTOCOL_LAUNCHED`, `FIXED_RATE_LOANS_ENABLED` and `VPN_DETECTION_ENABLED`; whether access logs are on and their retention; whether `cloudfront-viewer-country` reaches compute; whether a keepalive fetch passes dev basic auth; pricing.
- **Traffic and indexer volumes:** `idx.kairosswap.com` was blocked by the sandbox proxy. There is no offchain data after 2026-09-14.
- **Browser behaviour:** that Brave and DuckDuckGo send GPC by default (from memory); how often iOS discards tabs during wallet switches; what WalletConnect `INIT` sends in a real browser (read from the bundle only).
- **Ad-block lists:** Brave's own lists and AdGuard's full compiled list.
- **Legal sources:** the primary texts from the ICO, CNIL, EDPB and DSK (summaries only); the CNIL 2026 self-assessment criteria; whether the CNIL replay recommendation is final; the Council text of the Digital Omnibus.
- **Formo:** whether pre-September data still exists.
- **Sample sizes:** my own arithmetic under the stated assumptions.

## Appendix B: review points rejected or changed (one line each)

All other review findings were applied.

- **Engineering: "ship a baseline PR before the homepage merges".** Rejected. Founder decision 5 puts analytics last, and the onchain baseline covers before and after.
- **Engineering: section views only for 4 sections.** Changed. All 8 are kept because they replace `page_leave` as the scroll-depth measure; cut to 4 only if volume nears 800k.
- **Engineering: "require the same session to have sent `tx:submit`" for conversion claims.** Dropped. The later aggregate resolver carries no session ID by design; a unique key plus a 15-minute window replace it.
- **Engineering: 16–19 days.** Applies to the draft's full scope. The reduced Phase 1 with every engineering fix is 9–11 days.
- **Product: about 5 days.** Too low once UUIDv7, preflight and pass-through plumbing, bot handling, opt-out UI, the DE prompt and tests are included.
- **Product: "no storage in Phase 1".** Overridden for same-tab reloads (sessionStorage, engineering A2). Product's point about cross-app hand-offs still holds, so mobile numbers are reported as directional.
- **Product: `notional_bucket` and `term_days` on `quote_view` and transaction events.** Amounts dropped from PostHog entirely, per privacy H1. `term_days` kept only on `borrow:term_pick`.
- **Product: separate `carry:lock_borrow_click` and `carry:outbound_click` events.** Folded into `cta_click` placements: same data, one listener.
- **Privacy H2: aggregate attribution (3a) now.** Deferred. The founder didn't ask about channels, and D5-lite answers data quality without transaction hashes.
- **Privacy H4 wording "stores nothing on your device except your opt-out choice".** Changed to disclose the tab-scoped session ID.
- **Draft: send events as `$pageview` so Web Analytics works.** Use plain `page_view`; rename only if the spike shows it works (product finding 12).
- **Draft: `nav:click` and the CTA-fallback metric.** Cut. They measure decisions already made, and the fallback is fixed per build.

## Appendix C: draft policy text for counsel (`app/privacy/page.tsx`)

**Replace `:109-113` with:**
> "With your consent, we may (i) use persistent identifiers or link your Wallet to your use of the Sites for analytics across visits, (ii) record sessions, and (iii) if you have opted into marketing, use your data for marketing purposes. You can withdraw consent at any time under 'Privacy choices'."

**New "Analytics" section after `:101`:**
> "We measure how the Sites are used in order to improve them, in our legitimate interests. Our analytics keeps a random identifier in your browser tab only while the tab is open (it resets after 30 minutes of inactivity), plus your opt-out choice if you make one. It does not record your IP address and does not send your Wallet address, transaction hashes or IP address to our analytics provider (PostHog, hosted in the EU, acting as our processor). Analytics events are pseudonymous. We reuse only the country already determined for access control. We compare the transactions our pages report with public on-chain totals in aggregate only. When you choose a loan term on the borrow page, we record which term you wanted; when you connect a Wallet on the fix-rate page, we record which of your existing positions on other protocols we cannot yet serve (protocol, asset, side and approximate size, linked to your Wallet) so we can decide which markets to add. These records follow the same opt-out. Raw analytics events are kept for up to 13 months. In Germany we ask before measuring."
>
> **"You have the right to object at any time: use 'Privacy choices' in the footer or menu, or turn on Global Privacy Control."**

## Appendix D: found while writing (not analytics)

- **"Fixed" is still in the menus.** The mobile tab bar has a primary "Fixed" tab pointing to `/fix-rate` (`components/MobileTabBar.tsx:54-59`), and the footer's Borrowing column lists "Fixed Rates" (`components/Header.tsx:31`). Founder decision 4 says Fixed Rates stays off the menu.
- **Stale task lists.** `tasks/todo.md` (Phase 0: "Add 'Fixed Rates' to the desktop nav") and `tasks/plan-homepage-use-cases.md:436-441` contradict decision 4. `tasks/plan-homepage-use-cases.md:485` still names `app/api/events/route.ts` and a baseline on the old homepage.

---

## Sources

**PostHog (GitHub mirror of the docs):**
- https://github.com/PostHog/posthog.com/blob/master/contents/docs/data/sessions.mdx
- https://github.com/PostHog/posthog.com/blob/master/contents/docs/product-analytics/_snippets/how-to-capture-anonymous-backend-and-api.mdx
- https://github.com/PostHog/posthog.com/blob/master/contents/tutorials/web-redact-properties.md
- https://github.com/PostHog/posthog.com/blob/master/contents/docs/web-analytics/bot-detection.mdx
- https://github.com/PostHog/posthog.com/blob/master/contents/docs/product-analytics/subscriptions.mdx
- https://github.com/PostHog/posthog.com/blob/master/contents/docs/product-analytics/start-here.mdx
- https://raw.githubusercontent.com/PostHog/posthog.com/master/contents/docs/advanced/proxy/nextjs.mdx

**Alternatives and ad blocking:**
- https://docs.umami.is/docs/bypass-ad-blockers
- https://github.com/umami-software/umami/releases
- https://brave.com/privacy-updates/6-cname-trickery/

**Regulatory guidance:**
- https://edpb.europa.eu/system/files/2024-10/edpb_guidelines_202302_technical_scope_art_53_eprivacydirective_v2_en_0.pdf
- https://www.edpb.europa.eu/system/files/2026-07/edpb_guidelines_202502_blockchain_v2_en.pdf
- https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/guidance-on-the-use-of-storage-and-access-technologies/what-are-the-exceptions/
- https://datenschutzkonferenz-online.de/media/oh/OH_Digitale_Dienste.pdf
- https://matomo.org/blog/2026/01/privacy-regulations-changes-2026-analytics/
- https://www.cnil.fr/sites/default/files/2026-02/recommendation_draft_session_replay.pdf

**Legislation and data transfers:**
- https://acompli.ie/news/digital-omnibus-gdpr-cookies-status-september-2026/
- https://www.hunton.com/privacy-and-cybersecurity-law-blog/edpb-calls-for-review-of-eu-u-s-data-privacy-framework-after-u-s-supreme-court-decision-on-ftc-independence

**Replay masking failures:**
- https://blog.citp.princeton.edu/?p=13616

**Filter lists checked:** EasyPrivacy (general, specific, trackingservers, allowlist), uBO `privacy.txt`, AdGuard Spyware `general_url` and EasyList `general_block`, all fetched from GitHub on 2026-10-02.