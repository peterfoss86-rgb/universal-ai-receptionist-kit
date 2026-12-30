import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk, resolveConfig, loadIndustryPack } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { GoogleCalendarAdapter, OutlookCalendarAdapter } from "../src/integrations/calendar.js";
import { detectCallerLanguage, conversationRelayLanguageMessage } from "../src/ai/language.js";
import { answerFromFaq } from "../src/ai/faq.js";
import { callLogToCsv, callMatchesSearch } from "../src/dashboard/csvExport.js";
import { PoweredNowAdapter } from "../src/integrations/fsm.js";
import { SmsService } from "../src/integrations/sms.js";
import { hydrateCompanyConfig } from "../src/clients/hydrate.js";
import { toCompanyConfig } from "../src/config/loader.js";
import { TRADE_PRESETS } from "../src/clients/presets.js";
import { buildConversationRelayTwiml } from "../src/server/twiml.js";
import type { CallRecord } from "../src/types/index.js";

const configPath = path.resolve("config/firm-config.json");

async function startServer(opts: Parameters<typeof createReceptionistServer>[1] = {}) {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, { dryRun: true, ...opts });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, config, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopServer(bundle: ReceptionistServerBundle) {
  await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
  await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
}

function resolvedWithExtras(extras: Record<string, unknown>) {
  const company = toCompanyConfig(loadConfigFromDisk(configPath));
  const pack = loadIndustryPack(company.industryPack, path.resolve("config/packs"));
  return resolveConfig({ ...company, extras: extras as never }, pack);
}

