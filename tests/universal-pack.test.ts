import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import WebSocket from "ws";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { runSafetyTriage } from "../src/triage/safetyTriage.js";
import { checkPostcodeServiceArea } from "../src/routing/postcodeRouter.js";
import { UniversalWebhookAdapter } from "../src/integrations/fsm.js";

const CLEANING_CONFIG_PATH = path.resolve("config/cleaning-company-example.json");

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

describe("Universal Industry-Agnostic Engine — Non-HVAC Company (UK Cleaning Business)", () => {
  const openBundles: ReceptionistServerBundle[] = [];

  afterEach(async () => {
    while (openBundles.length > 0) {
      const b = openBundles.pop();
      if (b) {
        await new Promise<void>((resolve) => b.wss.close(() => resolve()));
        await new Promise<void>((resolve) => b.httpServer.close(() => resolve()));
      }
    }
  });

  it("loads general-business pack cleanly with custom services, no HVAC rules, and optional postcode disabled", () => {
    const config = loadConfigFromDisk(CLEANING_CONFIG_PATH);
    expect(config.companyName).toBe("Devon Sparkle Cleaning Ltd");
    expect(config.pack.packId).toBe("general-business");
    expect(config.postcodeRouting.enabled).toBe(false);

    // Postcode check gracefully returns not_required when disabled
    const pc = checkPostcodeServiceArea("Anywhere in Devon", config.postcodeRouting);
    expect(pc.zone).toBe("not_required");

    // Universal 999 life-safety fallback STILL works for any company
    const fire = runSafetyTriage("There is a fire in the building and someone is unconscious", config);
    expect(fire.triggered).toBe(true);
    expect(fire.emergencyNumber).toBe("999");
    expect(fire.blockBooking).toBe(true);

    // Universal PCI card guard STILL works for any company
    const card = runSafetyTriage("Can I pay with my credit card number now?", config);
    expect(card.triggered).toBe(true);
    expect(card.severity).toBe("pci_blocked");
  });

  it("books a cleaning job end-to-end over WebSocket without requiring a postcode, fires universal webhook & renders dashboard", async () => {
    const config = loadConfigFromDisk(CLEANING_CONFIG_PATH);
    const webhook = new UniversalWebhookAdapter(config, { dryRun: true });
    const bundle = createReceptionistServer(config, { dryRun: true, fsm: webhook });
    openBundles.push(bundle);

    await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = bundle.httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/conversation-relay`;

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    ws.send(JSON.stringify({ type: "setup", callSid: "CA_CLEAN_01", from: "+447700900401" }));

    // Ask about pricing -> quotes only configured GBP cleaning prices
    const priceReply = await sendWsAndWait(ws, {
      type: "prompt",
      voicePrompt: "Hi, how much is an end of tenancy clean?",
    });
    expect(String(priceReply.token)).toContain("£195");

    // Book without needing a postcode
    const bookReply = await sendWsAndWait(ws, {
      type: "prompt",
      voicePrompt: "My name is Tom Baker, please book an end of tenancy clean for 2026-12-30",
    });
    expect(String(bookReply.token)).toContain("End of Tenancy Clean");
    expect(String(bookReply.token)).toContain("booked");

    ws.close();
    await new Promise((r) => setTimeout(r, 50));

    // Verify booking, universal webhook payload, caller SMS, and owner job card
    const saved = bundle.store.getCall("CA_CLEAN_01");
    expect(saved?.booked).toBe(true);
    expect(saved?.fsmSynced).toBe(true);
    expect(webhook.sentPayloads.length).toBe(1);
    expect(webhook.sentPayloads[0].serviceRequested).toBe("End of Tenancy Clean");
    expect(bundle.sms.sentLog.some((s) => s.to === "+447700900401" && s.body.includes("Devon Sparkle Cleaning Ltd"))).toBe(true);

    // Verify read-only dashboard HTML renders with the cleaning company & general-business pack
    const dashHtml = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
    expect(dashHtml).toContain("Devon Sparkle Cleaning Ltd");
    expect(dashHtml).toContain("Universal UK Service &amp; General Business");
    expect(dashHtml).toContain("End of Tenancy Clean");
  });

  it("supports 'On the Tools' SMS override (BUSY 2H / OFF) and failover SMS on a non-HVAC company", async () => {
    const config = loadConfigFromDisk(CLEANING_CONFIG_PATH);
    const bundle = createReceptionistServer(config, { dryRun: true });
    openBundles.push(bundle);

    await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = bundle.httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const busy = await fetch(`${baseUrl}/twilio/sms/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: config.ownerMobile, Body: "BUSY 2H" }),
    }).then((r) => r.json()) as { accepted: boolean; state: { active: boolean } };

    expect(busy.accepted).toBe(true);
    expect(busy.state.active).toBe(true);

    const off = await fetch(`${baseUrl}/twilio/sms/incoming`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: config.ownerMobile, Body: "OFF" }),
    }).then((r) => r.json()) as { accepted: boolean; state: { active: boolean } };

    expect(off.accepted).toBe(true);
    expect(off.state.active).toBe(false);
  });
});
