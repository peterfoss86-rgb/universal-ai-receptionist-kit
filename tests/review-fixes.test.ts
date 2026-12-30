import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk, resolveConfig, loadIndustryPack, toCompanyConfig } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { buildConversationRelayTwiml, buildGreetingText } from "../src/server/twiml.js";
import { callerDeclinedRecording, isHolidayDate, transferTargetNumber } from "../src/clients/extras.js";
import { stopAndDeleteCallRecordings } from "../src/integrations/recordingConsent.js";
import { ConversationOrchestrator } from "../src/ai/orchestrator.js";
import { ReceptionistStore } from "../src/dashboard/store.js";
import { MockCalendarAdapter } from "../src/integrations/calendar.js";
import { createFsmAdapter } from "../src/integrations/fsm.js";
import { SmsService } from "../src/integrations/sms.js";

const configPath = path.resolve("config/firm-config.json");

function resolvedWithExtras(extras: Record<string, unknown>) {
  const company = toCompanyConfig(loadConfigFromDisk(configPath));
  const pack = loadIndustryPack(company.industryPack, path.resolve("config/packs"));
  return resolveConfig({ ...company, extras: extras as never }, pack);
}

async function startServer(opts: Parameters<typeof createReceptionistServer>[1] = {}, config = loadConfigFromDisk(configPath)) {
  const bundle = createReceptionistServer(config, { dryRun: true, ...opts });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, baseUrl: `http://127.0.0.1:${port}` };
}

describe("Review fixes — recording consent, holiday mode, transfer target, OAuth auth", () => {
  const openBundles: ReceptionistServerBundle[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    while (openBundles.length) {
      const bundle = openBundles.pop();
      if (bundle) {
        await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
        await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
      }
    }
  });

  it("speaks the opt-out consent line when recording is on, even if the greeting already mentions recording", () => {
    const on = resolvedWithExtras({ recordingEnabled: true });
    const greeting = buildGreetingText(on);
    expect(greeting).toContain("rather not be recorded");
    const xml = buildConversationRelayTwiml(on, { wsUrl: "wss://example.test/ws" });
    expect(xml).toContain("<Recording");
    expect(xml).toContain("rather not be recorded");
    const off = loadConfigFromDisk(configPath);
    expect(buildGreetingText(off)).not.toContain("rather not be recorded");
  });

  it("detects caller objections to recording", () => {
    expect(callerDeclinedRecording("I would rather not be recorded please")).toBe(true);
    expect(callerDeclinedRecording("Please don't record this call")).toBe(true);
    expect(callerDeclinedRecording("Can you stop recording?")).toBe(true);
    expect(callerDeclinedRecording("I want to book a boiler service")).toBe(false);
    expect(callerDeclinedRecording("Do you have a record of my last visit?")).toBe(false);
  });

  it("marks the call as recording-declined and confirms to the caller", async () => {
    const config = resolvedWithExtras({ recordingEnabled: true });
    const store = new ReceptionistStore(config);
    let stopped: string | undefined;
    const orchestrator = new ConversationOrchestrator({
      config,
      calendar: new MockCalendarAdapter(config),
      fsm: createFsmAdapter(config, { dryRun: true }),
      sms: new SmsService(config, { dryRun: true }),
      store,
      onRecordingDeclined: async (sid) => {
        stopped = sid;
      },
    });
    const session = orchestrator.createSession({
      callSid: "CA_DECLINE",
      callerPhone: "+447700900444",
      operatingMode: "out_of_hours",
    });
    const outcome = await orchestrator.handleCallerTurn(session, "I'd rather not be recorded, thanks");
    expect(outcome.spokenText).toContain("stopped the recording");
    expect(session.record.recordingDeclined).toBe(true);
    expect(stopped).toBe("CA_DECLINE");
  });

  it("does not keep a recording link after the caller declined", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    bundle.store.upsertCall({
      callSid: "CA_DECLINED_CB",
      callerPhone: "+447700900333",
      startedAt: new Date().toISOString(),
      durationSeconds: 10,
      category: "Booked",
      safetyAlerts: [],
      extractedFields: {},
      booked: true,
      recordingDeclined: true,
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
    });
    const fetchSpy = vi.fn(globalThis.fetch);
    vi.stubGlobal("fetch", fetchSpy);
    const rec = await fetch(`${baseUrl}/twilio/voice/recording`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ CallSid: "CA_DECLINED_CB", RecordingUrl: "https://api.twilio.com/recordings/RE9", RecordingSid: "RE9" }),
    });
    expect(rec.status).toBe(204);
    expect(bundle.store.getCall("CA_DECLINED_CB")?.recordingUrl).toBeUndefined();
    expect(bundle.store.getCall("CA_DECLINED_CB")?.recordingSid).toBeUndefined();
  });

  it("never calls Twilio to delete recordings in dry-run", async () => {
    const fetchImpl = vi.fn();
    const res = await stopAndDeleteCallRecordings({
      callSid: "CA" + "a".repeat(32),
      dryRun: true,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.attempted).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the after-hours greeting on a configured holiday date", async () => {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const config = resolvedWithExtras({ holidayDates: [today], afterHoursMessage: "We are closed for the holiday, but I can take a message." });
    expect(isHolidayDate(config)).toBe(true);
    const { bundle, baseUrl } = await startServer({}, config);
    openBundles.push(bundle);
    const res = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900321", CallSid: "CA_HOL" }),
    });
    const xml = await res.text();
    expect(xml).toContain("closed for the holiday");
  });

  it("routes transfers to the per-client transfer number and respects transfer off", () => {
    const base = loadConfigFromDisk(configPath);
    expect(transferTargetNumber(base)).toBe(base.ownerMobile);
    expect(transferTargetNumber(resolvedWithExtras({ transferNumber: "07700 900222" }))).toBe("+447700900222");
    expect(transferTargetNumber(resolvedWithExtras({ onCallNumber: "07700900333" }))).toBe("+447700900333");
    expect(transferTargetNumber(resolvedWithExtras({ transferEnabled: false }))).toBeUndefined();
  });

  it("requires the admin token to start a calendar OAuth connection", async () => {
    savedEnv.ADMIN_API_TOKEN = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = "test-admin-token";
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    const denied = await fetch(`${baseUrl}/oauth/google/start?clientId=default`);
    expect(denied.status).toBe(401);
    const allowed = await fetch(`${baseUrl}/oauth/google/start?clientId=default&token=test-admin-token`);
    expect(allowed.status).not.toBe(401);
    const dash = await fetch(`${baseUrl}/dashboard?token=test-admin-token`).then((r) => r.text());
    expect(dash).toContain("&token=");
  });
});