describe("Parity features — calendar, messaging, recordings, language, CRM, extras", () => {
  const openBundles: ReceptionistServerBundle[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    while (openBundles.length) {
      const bundle = openBundles.pop();
      if (bundle) await stopServer(bundle);
    }
  });

  it("uses Google free/busy and keeps the built-in diary if Google fails", async () => {
    const config = loadConfigFromDisk(configPath);
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes("freeBusy")) {
        return new Response(
          JSON.stringify({
            calendars: {
              primary: { busy: [{ start: "2026-12-29T08:00:00.000Z", end: "2026-12-29T10:00:00.000Z" }] },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ id: "evt_1" }), { status: 200 });
    }) as unknown as typeof fetch;

    const adapter = new GoogleCalendarAdapter(config, {
      accessToken: "token",
      dryRun: false,
      fetchImpl,
    });
    const slots = await adapter.listAvailableSlots("2026-12-29", 60);
    expect(slots.some((slot) => slot.startIso.startsWith("2026-12-29T08:00"))).toBe(false);

    const failing = new GoogleCalendarAdapter(config, {
      accessToken: "token",
      dryRun: false,
      fetchImpl: (async () => {
        throw new Error("network");
      }) as unknown as typeof fetch,
    });
    const fallback = await failing.listAvailableSlots("2026-12-29", 60);
    expect(fallback.length).toBeGreaterThan(0);
  });

  it("creates, updates, and cancels Outlook events and falls back on HTTP errors", async () => {
    const config = loadConfigFromDisk(configPath);
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (String(url).includes("getSchedule")) {
        return new Response(JSON.stringify({ value: [{ scheduleItems: [] }] }), { status: 200 });
      }
      if (init?.method === "POST") return new Response(JSON.stringify({ id: "ol_1" }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = new OutlookCalendarAdapter(config, { accessToken: "token", dryRun: false, fetchImpl });
    const booked = await adapter.bookSlot({
      callerName: "Pat",
      callerPhone: "+447700900111",
      serviceName: "Check-up",
      startIso: "2026-12-29T09:00:00.000Z",
      durationMinutes: 30,
    });
    expect(booked.ok).toBe(true);
    if (booked.ok) {
      expect(booked.booking.externalEventId).toBe("ol_1");
      await adapter.rescheduleBooking(booked.booking.bookingId, "2026-12-29T11:00:00.000Z", 30);
      await adapter.cancelBooking(booked.booking.bookingId);
    }
    expect(calls.some((row) => row.includes("graph.microsoft.com"))).toBe(true);
  });

  it("explains missing Google OAuth keys and keeps the built-in diary", async () => {
    const previousId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const previousSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    try {
      const html = await fetch(`${baseUrl}/oauth/google/start?clientId=default`).then((r) => r.text());
      expect(html).toContain("GOOGLE_OAUTH_CLIENT_ID");
      expect(html).toContain("built-in diary");
    } finally {
      if (previousId === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID;
      else process.env.GOOGLE_OAUTH_CLIENT_ID = previousId;
      if (previousSecret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
      else process.env.GOOGLE_OAUTH_CLIENT_SECRET = previousSecret;
    }
  });

  it("sends WhatsApp in dry-run when enabled and records the channel", async () => {
    const config = resolvedWithExtras({ whatsappEnabled: true, whatsappSender: "+447700900900" });
    const sms = new SmsService(config, { dryRun: true });
    const sent = await sms.sendSms({ to: "+447700900222", body: "Hello", purpose: "caller_confirmation" });
    expect(sent.channel).toBe("whatsapp");
    expect(sent.dryRun).toBe(true);
  });

  it("falls back to SMS when live WhatsApp fails", async () => {
    const config = resolvedWithExtras({ whatsappEnabled: true, whatsappSender: "+447700900900" });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      if (body.includes("whatsapp")) return new Response("no", { status: 400 });
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const sms = new SmsService(config, {
      dryRun: false,
      twilioAccountSid: "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      twilioAuthToken: "token",
    });
    const sent = await sms.sendSms({ to: "+447700900222", body: "Hello", purpose: "owner_job_card" });
    expect(sent.channel).toBe("sms");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("adds recording TwiML only when recording is enabled and stores the callback URL", async () => {
    const off = loadConfigFromDisk(configPath);
    expect(buildConversationRelayTwiml(off, { wsUrl: "wss://example.test/ws" })).not.toContain("<Recording");

    const on = resolvedWithExtras({ recordingEnabled: true });
    expect(buildConversationRelayTwiml(on, { wsUrl: "wss://example.test/ws" })).toContain("<Recording");

    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    bundle.store.upsertCall({
      callSid: "CA_REC",
      callerPhone: "+447700900333",
      startedAt: new Date().toISOString(),
      durationSeconds: 10,
      category: "Booked",
      safetyAlerts: [],
      extractedFields: {},
      booked: true,
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
    });
    const rec = await fetch(`${baseUrl}/twilio/voice/recording`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        CallSid: "CA_REC",
        RecordingUrl: "https://api.twilio.com/recordings/RE123",
        RecordingSid: "RE123",
      }),
    });
    expect(rec.status).toBe(204);
    expect(bundle.store.getCall("CA_REC")?.recordingSid).toBe("RE123");
  });

  it("detects allowed languages and builds a ConversationRelay switch", () => {
    expect(detectCallerLanguage("Dzień dobry, potrzebuję pomocy", ["en-GB", "pl-PL"])).toBe("pl-PL");
    expect(detectCallerLanguage("Bonjour, je voudrais un rendez-vous", ["en-GB", "fr-FR"])).toBe("fr-FR");
    expect(detectCallerLanguage(" Bore da, dw i angen cymorth", ["en-GB", "cy-GB"])).toBe("cy-GB");
    expect(detectCallerLanguage("Hola, por favor", ["en-GB"])).toBe("en-GB");
    const msg = conversationRelayLanguageMessage("es-ES");
    expect(msg.type).toBe("language");
    expect(msg.ttsLanguage).toBe("es-ES");
  });

  it("answers from the FAQ box and scaffolds Powered Now in dry-run", async () => {
    expect(answerFromFaq("Where can I park?", "Parking is behind the shop.\nWe take card.") ?? "").toContain("Parking");
    const adapter = new PoweredNowAdapter(loadConfigFromDisk(configPath), { dryRun: true });
    const result = await adapter.syncCallJobCard({
      callSid: "CA_PN",
      callerPhone: "+447700900444",
      startedAt: new Date().toISOString(),
      durationSeconds: 1,
      category: "Booked",
      safetyAlerts: [],
      extractedFields: {},
      booked: true,
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
    });
    expect(result.dryRun).toBe(true);
    expect(result.ok).toBe(true);
  });

  it("saves per-client extras, exports CSV, searches calls, and queues callbacks", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    const created = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Harbour Dental",
        preset: "dental-clinic",
        ownerPhone: "07700900111",
        faqKnowledge: "Parking is behind the surgery.",
        multilingualEnabled: true,
        allowedLanguages: "en-GB, pl-PL, ur-IN",
        jobSoftware: "webhook",
        jobWebhookEnabled: true,
        jobWebhookUrl: "https://hooks.example.test/job",
        stripePaymentLinkUrl: "https://buy.stripe.com/test",
        customScript: "Ask if they are a new patient.",
      }),
    }).then((r) => r.json()) as { client: { id: string; config: { extras?: { faqKnowledge?: string } } } };
    expect(created.client.config.extras?.faqKnowledge).toContain("Parking");

    const call: CallRecord = {
      callSid: "CA_SEARCH",
      callerPhone: "+447700900555",
      callerName: "Amina Khan",
      companyName: "Harbour Dental",
      startedAt: new Date().toISOString(),
      durationSeconds: 20,
      category: "Callback Needed",
      safetyAlerts: [],
      extractedFields: {},
      booked: false,
      transcript: [{ speaker: "caller", text: "Please call me back about a filling", timestamp: new Date().toISOString() }],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
    };
    bundle.store.upsertCall(call);
    bundle.store.upsertCallback({
      id: "cb_1",
      clientId: created.client.id,
      callerPhone: call.callerPhone,
      callerName: call.callerName,
      reason: "Please call me back",
      status: "queued",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const search = await fetch(`${baseUrl}/api/calls?q=filling`).then((r) => r.json()) as { calls: CallRecord[] };
    expect(search.calls.some((row) => row.callSid === "CA_SEARCH")).toBe(true);
    expect(callMatchesSearch(call, "Amina")).toBe(true);
    const csv = await fetch(`${baseUrl}/api/export/calls.csv`).then((r) => r.text());
    expect(csv).toContain("Amina Khan");
    expect(callLogToCsv([call])).toContain("filling");
    const callbacks = await fetch(`${baseUrl}/api/callbacks`).then((r) => r.json()) as { callbacks: unknown[] };
    expect(callbacks.callbacks.length).toBeGreaterThan(0);

    const html = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
    expect(html).toContain("Optional extras");
    expect(html).toContain("Connect Google Calendar");
    expect(html).toContain("Download call log CSV");
    expect(html).toContain("Callback queue");
    expect(html).toContain("Restaurant / Cafe");
    expect(html).toContain("Cleaning Company");
    expect(html).toContain("Solicitor / Legal Practice");
    expect(html).toContain("What this receptionist can do");
  });

  it("cancels a stored booking by text and sends a review request in dry-run", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    bundle.store.upsertBooking({
      bookingId: "bk_text",
      provider: "mock",
      callerName: "Sam",
      callerPhone: "+447700900666",
      serviceName: "MOT Test",
      startIso: "2026-12-31T09:00:00.000Z",
      endIso: "2026-12-31T10:00:00.000Z",
      status: "confirmed",
    });
    bundle.store.upsertCall({
      callSid: "CA_REVIEW",
      callerPhone: "+447700900666",
      startedAt: new Date().toISOString(),
      durationSeconds: 30,
      category: "Booked",
      safetyAlerts: [],
      extractedFields: {},
      booked: true,
      bookingId: "bk_text",
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
    });
    const cancel = await fetch(`${baseUrl}/twilio/sms/incoming`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900666", Body: "CANCEL" }),
    }).then((r) => r.json()) as { cancelled?: boolean };
    expect(cancel.cancelled).toBe(true);

    const review = await fetch(`${baseUrl}/api/calls/CA_REVIEW/review-request`, { method: "POST" }).then((r) => r.json()) as {
      ok: boolean;
      dryRun: boolean;
    };
    expect(review.ok).toBe(true);
    expect(review.dryRun).toBe(true);
  });

  it("includes universal presets for non-trade businesses", () => {
    const labels = TRADE_PRESETS.map((preset) => preset.label);
    expect(labels).toEqual(expect.arrayContaining([
      "Hair & Barber Shop",
      "Dental / Clinic",
      "Garage & MOT",
      "Solicitor / Legal Practice",
      "Estate / Letting Agent",
      "Restaurant / Cafe",
      "Cleaning Company",
      "Clinic / Therapy Practice",
    ]));
    const template = toCompanyConfig(loadConfigFromDisk(configPath));
    const hydrated = hydrateCompanyConfig({
      input: { companyName: "Harbour Kitchen", preset: "restaurant", ownerPhone: "07700900123" },
      template,
      sharedTwilioNumber: template.twilioNumber,
    });
    expect(hydrated.industryPack).toBe("general-business");
    expect(hydrated.services.some((service) => service.name === "Table Reservation")).toBe(true);
  });
});
