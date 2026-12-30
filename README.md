# Universal AI Receptionist Kit (Option A2 — Twilio ConversationRelay)

A **100% buyer-owned, industry-agnostic UK AI Receptionist** built on **Twilio ConversationRelay + Node.js / TypeScript**. Designed to bolt straight onto any UK company's Twilio account with **zero monthly SaaS lock-in**, pluggable industry packs, deterministic UK safety guardrails, 2-way calendar booking, instant SMS follow-up, and automatic missed-call SMS failover.

## Pluggable Industry Packs (`config/packs/`)

The core telephony, WebSocket, routing, calendar, SMS, compliance, and dashboard engine is **100% industry-agnostic**. Switch industries simply by selecting a pack in your company config JSON:

- **`hvac-uk.json`** — UK Heating, Plumbing & Gas (HVAC ResponseOps): deterministic Gas Safe / **0800 111 999** (NI **0800 002 001**; **999** for symptoms/danger), electrical **105**, **Floodline 0345 988 1188**, zero DIY gas advice, UK phonetic postcode zones, boiler photo-upload SMS link, and ServiceM8 / Jobber / Tradify adapters.
- **`general-business.json`** — Universal template for **any company** (cleaning company, builder, salon, clinic, consultant, trades, or local service business): customisable services, intake fields, optional postcode routing, universal 999 life-safety + PCI card refusal, calendar booking, and universal JSON webhook.

Sample company configs included:
- `config/firm-config.json` (fictional UK plumbing & heating firm using `hvac-uk`)
- `config/cleaning-company-example.json` (fictional UK cleaning company using `general-business`)

## Key Capabilities

- **Twilio ConversationRelay (`POST /twilio/voice/incoming`, `WS /conversation-relay`):** ElevenLabs UK voice, Deepgram Nova-3 transcription, custom UK pronunciation hints, barge-in interruption handling, DTMF, and upfront <6s UK GDPR/AI/recording disclosure.
- **Deterministic Zero-LLM-Bypass Safety Triage (`src/triage/safetyTriage.ts`):** Runs before any LLM or booking logic; enforces active pack emergency redirects, universal 999 life-safety fallback, and universal PCI-DSS payment card refusal.
- **UK Postcode & Service Area Router (`src/routing/postcodeRouter.ts`):** Optional per company; normalises spoken and NATO phonetic UK postcodes (e.g. *"Tango Quebec 1, 4 Alpha Echo"* -> `TQ1 4AE`), classifies Core / Extended (with GBP surcharge disclosure) / Out-of-Area.
- **Call Modes & Warm Transfer (`src/routing/callModes.ts`):** Business-hours 15s overflow with press-1 call screening (blocks personal voicemail), Out-of-hours quiet routine booking, "On the Tools" SMS overrides (`ON`, `OFF`, `AI ON 1H`, `BUSY 2H`), VIP cold transfer, and warm transfer whisper brief.
- **Calendar, FSM & Instant SMS (`src/integrations/`):** Google Calendar, Microsoft Outlook, ServiceM8 REST, Jobber GraphQL, Tradify honest email-to-enquiry + calendar sync, Universal Webhook, instant caller SMS + photo-upload link, owner job card, and 2-hour repeat-SMS guard.
- **Automatic Turnkey Failover & UK GDPR Dashboard (`src/dashboard/`):** If ConversationRelay times out/errors or the monthly GBP spend cap is reached, Twilio falls back automatically to the missed-call SMS text-back. Includes `GET /dashboard`, `GET /api/sar/:phone`, `DELETE /api/sar/:phone`, and 90-day auto-purge (`POST /api/retention/purge`).
- **Multi-client in-shop demo (`/dashboard` + `/api/clients`):** Add a shop in plain English with trade presets, choose Missed-Call Text-Back Kit or Managed AI Receptionist, switch the shared demo number to answer as that business, then assign a dedicated UK Twilio number when they sign up. Incoming calls route by `To`/`Called` number, then the active demo client, then the default `COMPANY_CONFIG_PATH` config. Text-back clients use the missed-call SMS flow; AI Receptionist clients use the live voice receptionist.
- **Optional per-client extras:** Google/Outlook calendar Connect, WhatsApp with SMS fallback, consented call recording, multilingual replies, FAQ box, after-hours message, payment-link SMS, review requests, callback queue, Zapier webhook, CSV export, and dry-run ServiceM8 / Jobber / Powered Now adapters.
- **No-code client onboarding:** `/dashboard` has a tap-through **New client** wizard. Finishing saves a **draft**. Only **Go live** marks the client live. Existing clients without `onboardingStatus` stay live. A draft with its own Twilio number does not take real calls as that business.
- **Customer self-setup:** Peter can create a single-business invite link from the dashboard or `POST /api/onboard/invites`. The customer uses `/self-setup/:token` with no admin access. Submitting flags **Awaiting your review**. Invites expire, can be revoked, and are rate-limited.

