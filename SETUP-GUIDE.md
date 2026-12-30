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
- Optional calendar Connect buttons: `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` and `MICROSOFT_OAUTH_CLIENT_ID` / `MICROSOFT_OAUTH_CLIENT_SECRET`. Add these redirect URIs in the Google and Microsoft app settings: `https://YOUR-DOMAIN/oauth/google/callback` and `https://YOUR-DOMAIN/oauth/microsoft/callback`. If the keys are missing, the dashboard Connect button explains what is needed and the built-in diary is used.
- Optional Powered Now: `POWEREDNOW_API_KEY`, or paste a per-client key on the client edit form. Until a key is supplied, Powered Now stays in dry-run and only logs the job card.
- Optional on Render: `REDIS_URL` set to your Key Value **internal** connection string (see Step 4b). Leave it blank for local JSON file storage.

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

### What you can switch on per client

Every extra is optional on the client edit form. Until you add the matching account keys, the kit logs what it would do and keeps the normal call flow:

- Connect Google Calendar or Outlook, or keep the built-in diary
- WhatsApp summaries and confirmations, with SMS fallback
- Call recording with a spoken consent line (off by default) and a 90-day tidy-up
- Reply in Welsh, Polish, Romanian, Spanish, Punjabi, Urdu or French when you allow those languages
- FAQ / knowledge box, custom script, and lead questions
- After-hours or holiday message, missed-call text-back, voicemail fallback
- Deposit / payment link text, review-request button, callback queue
- Job webhook for Zapier, plus ServiceM8, Jobber and Powered Now in dry-run
- Searchable call log with transcripts, recording play links, and CSV export
- Cancel a booking by texting CANCEL, or move it with RESCHEDULE Tuesday 10am
- Staff diaries, entered one person per line on the client form
- A Go live checklist on each client card, with tap-to-dial UK forwarding codes and a setup link you can text to the owner
- A tap-through **New client** wizard: name and type, hours, services, mobiles, greeting, then a draft go-live screen. Only **Go live** switches the client on
- **Invite customer to set up**: send a private link so the owner can fill in their own details. It stays **Awaiting your review** until you go live

Zapier: turn on the job webhook, paste your Catch Hook URL, and map the JSON fields (`event`, `callerName`, `callerPhone`, `serviceRequested`, `bookingId`, `booked`).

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

## Step 4b: Keep Client Data Across Render Deploys (Key Value / Redis)

Render web services have an **ephemeral filesystem**. If the live service stores everything in `STORE_FILE_PATH=/tmp/receptionist-store.json`, every deploy, restart, or free-plan spin-down wipes client profiles, the demo-client selection, call history, bookings, and ROI history.

Leave `REDIS_URL` unset for local development and tests—the kit keeps using the JSON file store. On Render, attach a Redis-compatible **Key Value** instance so the snapshot survives web-service deploys:

1. Open the [Render Dashboard](https://dashboard.render.com) and click **New > Key Value** (or go to [dashboard.render.com/new/redis](https://dashboard.render.com/new/redis)).
2. Give it a name such as `receptionist-store`.
3. Choose the **same region** as the receptionist web service. Internal connections only work when both are in the same workspace and region.
4. Set **Maxmemory Policy** to `noeviction` so client records are never dropped to free memory.
5. Choose the **Free** compute plan if you want to start without cost, then click **Create Key Value**. Wait until the instance status is **Available**.
6. Open the Key Value instance, click **Connect**, and copy the **Internal** URL (it looks like `redis://red-xxxxxxxxxxxxxxxxxxxx:6379`). Do **not** use the external URL from the web service.
7. Open the receptionist **web service** → **Environment**, add:
   - Key: `REDIS_URL`
   - Value: the internal connection string from step 6  
   (`KEY_VALUE_URL` is accepted as an alias if `REDIS_URL` is unset.)
8. Save and redeploy the web service.
9. Open `https://YOUR-SERVICE.onrender.com/health` and confirm `"storage":"redis"`. `"storage":"file"` means Redis was not configured or was unreachable at startup, so the kit fell back to the JSON file.

On first boot, if Redis is empty and the JSON file still has data, the kit copies that snapshot into Redis under the key `uark:store:v1`. After that, every client, call, booking, and spend change is written through to Redis, and the process flushes again on shutdown.

**Free Key Value limits:** a free instance keeps data while the **web service** deploys or spins down, which is the failure that currently wipes `/tmp`. Free Key Value is in-memory only, so data is lost if the **Key Value instance itself** restarts, undergoes maintenance, or is upgraded. A workspace can have only one free Key Value instance. For disk-backed persistence across Key Value restarts, upgrade that instance to a paid plan and keep **Journal + Snapshot** enabled.

---

## Step 5: UK GDPR, PECR & Compliance Checklist

- **Upfront Disclosure:** New clients from the industry presets open with the company name and do not announce AI or recording. If recording is switched on, the consent line is added automatically. If a caller asks, the receptionist answers honestly that it is a virtual assistant.
- **No Card Numbers Over Voice:** Built-in PCI guard refuses payment card numbers on every call.
- **Retention & SARs:** Call audio & transcripts auto-purge after **90 days** via `POST /api/retention/purge` (schedule daily via cron). Use `GET /api/sar/+44...` and `DELETE /api/sar/+44...` to fulfil Subject Access Requests or erasure requests.
- **ICO Registration:** As the business owner, you are the Data Controller—ensure your company holds a UK ICO data protection registration if required.
- **PECR:** Booking confirmations, photo-upload links, and missed-call replies sent in direct response to an inbound call are transactional service messages (marketing broadcasts remain off by default).
