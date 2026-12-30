import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { hydrateCompanyConfig } from "../src/clients/hydrate.js";
import { toCompanyConfig } from "../src/config/loader.js";
import { parseStaffDiaries, matchStaffDiary } from "../src/clients/staffDiaries.js";
import { StaffDiaryCalendarAdapter } from "../src/integrations/staffCalendar.js";
import { buildForwardingGuide, buildGoLiveChecklist } from "../src/dashboard/goLive.js";
import {
  reminderSchedulerStarted,
  startReminderScheduler,
  stopReminderScheduler,
} from "../src/dashboard/reminders.js";

const configPath = path.resolve("config/firm-config.json");

async function startServer(opts: Parameters<typeof createReceptionistServer>[1] = {}) {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, { dryRun: true, ...opts });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopServer(bundle: ReceptionistServerBundle) {
  await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
  await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
}

describe("Staff diaries, SMS reschedule, reminders, and go-live checklist", () => {
  const openBundles: ReceptionistServerBundle[] = [];

  afterEach(async () => {
    stopReminderScheduler();
    while (openBundles.length) {
      const bundle = openBundles.pop();
      if (bundle) await stopServer(bundle);
    }
  });

  it("parses staff diaries from the client form and books onto the named diary", async () => {
    const diaries = parseStaffDiaries("Sarah | primary | 07700900111\nTom | tom-diary");
    expect(diaries).toHaveLength(2);
    expect(matchStaffDiary("Can I see Sarah tomorrow?", diaries)?.name).toBe("Sarah");

    const config = loadConfigFromDisk(configPath);
    const adapter = new StaffDiaryCalendarAdapter(config, diaries, { dryRun: true });
    const sarahSlots = await adapter.listAvailableSlots("2026-12-29", 60, "Sarah");
    expect(sarahSlots[0]?.label).toContain("Sarah");
    const booked = await adapter.bookSlot({
      callerName: "Pat",
      callerPhone: "+447700900111",
      serviceName: "Check-up",
      startIso: sarahSlots[0].startIso,
      durationMinutes: 60,
      staffName: "Sarah",
    });
    expect(booked.ok).toBe(true);
    if (booked.ok) expect(booked.booking.staffName).toBe("Sarah");

    const template = toCompanyConfig(config);
    const hydrated = hydrateCompanyConfig({
      input: {
        companyName: "Harbour Salon",
        ownerPhone: "07700900123",
        staffDiaries: "Sarah | primary\nTom | tom-diary",
      },
      template,
      sharedTwilioNumber: template.twilioNumber,
    });
    expect(hydrated.extras?.staffDiaries?.map((row) => row.name)).toEqual(["Sarah", "Tom"]);
  });

  it("moves a booking when the caller texts RESCHEDULE with a new time", async () => {
    const { bundle, baseUrl } = await startServer({
      nowProvider: () => new Date("2026-12-28T09:00:00Z"),
    });
    openBundles.push(bundle);
    bundle.store.upsertBooking({
      bookingId: "bk_move",
      provider: "mock",
      callerName: "Sam",
      callerPhone: "+447700900666",
      serviceName: "MOT Test",
      startIso: "2026-12-29T09:00:00.000Z",
      endIso: "2026-12-29T10:00:00.000Z",
      status: "confirmed",
    });
    const moved = await fetch(`${baseUrl}/twilio/sms/incoming`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900666", Body: "RESCHEDULE 2026-12-30 11:00" }),
    }).then((r) => r.json()) as { moved?: boolean; startIso?: string };
    expect(moved.moved).toBe(true);
    expect(moved.startIso?.startsWith("2026-12-30T11:00")).toBe(true);
    expect(bundle.store.findActiveBookingForCaller("+447700900666")?.startIso.startsWith("2026-12-30T11:00")).toBe(true);
    expect(bundle.sms.sentLog.some((row) => row.body.includes("moved to"))).toBe(true);
  });

  it("sends due reminders from the API and starts the scheduler only once", async () => {
    const now = new Date("2026-12-30T08:00:00Z");
    const { bundle, baseUrl } = await startServer({ nowProvider: () => now });
    openBundles.push(bundle);
    bundle.store.upsertCall({
      callSid: "CA_REM",
      callerPhone: "+447700900777",
      startedAt: now.toISOString(),
      durationSeconds: 20,
      category: "Booked",
      safetyAlerts: [],
      extractedFields: {},
      booked: true,
      bookingId: "bk_rem",
      bookingStartIso: "2026-12-30T18:00:00.000Z",
      serviceRequested: "Dental Check-up",
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
    });
    const first = await fetch(`${baseUrl}/api/reminders/run`, { method: "POST" }).then((r) => r.json()) as { sentCount: number };
    expect(first.sentCount).toBe(1);
    const second = await fetch(`${baseUrl}/api/reminders/run`, { method: "POST" }).then((r) => r.json()) as { sentCount: number };
    expect(second.sentCount).toBe(0);

    expect(startReminderScheduler({ run: async () => undefined, intervalMs: 60_000 })).toBe(true);
    expect(startReminderScheduler({ run: async () => undefined, intervalMs: 60_000 })).toBe(false);
    expect(reminderSchedulerStarted()).toBe(true);
  });

  it("builds a mobile go-live checklist, UK forwarding codes, and a dry-run setup link", async () => {
    const guide = buildForwardingGuide("+447700900900", 20);
    expect(guide.noAnswerCode).toBe("**61*+447700900900**20#");
    expect(guide.busyCode).toBe("**67*+447700900900#");
    expect(guide.unreachableCode).toBe("**62*+447700900900#");
    expect(guide.cancelCode).toBe("##002#");
    expect(guide.landlineNote.toLowerCase()).toContain("landline");

    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    const created = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Harbour Dental",
        preset: "dental-clinic",
        ownerPhone: "07700900111",
        twilioNumber: "01634 123456",
        ownerEmail: "owner@example.co.uk",
      }),
    }).then((r) => r.json()) as { client: { id: string; twilioNumber?: string } };

    bundle.store.upsertCall({
      callSid: "CA_TESTCALL",
      callerPhone: "+447700900888",
      clientId: created.client.id,
      startedAt: new Date().toISOString(),
      durationSeconds: 30,
      category: "Booked",
      safetyAlerts: [],
      extractedFields: {},
      booked: true,
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
    });

    const golive = await fetch(`${baseUrl}/api/clients/${created.client.id}/golive`).then((r) => r.json()) as {
      steps: Array<{ id: string; done: boolean }>;
      forwarding: { noAnswerCode: string };
    };
    expect(golive.steps.find((step) => step.id === "profile")?.done).toBe(true);
    expect(golive.steps.find((step) => step.id === "number")?.done).toBe(true);
    expect(golive.steps.find((step) => step.id === "test_call")?.done).toBe(true);
    expect(golive.forwarding.noAnswerCode).toContain("+441634123456");

    const html = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
    expect(html).toContain("Go live checklist");
    expect(html).toContain("Send setup link to client");
    expect(html).toContain("Tap to dial");
    expect(html).toContain("##002#");

    const sent = await fetch(`${baseUrl}/api/clients/${created.client.id}/send-setup-link`, { method: "POST" }).then((r) => r.json()) as {
      ok: boolean;
      setupUrl: string;
      smsDryRun: boolean;
    };
    expect(sent.ok).toBe(true);
    expect(sent.smsDryRun).toBe(true);
    const setupPage = await fetch(sent.setupUrl.replace(baseUrl, baseUrl)).then((r) => r.text());
    const token = sent.setupUrl.split("/setup/")[1];
    const page = await fetch(`${baseUrl}/setup/${token}`).then((r) => r.text());
    expect(page).toContain("Go live checklist");
    expect(page).toContain("**61*");
    expect(setupPage.length).toBeGreaterThan(0);

    const checklist = buildGoLiveChecklist({
      client: bundle.store.getClient(created.client.id)!,
      calls: bundle.store.listCalls(),
    });
    expect(checklist.some((step) => step.id === "forwarding" && !step.done)).toBe(true);
  });
});
