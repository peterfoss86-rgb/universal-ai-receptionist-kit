# Buyer Setup Guide — Universal AI Receptionist Kit (UK)

This guide walks you through setting up your own **buyer-owned AI Receptionist** in plain UK English. You own your Twilio account, your phone number, your call logs, and your calendar—with **no monthly SaaS lock-in**.

---

## Step 1: Choose Your Industry Pack & Edit Your Company Config

1. Open `config/firm-config.json` (for UK plumbing, heating & gas) or `config/cleaning-company-example.json` (for any other UK service business, such as a cleaning company, builder, salon, clinic, or consultancy).
2. Set `"industryPack"` to either:
   - `"hvac-uk"` — includes UK Gas Safe (`0800 111 999`, NI `0800 002 001`, `999`), electrical `105`, Floodline `0345 988 1188`, and no-DIY-gas guardrails.
   - `"general-business"` — universal setup for any company (keeps universal `999` life-safety and payment-card refusal always on).
3. Update your company details:
   - `companyName`, `ownerName`, `ownerMobile` (in `+44...` E.164 format)
   - `services` with your exact fixed prices in **GBP (£)** (the AI will never invent prices outside this list)
   - `businessHours` (in `Europe/London`) and `overflowRingSeconds` (default `15`)
   - `postcodeRouting.enabled`: set `true` to enforce UK Core / Extended (with £ travel supplement) / Out-of-Area rules, or `false` if your business does not restrict by postcode.
   - `spendCap.monthlyLimitGbp`: set your monthly safety ceiling in £ (warning fires at 80%; at 100% the system switches safely to missed-call SMS failover).

---

## Step 2: Configure Environment Variables

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

Fill in:
- `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` from your own Twilio UK console.
- `COMPANY_CONFIG_PATH` pointing to your JSON config file.
- `DRY_RUN=false` only when you are ready to go live on Twilio (keep `DRY_RUN=true` during offline tests).
- Optional: `GOOGLE_CALENDAR_ACCESS_TOKEN` or `OUTLOOK_GRAPH_ACCESS_TOKEN`, plus `SERVICEM8_API_KEY` / `JOBBER_ACCESS_TOKEN` (for Tradify, set `fsm.provider` to `"tradify"` and enter your `emailToEnquiryAddress`—Tradify has no public API, so the kit uses Google/Outlook calendar sync + structured email-to-enquiry).

---

## Step 3: Run Local Automated Checks First

Before connecting any live UK phone number, verify everything locally:

```bash
npm run typecheck
npm test
```

Start the server locally:

```bash
npm start
```

Open `http://localhost:3080/dashboard` to view live calls, add a new client in about a minute, switch the demo number, block spam numbers, copy the owner call summary, check the monthly ROI card, and follow the under-10-minute in-shop walkthrough.

---

## Step 4: Connect a Dedicated Test UK Twilio Number (Never Touch Your Live Number First)

1. In your Twilio UK console, buy a **separate dedicated UK test number** (e.g. a UK mobile `+44 7...` at roughly £1.50–£1.90/month) so your main business number stays completely untouched during testing.
2. Host this server on a public HTTPS URL (e.g. Railway, Render, Fly.io, or your own UK VPS with TLS) and set `publicBaseUrl` in your config to that HTTPS URL.
3. In Twilio Console -> Phone Numbers -> Manage -> Active Numbers -> select your **test number**:
   - **A call comes in (Webhook, HTTP POST):** `https://YOUR-DOMAIN/twilio/voice/incoming`
   - **Primary handler fails (Webhook, HTTP POST):** `https://YOUR-DOMAIN/twilio/voice/failover`
   - **Call status changes (HTTP POST):** `https://YOUR-DOMAIN/twilio/voice/status`
   - **A message comes in (Webhook, HTTP POST):** `https://YOUR-DOMAIN/twilio/sms/incoming` *(enables `ON`, `OFF`, `AI ON 1H`, `BUSY 2H` SMS overrides from your mobile)*
4. Place live test calls to your dedicated test number to verify UK voice naturalness, turn latency, barge-in, safety redirects, calendar booking, and SMS failover before pointing your main number or conditional call forwarding at it.

---

## Step 5: UK GDPR, PECR & Compliance Checklist

- **Upfront Disclosure:** The default greeting states it is an AI receptionist and that the call is recorded within the first 6 seconds. Keep this disclosure intact.
- **No Card Numbers Over Voice:** Built-in PCI guard refuses payment card numbers on every call.
- **Retention & SARs:** Call audio & transcripts auto-purge after **90 days** via `POST /api/retention/purge` (schedule daily via cron). Use `GET /api/sar/+44...` and `DELETE /api/sar/+44...` to fulfil Subject Access Requests or erasure requests.
- **ICO Registration:** As the business owner, you are the Data Controller—ensure your company holds a UK ICO data protection registration if required.
- **PECR:** Booking confirmations, photo-upload links, and missed-call replies sent in direct response to an inbound call are transactional service messages (marketing broadcasts remain off by default).
