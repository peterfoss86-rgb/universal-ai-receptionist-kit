import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { CallModeManager } from "../src/routing/callModes.js";
import { tryParseOpeningHours, hoursForDay } from "../src/clients/hours.js";
import { parseServices } from "../src/clients/hydrate.js";
import { DEFAULT_CLIENT_ID } from "../src/dashboard/store.js";

const configPath = path.resolve("config/firm-config.json");

async function startServer() {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, { dryRun: true });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, config, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopServer(bundle: ReceptionistServerBundle) {
  await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
  await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
}

const baseDraft = {
  companyName: "Harbour Dental Care",
  preset: "dental-clinic",
  ownerMobile: "07700 900123",
  transferNumber: "07700 900124",
  greeting: "Harbour Dental Care, hello. How can I help today?",
  services: [{ name: "Check-up", price: "from £60", priceNote: "from £60" }],
};

describe("Onboarding API gaps", () => {
  const openBundles: ReceptionistServerBundle[] = [];

  afterEach(async () => {
    while (openBundles.length) {
      const bundle = openBundles.pop();
      if (bundle) await stopServer(bundle);
    }
  });

  it("returns no forwarding codes when a client has no dedicated number, unless it is the active demo client", async () => {
    const { bundle, baseUrl, config } = await startServer();
    openBundles.push(bundle);
    const created = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(baseDraft),
    }).then((r) => r.json()) as {
      needsOwnNumber: boolean;
      forwarding: { twilioNumber: string; noAnswerCode: string; needsOwnNumber?: boolean; message?: string };
    };
    expect(created.needsOwnNumber).toBe(true);
    expect(created.forwarding.noAnswerCode).toBe("");
    expect(created.forwarding.message?.toLowerCase()).toContain("own");
    expect(created.forwarding.twilioNumber).toBe("");

    const demoClient = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...baseDraft, companyName: "Demo Dental" }),
    }).then((r) => r.json()) as { clientId: string };
    await fetch(`${baseUrl}/api/clients/${demoClient.clientId}/set-demo`, { method: "POST" });

    const listed = await fetch(`${baseUrl}/api/clients`).then((r) => r.json()) as {
      activeDemoClientId: string;
      goLive: Array<{ clientId: string; forwarding: { noAnswerCode: string; needsOwnNumber?: boolean } }>;
    };
    const demoGuide = listed.goLive.find((row) => row.clientId === listed.activeDemoClientId);
    expect(demoGuide?.forwarding.needsOwnNumber).not.toBe(true);
    expect(demoGuide?.forwarding.noAnswerCode).toContain(config.twilioNumber.replace("+", "+"));
  });

  it("parses per-day hours, keeps the old shape, and rejects unreadable hours or unknown types", async () => {
    const parsed = tryParseOpeningHours("Mon-Fri 08:00-18:00, Sat 09:00-13:00");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(hoursForDay(parsed.hours, 1)).toEqual({ start: "08:00", end: "18:00" });
      expect(hoursForDay(parsed.hours, 6)).toEqual({ start: "09:00", end: "13:00" });
      expect(hoursForDay(parsed.hours, 0)).toBeNull();
    }
    const legacy = tryParseOpeningHours({ days: [1, 2, 3, 4, 5], start: "08:00", end: "18:00" });
    expect(legacy.ok).toBe(true);

    const manager = new CallModeManager();
    const config = loadConfigFromDisk(configPath);
    const saturdayLunch = {
      ...config,
      businessHours: parsed.ok ? parsed.hours : config.businessHours,
    };
    expect(manager.isWithinBusinessHours(saturdayLunch, new Date("2026-12-26T10:00:00Z"))).toBe(true);
    expect(manager.isWithinBusinessHours(saturdayLunch, new Date("2026-12-26T14:00:00Z"))).toBe(false);

    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    const badHours = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...baseDraft, openingHours: "whenever we feel like it" }),
    }).then((r) => r.json()) as { complete: boolean; missing: Array<{ field: string; question: string }> };
    expect(badHours.complete).toBe(false);
    expect(badHours.missing.some((row) => row.field === "openingHours")).toBe(true);

    const badType = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...baseDraft, preset: "spaceship-repair" }),
    }).then((r) => r.json()) as { complete: boolean; missing: Array<{ field: string }> };
    expect(badType.complete).toBe(false);
    expect(badType.missing.some((row) => row.field === "preset")).toBe(true);
  });

  it("keeps price notes such as free quote and from £60", () => {
    const services = parseServices(
      [
        { name: "Survey", price: "free quote" },
        { name: "Call-out", price: "from £60" },
      ],
      []
    );
    expect(services[0]?.priceNote?.toLowerCase()).toContain("free quote");
    expect(services[1]?.priceNote?.toLowerCase()).toContain("from £60");
    expect(services[1]?.fixedPriceGbp).toBe(60);
  });

  it("preserves ring-first unless onboarding is given a new value", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    const created = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Ring First Garage",
        preset: "garage-mot",
        ownerPhone: "07700900111",
        ringFirstEnabled: false,
      }),
    }).then((r) => r.json()) as { client: { id: string; config: { extras?: { ringFirstEnabled?: boolean } } } };
    expect(created.client.config.extras?.ringFirstEnabled).toBe(false);

    const saved = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientId: created.client.id,
        companyName: "Ring First Garage",
        preset: "garage-mot",
        ownerMobile: "07700900111",
        greeting: "Ring First Garage, hello. How can I help today?",
      }),
    }).then((r) => r.json()) as { client: { config: { extras?: { ringFirstEnabled?: boolean } } } };
    expect(saved.client.config.extras?.ringFirstEnabled).toBe(false);

    const turnedOn = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: created.client.id, ringFirstEnabled: true }),
    }).then((r) => r.json()) as { client: { config: { extras?: { ringFirstEnabled?: boolean } } } };
    expect(turnedOn.client.config.extras?.ringFirstEnabled).toBe(true);
  });

  it("requires allowNoNumber to go live without a dedicated number, and deletes invite records with the client", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    const created = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(baseDraft),
    }).then((r) => r.json()) as { clientId: string };

    const blocked = await fetch(`${baseUrl}/api/clients/${created.clientId}/go-live`, { method: "POST" });
    expect(blocked.status).toBe(400);
    const blockedJson = (await blocked.json()) as { needsOwnNumber?: boolean };
    expect(blockedJson.needsOwnNumber).toBe(true);

    const allowed = await fetch(`${baseUrl}/api/clients/${created.clientId}/go-live`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowNoNumber: true }),
    });
    expect(allowed.status).toBe(200);

    const invite = await fetch(`${baseUrl}/api/onboard/invites`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: created.clientId }),
    }).then((r) => r.json()) as { inviteId: string };
    expect(bundle.store.getSelfSetupInvite(invite.inviteId)).toBeTruthy();
    const deleted = await fetch(`${baseUrl}/api/clients/${created.clientId}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(bundle.store.getSelfSetupInvite(invite.inviteId)).toBeUndefined();
    expect(bundle.store.listSelfSetupInvites().some((row) => row.clientId === created.clientId)).toBe(false);
    expect(bundle.store.getClient(DEFAULT_CLIENT_ID)).toBeTruthy();
  });

  it("reports dry-run SMS and undelivered email on send-setup-link", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    const created = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Email Salon",
        preset: "hair-barber",
        ownerPhone: "07700900111",
        ownerEmail: "owner@example.co.uk",
      }),
    }).then((r) => r.json()) as { client: { id: string } };

    const sent = await fetch(`${baseUrl}/api/clients/${created.client.id}/send-setup-link`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "both" }),
    }).then((r) => r.json()) as {
      smsDryRun: boolean;
      smsSent: boolean;
      smsStatus: string;
      emailed: boolean;
      emailDelivered: boolean;
      emailStatus: string;
      emailMessage: string;
    };
    expect(sent.smsDryRun).toBe(true);
    expect(sent.smsSent).toBe(false);
    expect(sent.smsStatus).toBe("dry_run");
    expect(sent.emailed).toBe(false);
    expect(sent.emailDelivered).toBe(false);
    expect(sent.emailStatus).toBe("not_delivered");
    expect(sent.emailMessage.toLowerCase()).toContain("not emailed");
  });
});
