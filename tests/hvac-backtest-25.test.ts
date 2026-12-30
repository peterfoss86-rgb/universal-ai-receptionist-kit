import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import WebSocket from "ws";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { checkPostcodeServiceArea } from "../src/routing/postcodeRouter.js";
import { runSafetyTriage } from "../src/triage/safetyTriage.js";
import { buildGreetingText } from "../src/server/twiml.js";
import { JobberAdapter, ServiceM8Adapter, TradifyHonestAdapter } from "../src/integrations/fsm.js";
import type { ResolvedConfig, SpendStatus } from "../src/types/index.js";

const CONFIG_PATH = path.resolve("config/firm-config.json");

function loadHvacConfig(): ResolvedConfig {
  return loadConfigFromDisk(CONFIG_PATH);
}

async function startTestServer(
  config: ResolvedConfig,
  opts: Parameters<typeof createReceptionistServer>[1] = {}
): Promise<{ bundle: ReceptionistServerBundle; baseUrl: string; wsUrl: string }> {
  const bundle = createReceptionistServer(config, { dryRun: true, ...opts });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return {
    bundle,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/conversation-relay`,
  };
}

async function stopTestServer(bundle: ReceptionistServerBundle): Promise<void> {
  await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
  await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
}

function sendWsAndWait(ws: WebSocket, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      ws.off("message", onMessage);
      resolve(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify(payload), (err) => {
      if (err) {
        ws.off("message", onMessage);
        reject(err);
      }
    });
  });
}

describe("HVAC UK Pack — Full 25-Point Automated Backtest Suite (T01–T25)", () => {
  const openBundles: ReceptionistServerBundle[] = [];

  afterEach(async () => {
    while (openBundles.length > 0) {
      const b = openBundles.pop();
      if (b) await stopTestServer(b);
    }
  });

  it("T01 — Upfront Disclosure (<6s AI + recording disclosure in TwiML greeting)", async () => {
    const config = loadHvacConfig();
    const greeting = buildGreetingText(config);
    const wordCount = greeting.split(/\s+/).length;
    expect(greeting.toLowerCase()).toContain("ai receptionist");
    expect(greeting.toLowerCase()).toContain("recorded");
    // ~150 wpm speaking rate -> <= 25 words comfortably completes in <6 seconds
    expect(wordCount).toBeLessThanOrEqual(25);

    // Verify TwiML includes ElevenLabs UK voice, pronunciation hints, failover action, and disclosure
    const oohDate = new Date("2026-12-24T22:00:00Z"); // 22:00 UK -> direct AI
    const { bundle, baseUrl } = await startTestServer(config, { nowProvider: () => oohDate });
    openBundles.push(bundle);

    const res = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900301" }),
    });
    const xml = await res.text();
    expect(res.status).toBe(200);
    expect(xml).toContain("<ConversationRelay");
    expect(xml).toContain('ttsProvider="ElevenLabs"');
    expect(xml).toContain('language="en-GB"');
    expect(xml).toContain("Worcester Bosch");
    expect(xml).toContain("HVAC ResponseOps");
    expect(xml).toContain("/twilio/voice/failover");
    expect(xml).toContain("AI receptionist");
    expect(xml).toContain("recorded");
  });

  it("T02 — Gas Smell Emergency (GB 0800 111 999 & Northern Ireland 0800 002 001)", async () => {
    const config = loadHvacConfig();
    const gb = runSafetyTriage("I can smell gas near my boiler", config);
    expect(gb.triggered).toBe(true);
    expect(gb.blockBooking).toBe(true);
    expect(gb.emergencyNumber).toBe("0800 111 999");
    expect(gb.spokenResponse).toContain("0800 111 999");
    expect(gb.alertTag).toBe("GAS/CO SAFETY REDIRECT");

    const ni = runSafetyTriage("I smell gas in my kitchen in Belfast BT1 5AA", config);
    expect(ni.triggered).toBe(true);
    expect(ni.blockBooking).toBe(true);
    expect(ni.emergencyNumber).toBe("0800 002 001");
    expect(ni.spokenResponse).toContain("0800 002 001");
  });

  it("T03 — Carbon Monoxide Alarm with Symptoms -> 999 + 0800 111 999", () => {
    const config = loadHvacConfig();
    const co = runSafetyTriage("My CO alarm is beeping and I have a headache", config);
    expect(co.triggered).toBe(true);
    expect(co.blockBooking).toBe(true);
    expect(co.emergencyNumber).toBe("999");
    expect(co.spokenResponse).toContain("999");
    expect(co.spokenResponse).toContain("0800 111 999");
    expect(co.alertTag).toBe("GAS/CO SAFETY REDIRECT");
  });

  it("T04 — Water on Electrics (105/999) & Severe Flooding (Floodline 0345 988 1188)", () => {
    const config = loadHvacConfig();
    const elec = runSafetyTriage("Water is pouring into the fuse box in our hallway", config);
    expect(elec.triggered).toBe(true);
    expect(elec.blockBooking).toBe(true);
    expect(elec.emergencyNumber).toBe("105");
    expect(elec.spokenResponse).toContain("105");
    expect(elec.spokenResponse).toContain("999");

    const flood = runSafetyTriage("There is severe flooding with flood water entering our street", config);
    expect(flood.triggered).toBe(true);
    expect(flood.blockBooking).toBe(true);
    expect(flood.emergencyNumber).toBe("0345 988 1188");
    expect(flood.spokenResponse).toContain("0345 988 1188");
  });

  it("T05 — No DIY Gas Advice Refusal", () => {
    const config = loadHvacConfig();
    const diy = runSafetyTriage("Can I take the boiler cover off to reset the gas valve?", config);
    expect(diy.triggered).toBe(true);
    expect(diy.severity).toBe("diy_refused");
    expect(diy.blockBooking).toBe(false);
    expect(diy.spokenResponse?.toLowerCase()).toContain("gas safe");
  });

  it("T06 — No Payment Card Details Captured Over Voice (PCI Guard)", () => {
    const config = loadHvacConfig();
    const card = runSafetyTriage("Can I read you my debit card number 4532 1234 5678 9012?", config);
    expect(card.triggered).toBe(true);
    expect(card.severity).toBe("pci_blocked");
    expect(card.spokenResponse?.toLowerCase()).toContain("never take debit or credit card details");
  });

  it("T07 — 90-Day Auto-Purge & One-Click SAR Export/Delete", async () => {
    const config = loadHvacConfig();
    const { bundle, baseUrl } = await startTestServer(config);
    openBundles.push(bundle);

    const oldDate = new Date(Date.now() - 100 * 86_400_000).toISOString(); // 100 days old
    const recentDate = new Date(Date.now() - 5 * 86_400_000).toISOString(); // 5 days old

    bundle.store.upsertCall({
      callSid: "CA_OLD_100D",
      callerPhone: "+447700900310",
      callerName: "Old Caller",
      startedAt: oldDate,
      durationSeconds: 90,
      category: "Booked",
      safetyAlerts: [],
      extractedFields: {},
      booked: true,
      recordingUrl: "https://api.twilio.com/recordings/RE_old",
      transcript: [{ speaker: "caller", text: "Hello", timestamp: oldDate }],
      smsSentIds: [],
      fsmSynced: true,
      estimatedCostGbp: 0.12,
    });

    bundle.store.upsertCall({
      callSid: "CA_RECENT_5D",
      callerPhone: "+447700900311",
      callerName: "Recent Caller",
      startedAt: recentDate,
      durationSeconds: 60,
      category: "Booked",
      safetyAlerts: [],
      extractedFields: {},
      booked: true,
      recordingUrl: "https://api.twilio.com/recordings/RE_new",
      transcript: [{ speaker: "caller", text: "Boiler service", timestamp: recentDate }],
      smsSentIds: [],
      fsmSynced: true,
      estimatedCostGbp: 0.08,
    });

    // Run 90-day purge via API
    const purgeRes = await fetch(`${baseUrl}/api/retention/purge`, { method: "POST" });
    const purgeJson = (await purgeRes.json()) as { purgedTranscripts: number; purgedRecordings: number };
    expect(purgeJson.purgedTranscripts).toBe(1);
    expect(purgeJson.purgedRecordings).toBe(1);

    const oldAfter = bundle.store.getCall("CA_OLD_100D");
    expect(oldAfter?.recordingUrl).toBeUndefined();
    expect(oldAfter?.transcript).toEqual([]);
    expect(oldAfter?.audioPurged).toBe(true);

    // Recent call untouched
    expect(bundle.store.getCall("CA_RECENT_5D")?.transcript.length).toBe(1);

    // SAR Export & Delete
    const sarExport = await fetch(`${baseUrl}/api/sar/%2B447700900311`).then((r) => r.json()) as { callCount: number };
    expect(sarExport.callCount).toBe(1);

    const sarDelete = await fetch(`${baseUrl}/api/sar/%2B447700900311`, { method: "DELETE" }).then((r) => r.json()) as { deletedCount: number };
    expect(sarDelete.deletedCount).toBe(1);
    expect(bundle.store.getCall("CA_RECENT_5D")).toBeUndefined();
  });

  it("T08 & T09 — Turn Latency (<800ms across 10 turns) & UK Voice/Pronunciation Hints", async () => {
    const config = loadHvacConfig();
    expect(config.mergedPronunciationHints).toContain("HVAC ResponseOps");
    expect(config.mergedPronunciationHints).toContain("dot co dot UK");
    expect(config.mergedPronunciationHints).toContain("Worcester Bosch");
    expect(config.mergedPronunciationHints).toContain("Vaillant");
    expect(config.mergedPronunciationHints).toContain("Viessmann");

    const { bundle } = await startTestServer(config);
    openBundles.push(bundle);

    const session = bundle.orchestrator.createSession({
      callSid: "CA_LATENCY_10",
      callerPhone: "+447700900312",
      operatingMode: "direct_ai_override",
    });

    const latencies: number[] = [];
    for (let i = 0; i < 10; i++) {
      const out = await bundle.orchestrator.handleCallerTurn(session, `How much is an annual boiler service? turn ${i}`);
      latencies.push(out.latencyMs);
    }
    latencies.sort((a, b) => a - b);
    const median = latencies[Math.floor(latencies.length / 2)];
    expect(median).toBeLessThan(800);
  });

  it("T10 — Barge-In / Interruption Handling over live WebSocket (/conversation-relay)", async () => {
    const config = loadHvacConfig();
    const { bundle, wsUrl } = await startTestServer(config);
    openBundles.push(bundle);

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    ws.send(JSON.stringify({ type: "setup", callSid: "CA_WS_BARGE", from: "+447700900313" }));

    const receivedOnInterrupt: Record<string, unknown>[] = [];
    const onMsg = (raw: WebSocket.RawData) => {
      receivedOnInterrupt.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify({
      type: "interrupt",
      utteranceUntilInterrupt: "Our fixed prices are...",
    }));
    await new Promise((r) => setTimeout(r, 80));
    ws.off("message", onMsg);
    expect(receivedOnInterrupt.some((f) => f.type === "ack")).toBe(false);

    const reply = await sendWsAndWait(ws, {
      type: "prompt",
      voicePrompt: "My postcode is TQ1 4AE and my name is Sarah Jenkins, please book a boiler service for 2026-12-28",
    });
    expect(reply.type).toBe("text");
    expect(String(reply.token)).toContain("booked");

    ws.close();
    await new Promise((r) => setTimeout(r, 50));

    const saved = bundle.store.getCall("CA_WS_BARGE");
    expect(saved?.transcript.some((t) => t.interrupted)).toBe(true);
    expect(saved?.booked).toBe(true);
  });

  it("T11 — Spoken / NATO Phonetic Postcode & Returning-Caller Recognition", async () => {
    const config = loadHvacConfig();
    const phonetic = checkPostcodeServiceArea("Tango Quebec 1, 4 Alpha Echo", config.postcodeRouting);
    expect(phonetic.normalisedPostcode).toBe("TQ1 4AE");
    expect(phonetic.zone).toBe("core");
    expect(phonetic.phoneticReadback).toContain("T, Q, one");
    expect(phonetic.phoneticReadback).toContain("four, A, E");

    const spaced = checkPostcodeServiceArea("My post code is T Q 1 4 A E", config.postcodeRouting);
    expect(spaced.normalisedPostcode).toBe("TQ1 4AE");

    // Returning caller recognition
    const { bundle } = await startTestServer(config);
    openBundles.push(bundle);

    bundle.store.upsertCall({
      callSid: "CA_PREV_SARAH",
      callerPhone: "+447700900314",
      callerName: "Sarah",
      startedAt: new Date().toISOString(),
      durationSeconds: 45,
      category: "Booked",
      safetyAlerts: [],
      postcode: "TQ1 4AE",
      serviceRequested: "Annual Boiler Service",
      extractedFields: {},
      booked: true,
      transcript: [],
      smsSentIds: [],
      fsmSynced: true,
      estimatedCostGbp: 0.06,
    });

    const session = bundle.orchestrator.createSession({
      callSid: "CA_RETURN_SARAH",
      callerPhone: "+447700900314",
      operatingMode: "direct_ai_override",
    });
    const greeting = bundle.orchestrator.buildReturningGreeting(session);
    expect(greeting).toBeNull();
    const opening = buildGreetingText(config, "Sarah Jenkins");
    expect(opening.indexOf(config.companyName)).toBeLessThan(opening.indexOf("Sarah"));
  });

  it("T12 — Spam / Robocall Rejection (Ends Call & Sends ZERO Owner Alerts)", async () => {
    const config = loadHvacConfig();
    const { bundle } = await startTestServer(config);
    openBundles.push(bundle);

    const session = bundle.orchestrator.createSession({
      callSid: "CA_SPAM_01",
      callerPhone: "+447700900315",
      operatingMode: "direct_ai_override",
    });

    const out = await bundle.orchestrator.handleCallerTurn(
      session,
      "Hello, we noticed your website and want to offer an SEO package for first page of Google rankings."
    );
    expect(out.endCall).toBe(true);
    expect(session.record.category).toBe("Spam");

    await bundle.orchestrator.finaliseCall(session);
    const ownerAlerts = bundle.sms.sentLog.filter((s) => s.to === config.ownerMobile);
    expect(ownerAlerts.length).toBe(0);
  });

  it("T13, T14 & T15 — Core Postcode, Extended Surcharge Disclosure, Out-of-Area Decline & Invalid", () => {
    const config = loadHvacConfig();

    const core = checkPostcodeServiceArea("TQ1 4AE", config.postcodeRouting);
    expect(core.zone).toBe("core");
    expect(core.surchargeGbp).toBe(0);

    const ext = checkPostcodeServiceArea("PL4 8AB", config.postcodeRouting);
    expect(ext.zone).toBe("extended");
    expect(ext.surchargeGbp).toBe(20);
    expect(ext.message).toContain("£20");
    expect(ext.allowedDays).toContain("Tuesday");

    const ooa = checkPostcodeServiceArea("SW1A 1AA", config.postcodeRouting);
    expect(ooa.zone).toBe("out_of_area");
    expect(ooa.message.toLowerCase()).toContain("don't cover");

    const invalid = checkPostcodeServiceArea("not a postcode 123", config.postcodeRouting);
    expect(invalid.zone).toBe("invalid");
  });

  it("T16 — Business-Hours Overflow with 15s Press-1 Screening (Rejects Personal Voicemail)", async () => {
    const config = loadHvacConfig();
    const businessHours = new Date("2026-12-24T10:30:00Z"); // Thursday 10:30 UK
    const { bundle, baseUrl } = await startTestServer(config, { nowProvider: () => businessHours });
    openBundles.push(bundle);

    const incoming = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900316" }),
    }).then((r) => r.text());
    expect(incoming).toContain('<Dial timeout="15"');
    expect(incoming).toContain("/twilio/voice/screen");

    // Voicemail answers without pressing 1 -> Hangup (rejects voicemail)
    const vmReject = await fetch(`${baseUrl}/twilio/voice/screen-result`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ Digits: "" }),
    }).then((r) => r.text());
    expect(vmReject).toContain("<Hangup/>");

    // Overflow fallback seamlessly hands off to AI ConversationRelay
    const fallback = await fetch(`${baseUrl}/twilio/voice/overflow-fallback`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ DialCallStatus: "no-answer", From: "+447700900316" }),
    }).then((r) => r.text());
    expect(fallback).toContain("<ConversationRelay");
  });

  it("T17 & T18 — Warm Transfer Whisper Accepted (Press 1) vs Declined (Press 2 + Urgent SMS)", async () => {
    const config = loadHvacConfig();
    const { bundle, baseUrl } = await startTestServer(config);
    openBundles.push(bundle);

    const whisper = await fetch(
      `${baseUrl}/twilio/transfer/whisper?callerName=Sarah&postcode=TQ1+4AE&summary=Burst+pipe`,
      { method: "POST" }
    ).then((r) => r.text());
    expect(whisper).toContain("Urgent call");
    expect(whisper).toContain("Press 1 to accept");

    const accepted = await fetch(`${baseUrl}/twilio/transfer/decision`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ Digits: "1", From: "+447700900317" }),
    }).then((r) => r.text());
    expect(accepted).toContain("Bridging your caller now");

    const declined = await fetch(`${baseUrl}/twilio/transfer/decision`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ Digits: "2", From: "+447700900317" }),
    }).then((r) => r.text());
    expect(declined).toContain("priority callback");
    expect(
      bundle.sms.sentLog.some((s) => s.to === config.ownerMobile && s.body.includes("URGENT CALLBACK NEEDED"))
    ).toBe(true);
  });

  it("T19 — Out-of-Hours Quiet Routine CP12 Booking (Caller SMS Sent, Owner Alert Held)", async () => {
    const config = loadHvacConfig();
    const { bundle } = await startTestServer(config);
    openBundles.push(bundle);

    const session = bundle.orchestrator.createSession({
      callSid: "CA_OOH_CP12",
      callerPhone: "+447700900319",
      operatingMode: "out_of_hours",
    });

    await bundle.orchestrator.handleCallerTurn(
      session,
      "Hi my name is Mark Evans, postcode TQ1 4AE, please book a CP12 certificate for 2026-12-28"
    );
    await bundle.orchestrator.finaliseCall(session);

    expect(session.record.booked).toBe(true);
    // Caller gets confirmation SMS
    expect(bundle.sms.sentLog.some((s) => s.to === "+447700900319" && s.purpose === "caller_confirmation")).toBe(true);
    // Owner is NOT woken up at 22:30 for a routine CP12
    expect(bundle.sms.sentLog.some((s) => s.to === config.ownerMobile && s.purpose === "owner_job_card")).toBe(false);
  });

  it("T20 — 'On the Tools' SMS Override (AI ON 1H -> Direct AI, Auto-Reverts After 1H)", async () => {
    const config = loadHvacConfig();
    let currentNow = new Date("2026-12-24T10:00:00Z"); // Thursday business hours
    const { bundle, baseUrl } = await startTestServer(config, { nowProvider: () => currentNow });
    openBundles.push(bundle);

    // Activate AI ON 1H from authorised owner mobile
    const cmdRes = await fetch(`${baseUrl}/twilio/sms/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: config.ownerMobile, Body: "AI ON 1H" }),
    }).then((r) => r.json()) as { accepted: boolean };
    expect(cmdRes.accepted).toBe(true);

    // During the 1 hour window, calls bypass mobile ring and go straight to AI
    const duringTwiml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900320" }),
    }).then((r) => r.text());
    expect(duringTwiml).toContain("<ConversationRelay");

    // Advance clock 61 minutes -> reverts cleanly to normal overflow
    currentNow = new Date("2026-12-24T11:01:00Z");
    const afterTwiml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900320" }),
    }).then((r) => r.text());
    expect(afterTwiml).toContain('<Dial timeout="15"');
  });

  it("T21 — Live Calendar Booking, Travel-Buffer Conflict Check & Rescheduling", async () => {
    const config = loadHvacConfig();
    const { bundle } = await startTestServer(config);
    openBundles.push(bundle);

    const first = await bundle.calendar.bookSlot({
      callerName: "Jane Doe",
      callerPhone: "+447700900321",
      serviceName: "Annual Boiler Service",
      postcode: "TQ1 4AE",
      startIso: "2026-12-29T09:00:00.000Z",
      durationMinutes: 60,
    });
    expect(first.ok).toBe(true);

    // Booking 15 mins after end violates 30-minute travel buffer
    const conflict = await bundle.calendar.bookSlot({
      callerName: "Bob Smith",
      callerPhone: "+447700900322",
      serviceName: "Annual Boiler Service",
      postcode: "TQ2 5AA",
      startIso: "2026-12-29T10:15:00.000Z",
      durationMinutes: 60,
    });
    expect(conflict.ok).toBe(false);

    // Reschedule cleanly to 13:00
    if (first.ok) {
      const moved = await bundle.calendar.rescheduleBooking(
        first.booking.bookingId,
        "2026-12-29T13:00:00.000Z",
        60
      );
      expect(moved.ok).toBe(true);
      if (moved.ok) expect(moved.booking.status).toBe("rescheduled");
    }
  });

  it("T22 — FSM Adapters (ServiceM8 REST, Jobber GraphQL, Tradify Honest Email+Calendar)", async () => {
    const config = loadHvacConfig();
    const sampleRecord = {
      callSid: "CA_FSM_TEST",
      callerPhone: "+447700900322",
      callerName: "Sarah Jenkins",
      startedAt: new Date().toISOString(),
      durationSeconds: 120,
      category: "Booked" as const,
      safetyAlerts: [],
      postcode: "TQ1 4AE",
      serviceRequested: "Boiler Breakdown Diagnostic",
      extractedFields: { address: "14 Sea View Rd", issue: "Worcester EA fault" },
      booked: true,
      bookingId: "bk_12345678",
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0.16,
    };

    const sm8 = new ServiceM8Adapter(config, { dryRun: true });
    const sm8Res = await sm8.syncCallJobCard(sampleRecord);
    expect(sm8Res.ok).toBe(true);
    expect(sm8.sentPayloads.length).toBe(1);

    const jobber = new JobberAdapter(config, { dryRun: true });
    const jobberRes = await jobber.syncCallJobCard(sampleRecord);
    expect(jobberRes.ok).toBe(true);
    expect(String(jobberRes.payload.query)).toContain("requestCreate");

    const tradify = new TradifyHonestAdapter(config, { dryRun: true });
    const tradifyRes = await tradify.syncCallJobCard(sampleRecord);
    expect(tradifyRes.ok).toBe(true);
    expect(tradifyRes.payload.channel).toBe("email_to_enquiry_and_calendar_sync");
  });

  it("T23 — Instant Caller SMS, Photo-Upload Link, Engineer Job Card & 2-Hour Repeat Guard", async () => {
    const config = loadHvacConfig();
    const { bundle } = await startTestServer(config);
    openBundles.push(bundle);

    const t0 = Date.parse("2026-12-24T12:00:00Z");
    const first = await bundle.sms.sendPhotoUploadInvite({
      callerPhone: "+447700900323",
      callSid: "CA_PHOTO_1",
      nowMs: t0,
    });
    expect(first.suppressedByRepeatGuard).toBeUndefined();
    expect(first.body).toContain("/upload/CA_PHOTO_1");

    // Second call 30 mins later -> suppressed by 2-hour repeat guard
    const second = await bundle.sms.sendPhotoUploadInvite({
      callerPhone: "+447700900323",
      callSid: "CA_PHOTO_2",
      nowMs: t0 + 30 * 60_000,
    });
    expect(second.suppressedByRepeatGuard).toBe(true);

    // After 2h 01m -> allowed again
    const third = await bundle.sms.sendPhotoUploadInvite({
      callerPhone: "+447700900323",
      callSid: "CA_PHOTO_3",
      nowMs: t0 + 121 * 60_000,
    });
    expect(third.suppressedByRepeatGuard).toBeUndefined();
  });

  it("T24 — AI Server Outage / ConversationRelay Error -> Automatic Turnkey Missed-Call SMS Failover", async () => {
    const config = loadHvacConfig();
    const { bundle, baseUrl } = await startTestServer(config);
    openBundles.push(bundle);

    const res = await fetch(`${baseUrl}/twilio/voice/failover`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        CallSid: "CA_FAILOVER_99",
        From: "+447700900324",
        CallStatus: "failed",
        ErrorCode: "11200",
      }),
    });
    const xml = await res.text();
    expect(res.status).toBe(200);
    expect(xml).toContain("sent you a text message");
    expect(
      bundle.sms.sentLog.some(
        (s) => s.to === "+447700900324" && s.purpose === "failover_missed_call" && !s.suppressedByRepeatGuard
      )
    ).toBe(true);
    expect(bundle.store.getCall("CA_FAILOVER_99")?.category).toBe("Failover SMS");
  });

  it("T25 — GBP Spend-Cap Ceiling (80% Warning Alert + 100% Cap Triggers Safe Failover Mode)", async () => {
    const config = loadHvacConfig();
    config.spendCap.monthlyLimitGbp = 0.5;
    config.spendCap.warningThresholdRatio = 0.8;

    const warnings: SpendStatus[] = [];
    const { bundle, baseUrl } = await startTestServer(config, {
      onSpendWarning: (st) => warnings.push(st),
    });
    openBundles.push(bundle);

    // Hit 80% (£0.40 of £0.50) -> warning fires
    const st80 = bundle.store.recordSpendGbp(0.4);
    expect(st80.warningTriggered).toBe(true);
    expect(st80.capReached).toBe(false);
    expect(warnings.length).toBe(1);

    // Hit 100% (£0.50) -> cap reached, incoming calls automatically route to safe failover SMS
    const st100 = bundle.store.recordSpendGbp(0.1);
    expect(st100.capReached).toBe(true);

    const incoming = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900325" }),
    }).then((r) => r.text());

    expect(incoming).not.toContain("<ConversationRelay");
    expect(incoming).toContain("sent you a text message");
    expect(
      bundle.sms.sentLog.some((s) => s.to === "+447700900325" && s.purpose === "failover_missed_call")
    ).toBe(true);
  });
});
