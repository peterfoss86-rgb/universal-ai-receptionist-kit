import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk, loadIndustryPack, resolveConfig, toCompanyConfig } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { ReceptionistStore, DEFAULT_CLIENT_ID } from "../src/dashboard/store.js";
import { buildClientRuntime } from "../src/clients/runtime.js";
import { buildGreetingText } from "../src/server/twiml.js";
import { liveCalendarWritesEnabled, skipOwnerOverflowRing } from "../src/clients/extras.js";

const configPath = path.resolve("config/firm-config.json");
const BUSINESS_HOURS = new Date("2026-12-24T10:30:00Z");

async function startServer(
  config = loadConfigFromDisk(configPath),
  opts: Parameters<typeof createReceptionistServer>[1] = {}
) {
  const bundle = createReceptionistServer(config, {
    dryRun: true,
    nowProvider: () => BUSINESS_HOURS,
    ...opts,
  });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, config, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopServer(bundle: ReceptionistServerBundle) {
  await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
  await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
}

function withExtras(extras: Record<string, unknown>) {
  const company = toCompanyConfig(loadConfigFromDisk(configPath));
  const pack = loadIndustryPack(company.industryPack, path.resolve("config/packs"));
  return resolveConfig({ ...company, extras: extras as never }, pack);
}

describe("Live shop demo fixes: calendar writes, ring-first off, returning greeting", () => {
  const openBundles: ReceptionistServerBundle[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    while (openBundles.length) {
      const bundle = openBundles.pop();
      if (bundle) await stopServer(bundle);
    }
  });

  it("writes real Google events for an OAuth-connected client while global dry-run stays on", async () => {
    const config = loadConfigFromDisk(configPath);
    const store = new ReceptionistStore(config);
    store.seedDefaultClientIfEmpty();
    store.saveCalendarConnection({
      clientId: DEFAULT_CLIENT_ID,
      provider: "google",
      refreshToken: "refresh",
      accessToken: "live-token",
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      calendarId: "primary",
      connectedAt: new Date().toISOString(),
    });
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (String(url).includes("/events") && init?.method === "POST") {
          return new Response(JSON.stringify({ id: "evt_live_1" }), { status: 200 });
        }
        if (init?.method === "PATCH" || init?.method === "DELETE") {
          return new Response("{}", { status: 200 });
        }
        return new Response(JSON.stringify({ calendars: { primary: { busy: [] } } }), { status: 200 });
      })
    );

    const client = store.getClient(DEFAULT_CLIENT_ID)!;
    expect(liveCalendarWritesEnabled(client.config, true)).toBe(true);
    const runtime = buildClientRuntime({
      client,
      packsDir: path.resolve("config/packs"),
      publicBaseUrl: config.publicBaseUrl,
      store,
      dryRun: true,
      nowProvider: () => BUSINESS_HOURS,
    });
    expect(runtime.sms.isDryRun).toBe(true);

    const booked = await runtime.calendar.bookSlot({
      callerName: "Pat",
      callerPhone: "+447700900111",
      serviceName: "Boiler Service",
      startIso: "2026-12-29T09:00:00.000Z",
      durationMinutes: 60,
    });
    expect(booked.ok).toBe(true);
    if (booked.ok) expect(booked.booking.externalEventId).toBe("evt_live_1");
    expect(calls.some((row) => row.startsWith("POST ") && row.includes("/events"))).toBe(true);

    if (booked.ok) {
      await runtime.calendar.rescheduleBooking(booked.booking.bookingId, "2026-12-29T11:00:00.000Z", 60);
      await runtime.calendar.cancelBooking(booked.booking.bookingId);
    }
    expect(calls.some((row) => row.startsWith("PATCH "))).toBe(true);
    expect(calls.some((row) => row.startsWith("DELETE "))).toBe(true);
  });

  it("keeps the built-in diary if the live calendar API fails, and honours liveCalendarWrites=false", async () => {
    const config = loadConfigFromDisk(configPath);
    const store = new ReceptionistStore(config);
    store.seedDefaultClientIfEmpty();
    store.saveCalendarConnection({
      clientId: DEFAULT_CLIENT_ID,
      provider: "google",
      refreshToken: "refresh",
      accessToken: "live-token",
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      calendarId: "primary",
      connectedAt: new Date().toISOString(),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network");
      })
    );
    const runtime = buildClientRuntime({
      client: store.getClient(DEFAULT_CLIENT_ID)!,
      packsDir: path.resolve("config/packs"),
      publicBaseUrl: config.publicBaseUrl,
      store,
      dryRun: true,
      nowProvider: () => BUSINESS_HOURS,
    });
    const booked = await runtime.calendar.bookSlot({
      callerName: "Pat",
      callerPhone: "+447700900111",
      serviceName: "Boiler Service",
      startIso: "2026-12-29T09:00:00.000Z",
      durationMinutes: 60,
    });
    expect(booked.ok).toBe(true);

    const client = store.getClient(DEFAULT_CLIENT_ID)!;
    client.config.extras = { ...(client.config.extras ?? {}), liveCalendarWrites: false };
    store.upsertClient(client);
    const dryRuntime = buildClientRuntime({
      client: store.getClient(DEFAULT_CLIENT_ID)!,
      packsDir: path.resolve("config/packs"),
      publicBaseUrl: config.publicBaseUrl,
      store,
      dryRun: true,
      nowProvider: () => BUSINESS_HOURS,
    });
    const dryBooked = await dryRuntime.calendar.bookSlot({
      callerName: "Sam",
      callerPhone: "+447700900222",
      serviceName: "Boiler Service",
      startIso: "2026-12-29T13:00:00.000Z",
      durationMinutes: 60,
    });
    expect(dryBooked.ok).toBe(true);
    if (dryBooked.ok) expect(dryBooked.booking.externalEventId).toBeUndefined();
  });

  it("lets the AI answer immediately when ring-first is explicitly off, without changing the default overflow ring", async () => {
    const defaults = await startServer();
    openBundles.push(defaults.bundle);
    const overflow = await fetch(`${defaults.baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900777", CallSid: "CA_DEF" }),
    }).then((r) => r.text());
    expect(overflow).toContain('<Dial timeout="15"');

    const aiFirst = await startServer(withExtras({ ringFirstEnabled: false }));
    openBundles.push(aiFirst.bundle);
    expect(skipOwnerOverflowRing(aiFirst.config)).toBe(true);
    const immediate = await fetch(`${aiFirst.baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900778", CallSid: "CA_AI" }),
    }).then((r) => r.text());
    expect(immediate).toContain("<ConversationRelay");
    expect(immediate).not.toContain("<Dial");

    const callMode = await startServer(withExtras({ callMode: "ai_first" }));
    openBundles.push(callMode.bundle);
    const modeXml = await fetch(`${callMode.baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900779", CallSid: "CA_MODE" }),
    }).then((r) => r.text());
    expect(modeXml).toContain("<ConversationRelay");
    expect(modeXml).not.toContain("<Dial");
  });

  it("personalises returning greetings from the client template without adding AI or recording lines", () => {
    const plain = withExtras({});
    plain.greetingTemplate = "Hello, you're through to {{companyName}}. How can I help today?";
    const returning = buildGreetingText(plain, "Sam");
    expect(returning.indexOf("Torbay Heating")).toBeGreaterThanOrEqual(0);
    expect(returning.indexOf("Torbay Heating")).toBeLessThan(returning.indexOf("Hi Sam"));
    expect(returning).toContain("Torbay Heating");
    expect(returning.toLowerCase()).not.toContain("ai receptionist");
    expect(returning.toLowerCase()).not.toContain("recorded");

    const withAi = loadConfigFromDisk(configPath);
    const named = buildGreetingText(withAi, "Sam");
    expect(named).toContain("Torbay Heating");
    expect(named.toLowerCase()).toContain("ai receptionist");
    expect(named.indexOf("Torbay Heating")).toBeLessThan(named.indexOf("Hi Sam"));

    const recorded = withExtras({ recordingEnabled: true });
    recorded.greetingTemplate = "Hello, you're through to {{companyName}}. How can I help today?";
    const recordedGreeting = buildGreetingText(recorded, "Sam");
    expect(recordedGreeting.toLowerCase()).toContain("record");
    expect(recordedGreeting.toLowerCase()).not.toContain("ai receptionist");
  });
});
