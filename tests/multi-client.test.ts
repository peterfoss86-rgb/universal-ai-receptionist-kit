import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { hydrateCompanyConfig } from "../src/clients/hydrate.js";
import { toCompanyConfig } from "../src/config/loader.js";
import { TRADE_PRESETS } from "../src/clients/presets.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { DEFAULT_CLIENT_ID } from "../src/dashboard/store.js";

const configPath = path.resolve("config/firm-config.json");

const OUT_OF_HOURS = new Date("2026-12-24T22:00:00Z");

async function startServer(opts: Parameters<typeof createReceptionistServer>[1] = {}) {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, {
    dryRun: true,
    nowProvider: () => OUT_OF_HOURS,
    ...opts,
  });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return {
    bundle,
    config,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/conversation-relay`,
  };
}

async function stopServer(bundle: ReceptionistServerBundle) {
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

describe("Multi-client wizard, demo switcher, and call routing", () => {
  const openBundles: ReceptionistServerBundle[] = [];
  const tempFiles: string[] = [];

  afterEach(async () => {
    while (openBundles.length > 0) {
      const bundle = openBundles.pop();
      if (bundle) await stopServer(bundle);
    }
    while (tempFiles.length > 0) {
      const file = tempFiles.pop();
      if (file && fs.existsSync(file)) fs.unlinkSync(file);
    }
  });

  it("hydrates omitted CompanyConfig fields from a trade preset so a non-technical user never hits schema errors", () => {
    const template = toCompanyConfig(loadConfigFromDisk(configPath));
    const heating = TRADE_PRESETS.find((p) => p.id === "heating-plumbing");
    expect(heating).toBeTruthy();

    const hydrated = hydrateCompanyConfig({
      input: {
        companyName: "Paignton Plumbing Ltd",
        preset: "heating-plumbing",
        ownerPhone: "07700 900321",
      },
      template,
      sharedTwilioNumber: template.twilioNumber,
    });

    expect(hydrated.companyName).toBe("Paignton Plumbing Ltd");
    expect(hydrated.industryPack).toBe("hvac-uk");
    expect(hydrated.ownerMobile).toBe("+447700900321");
    expect(hydrated.ownerName).toBe("the owner");
    expect(hydrated.businessHours.start).toBe("08:00");
    expect(hydrated.services.some((s) => s.name === "Annual Boiler Service")).toBe(true);
    expect(hydrated.greetingTemplate).toContain("{{companyName}}");
    expect(hydrated.greetingTemplate.toLowerCase()).not.toContain("ai receptionist");
    expect(hydrated.greetingTemplate.toLowerCase()).not.toContain("recorded");
    expect(hydrated.currency).toBe("GBP");
    expect(hydrated.voice.language).toBe("en-GB");
    expect(hydrated.smsTemplates.bookingConfirmed).toContain("{{companyName}}");
  });

  it("seeds the default client, supports CRUD, and returns webhook URLs from the request origin", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);

    const listed = await fetch(`${baseUrl}/api/clients`).then((r) => r.json()) as {
      clients: Array<{ id: string; isDefault: boolean; config: { companyName: string } }>;
      activeDemoClientId: string;
      webhooks: { voiceIncoming: string; voiceStatus: string; smsIncoming: string };
    };
    expect(listed.clients).toHaveLength(1);
    expect(listed.clients[0].id).toBe(DEFAULT_CLIENT_ID);
    expect(listed.clients[0].isDefault).toBe(true);
    expect(listed.activeDemoClientId).toBe(DEFAULT_CLIENT_ID);
    expect(listed.webhooks.voiceIncoming).toBe(`${baseUrl}/twilio/voice/incoming`);
    expect(listed.webhooks.voiceStatus).toBe(`${baseUrl}/twilio/voice/status`);
    expect(listed.webhooks.smsIncoming).toBe(`${baseUrl}/twilio/sms/incoming`);

    const createdRes = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Harbour Barbers",
        preset: "hair-barber",
        ownerName: "Mo Khan",
        ownerPhone: "07427 111222",
        serviceArea: "TQ4 Paignton",
        openingHours: "Mon-Sat 09:00-18:00",
        services: [
          { name: "Skin Fade", price: "£16", duration: "30" },
          { name: "Hot Towel Shave", price: 18, duration: 25 },
        ],
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      client: { id: string; twilioNumber?: string; config: { industryPack: string; ownerMobile: string; services: Array<{ name: string; fixedPriceGbp?: number }> } };
    };
    expect(created.client.twilioNumber).toBeUndefined();
    expect(created.client.config.industryPack).toBe("salon-uk");
    expect(created.client.config.ownerMobile).toBe("+447427111222");
    expect(created.client.config.services[0].fixedPriceGbp).toBe(16);

    const updatedRes = await fetch(`${baseUrl}/api/clients/${created.client.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Harbour Barbers",
        ownerPhone: "07427 111222",
        twilioNumber: "01634 123456",
      }),
    });
    expect(updatedRes.status).toBe(200);
    const updated = (await updatedRes.json()) as { client: { twilioNumber?: string } };
    expect(updated.client.twilioNumber).toBe("+441634123456");

    const clearedRes = await fetch(`${baseUrl}/api/clients/${created.client.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Harbour Barbers",
        ownerPhone: "07427 111222",
        twilioNumber: "",
      }),
    });
    expect(clearedRes.status).toBe(200);
    const cleared = (await clearedRes.json()) as { client: { twilioNumber?: string } };
    expect(cleared.client.twilioNumber).toBeUndefined();

    const missingName = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerPhone: "07700900321" }),
    });
    expect(missingName.status).toBe(400);
    const missingJson = (await missingName.json()) as { error: string };
    expect(missingJson.error.toLowerCase()).toContain("business name");
  });

  it("routes by dedicated To number, then active demo client, then default config", async () => {
    const { bundle, baseUrl, config } = await startServer();
    openBundles.push(bundle);

    const created = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Brixham MOT Centre",
        preset: "garage-mot",
        ownerName: "Lynn Hart",
        ownerPhone: "07700900444",
        twilioNumber: "01392 555000",
      }),
    }).then((r) => r.json()) as { client: { id: string } };

    const dedicatedXml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        From: "+447700900301",
        To: "+441392555000",
        CallSid: "CA_DEDICATED_1",
      }),
    }).then((r) => r.text());
    expect(dedicatedXml).toContain("Brixham MOT Centre");
    expect(dedicatedXml).not.toContain("Torbay Heating");

    const fallbackXml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900302" }),
    }).then((r) => r.text());
    expect(fallbackXml).toContain("Torbay Heating");

    const demoRes = await fetch(`${baseUrl}/api/clients/${created.client.id}/set-demo`, { method: "POST" });
    expect(demoRes.status).toBe(200);

    const demoXml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        From: "+447700900303",
        To: config.twilioNumber,
        CallSid: "CA_DEMO_1",
      }),
    }).then((r) => r.text());
    expect(demoXml).toContain("Brixham MOT Centre");

    const stillDedicated = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        From: "+447700900304",
        To: "+441392555000",
      }),
    }).then((r) => r.text());
    expect(stillDedicated).toContain("Brixham MOT Centre");
  });

  it("answers ConversationRelay as the active demo client and records clientId on the call", async () => {
    const { bundle, baseUrl, wsUrl } = await startServer();
    openBundles.push(bundle);

    const created = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Torquay Dental Care",
        preset: "dental-clinic",
        ownerName: "Priya Shah",
        ownerPhone: "07700900555",
      }),
    }).then((r) => r.json()) as { client: { id: string } };

    await fetch(`${baseUrl}/api/clients/${created.client.id}/set-demo`, { method: "POST" });

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    ws.send(JSON.stringify({ type: "setup", callSid: "CA_DEMO_WS", from: "+447700900777" }));
    const priceReply = await sendWsAndWait(ws, {
      type: "prompt",
      voicePrompt: "Hi, how much is a dental check-up?",
    });
    expect(String(priceReply.token)).toContain("£45");
    ws.close();
    await new Promise((r) => setTimeout(r, 50));

    const saved = bundle.store.getCall("CA_DEMO_WS");
    expect(saved?.clientId).toBe(created.client.id);
    expect(saved?.companyName).toBe("Torquay Dental Care");
  });

  it("resets the demo client to default when the live demo client is deleted", async () => {
    const { bundle, baseUrl, config } = await startServer();
    openBundles.push(bundle);

    const created = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Newton Abbot Electrics",
        preset: "electrician",
        ownerPhone: "07700900666",
      }),
    }).then((r) => r.json()) as { client: { id: string } };

    await fetch(`${baseUrl}/api/clients/${created.client.id}/set-demo`, { method: "POST" });
    const deleted = await fetch(`${baseUrl}/api/clients/${created.client.id}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    const deletedJson = (await deleted.json()) as { activeDemoClientId: string };
    expect(deletedJson.activeDemoClientId).toBe(DEFAULT_CLIENT_ID);

    const xml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900888" }),
    }).then((r) => r.text());
    expect(xml).toContain("Torbay Heating");

    const defaultDelete = await fetch(`${baseUrl}/api/clients/${DEFAULT_CLIENT_ID}`, { method: "DELETE" });
    expect(defaultDelete.status).toBe(400);
  });

  it("persists clients in the JSON store file across server restarts", async () => {
    const storeFilePath = path.join(os.tmpdir(), `receptionist-clients-${Date.now()}.json`);
    tempFiles.push(storeFilePath);

    const first = await startServer({ storeFilePath });
    openBundles.push(first.bundle);
    const created = await fetch(`${first.baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Persisted Salon",
        preset: "hair-barber",
        ownerPhone: "07700900777",
      }),
    }).then((r) => r.json()) as { client: { id: string } };
    await fetch(`${first.baseUrl}/api/clients/${created.client.id}/set-demo`, { method: "POST" });
    await stopServer(first.bundle);
    openBundles.pop();

    const second = await startServer({ storeFilePath });
    openBundles.push(second.bundle);
    const listed = await fetch(`${second.baseUrl}/api/clients`).then((r) => r.json()) as {
      clients: Array<{ id: string; config: { companyName: string } }>;
      activeDemoClientId: string;
    };
    expect(listed.clients.some((c) => c.config.companyName === "Persisted Salon")).toBe(true);
    expect(listed.activeDemoClientId).toBe(created.client.id);
  });

  it("renders dashboard tabs, add-client form, presets, and the in-shop walkthrough", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);

    const html = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
    expect(html).toContain("Live Calls");
    expect(html).toContain("Clients &amp; Add New Client");
    expect(html).toContain("In-Shop Walkthrough");
    expect(html).toContain("+ Add New Client");
    expect(html).toContain("Heating &amp; Plumbing");
    expect(html).toContain("Hair &amp; Barber Shop");
    expect(html).toContain("Garage &amp; MOT");
    expect(html).toContain("Dental / Clinic");
    expect(html).toContain("Electrician");
    expect(html).toContain("General Local Shop");
    expect(html).toContain("60-Second Setup");
    expect(html).toContain("Live Demo on the Spot");
    expect(html).toContain("07427 135 413");
    expect(html).toContain("Missed-Call Text-Back Kit");
    expect(html).toContain("Managed AI Receptionist");
    expect(html).toContain("£79 or £300");
    expect(html).toContain("£99–£199");
    expect(html).toContain("Copy Voice Incoming");
    expect(html).toContain("Test Live on Demo Number");
    expect(html).toContain("Est. Recovered Revenue");
  });

  it("creates a text-back client, routes missed calls to SMS, and upgrades to AI receptionist", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);

    const createdRes = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Paignton Text Back Plumbing",
        preset: "heating-plumbing",
        ownerName: "Chris Dale",
        ownerPhone: "07700900888",
        productTier: "text_back",
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      client: { id: string; productTier: string; config: { companyName: string } };
    };
    expect(created.client.productTier).toBe("text_back");

    const defaulted = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Default Tier Salon",
        preset: "hair-barber",
        ownerPhone: "07700900889",
      }),
    }).then((r) => r.json()) as { client: { productTier: string } };
    expect(defaulted.client.productTier).toBe("ai_receptionist");

    await fetch(`${baseUrl}/api/clients/${created.client.id}/set-demo`, { method: "POST" });
    const textBackXml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        From: "+447700900991",
        CallSid: "CA_TEXTBACK_1",
      }),
    }).then((r) => r.text());
    expect(textBackXml).toContain("Paignton Text Back Plumbing");
    expect(textBackXml).toContain("text message");
    expect(textBackXml).not.toContain("<ConversationRelay");
    expect(
      bundle.sms.sentLog.some(
        (s) => s.to === "+447700900991" && s.purpose === "failover_missed_call"
      ) ||
        bundle.store.getCall("CA_TEXTBACK_1")?.category === "Failover SMS"
    ).toBe(true);
    expect(bundle.store.getCall("CA_TEXTBACK_1")?.clientId).toBe(created.client.id);

    const upgradedRes = await fetch(`${baseUrl}/api/clients/${created.client.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ productTier: "ai_receptionist" }),
    });
    expect(upgradedRes.status).toBe(200);
    const upgraded = (await upgradedRes.json()) as { client: { productTier: string } };
    expect(upgraded.client.productTier).toBe("ai_receptionist");

    const aiXml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900992" }),
    }).then((r) => r.text());
    expect(aiXml).toContain("<ConversationRelay");
    expect(aiXml).toContain("Paignton Text Back Plumbing");
  });

  it("protects /api/clients with the same admin token as other admin routes", async () => {
    const previous = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = "client-admin-token";
    try {
      const { bundle, baseUrl } = await startServer();
      openBundles.push(bundle);
      expect((await fetch(`${baseUrl}/api/clients`)).status).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/clients`, {
            headers: { authorization: "Bearer client-admin-token" },
          })
        ).status
      ).toBe(200);
    } finally {
      if (previous === undefined) delete process.env.ADMIN_API_TOKEN;
      else process.env.ADMIN_API_TOKEN = previous;
    }
  });
});