## Onboarding API (admin token)

Same auth as the other admin APIs: `Authorization: Bearer <ADMIN_API_TOKEN>` when that token is set.

### `POST /api/onboard`

Create or resume a draft. Send any of: `clientId`, `companyName`, `preset` / `industry`, `openingHours`, `services`, `ownerMobile` / `ownerPhone`, `transferNumber`, `ownerEmail`, `ringFirstSeconds` (default 20), `greeting` (must include the company name), optional `twilioNumber`.

Incomplete:

```json
{
  "ok": true,
  "complete": false,
  "status": "draft",
  "clientId": "client_…",
  "missing": [{ "field": "ownerMobile", "question": "What is the owner's UK mobile number? For example 07700 900123." }]
}
```

Complete (still draft until go-live):

```json
{
  "ok": true,
  "complete": true,
  "status": "draft",
  "clientId": "client_…",
  "missing": [],
  "needsOwnNumber": false,
  "forwarding": {
    "needsOwnNumber": false,
    "noAnswerCode": "**61*+447…**20#",
    "busyCode": "**67*+447…#",
    "unreachableCode": "**62*+447…#",
    "cancelCode": "##002#"
  },
  "setupLinkUrl": "https://…/setup/…",
  "testCall": { "number": "+447427135413", "displayNumber": "07427 135 413", "instructions": "…" }
}
```

`GET /api/onboard/:id` returns the same shape for resume.

Set `createSelfSetupInvite: true` to also receive `inviteUrl`.

### Go live / undo

`POST /api/clients/:id/go-live` body `{ "allowNoNumber": true }` only when the client has no dedicated number → `{ "ok": true, "status": "live", "clientId": "…", "client": { … } }`

If the client has no dedicated number and is not the active demo client, complete onboarding returns `needsOwnNumber: true` and empty forwarding codes.

`POST /api/clients/:id/undo-go-live` → `{ "ok": true, "status": "draft", "clientId": "…", "client": { … } }`

Existing clients with no `onboardingStatus` count as live. Undo only works after an explicit Go live.

### Self-setup invites

`POST /api/onboard/invites` body `{ "clientId"?, "phone"?, "email"?, "expiresInHours"? }` → `{ "ok": true, "clientId", "inviteId", "inviteUrl", "expiresAt", "status": "draft" }`

`POST /api/onboard/invites/:id/revoke` cancels the link.

Customer routes (no admin token): `GET /self-setup/:token`, `GET|POST /api/self-setup/:token`.
- **Spam guard, priority callers, owner summaries & monthly ROI:** Each client can keep a spam blocklist (`spamGuardEnabled` defaults on). Blocked numbers and PPI / solar / SEO sales calls are logged as `spam_blocked` or `Spam` without owner alerts or genuine-lead inflation. Frustrated or urgent callers get a red **Priority / Frustrated** badge, a plain-English `ownerSummarySms`, and a **Monthly ROI & Jobs Saved** card fed by `GET /api/clients/:id/roi`.

## Quick Start (Local & Automated Backtests)

```bash
npm install
npm run typecheck
npm test
npm start
```

See **`SETUP-GUIDE.md`** for the plain UK English buyer setup and live-testing walkthrough.
