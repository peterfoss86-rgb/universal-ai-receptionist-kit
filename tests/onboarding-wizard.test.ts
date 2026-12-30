import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { DEFAULT_CLIENT_ID } from "../src/dashboard/store.js";

const configPath = path.resolve("config/firm-config.json");

async function startServer(opts: Parameters<typeof createReceptionistServer>[1] = {}) {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, {
    dryRun: true,
    nowProvider: () => new Date("2026-12-24T22:00:00Z"),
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

const completeDraft = {
  companyName: "Harbour Dental Care",
  preset: "dental-clinic",
  ownerMobile: "07700 900123",
  transferNumber: "07700 900124",
  openingHours: { days: [1, 2, 3, 4, 5], start: "08:30", end: "17:30" },
  greeting: "Hello, you're through to Harbour Dental Care. How can I help today?",
  services: [{ name: "Dental Check-up", price: 45, durationMinutes: 20 }],
  ringFirstSeconds: 20,
  twilioNumber: "01634 555111",
};

describe("Guided onboarding wizard, draft gating, and self-setup invites", () => {
  const openBundles: ReceptionistServerBundle[] = [];
  const savedEnv = {
    ADMIN_API_TOKEN: process.env.ADMIN_API_TOKEN,
    SELF_SETUP_RATE_LIMIT: process.env.SELF_SETUP_RATE_LIMIT,
  };

  afterEach(async () => {
    if (savedEnv.ADMIN_API_TOKEN === undefined) delete process.env.ADMIN_API_TOKEN;
    else process.env.ADMIN_API_TOKEN = savedEnv.ADMIN_API_TOKEN;
    if (savedEnv.SELF_SETUP_RATE_LIMIT === undefined) delete process.env.SELF_SETUP_RATE_LIMIT;
    else process.env.SELF_SETUP_RATE_LIMIT = savedEnv.SELF_SETUP_RATE_LIMIT;
    while (openBundles.length) {
      const bundle = openBundles.pop();
      if (bundle) await stopServer(bundle);
    }
  });

  it("renders the tap-through wizard on the dashboard", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    const html = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
    expect(html).toContain("+ Add New Client");
    expect(html).toContain("New client");
    expect(html).toContain("Business name and type");
    expect(html).toContain("Opening hours");
    expect(html).toContain("Services and prices");
    expect(html).toContain("Owner mobile and transfer number");
    expect(html).toContain("Ring-first and greeting");
    expect(html).toContain("Invite customer to set up");
    expect(html).toContain("Go live");
  });

  it("creates a draft from POST /api/onboard, asks friendly questions, then returns go-live details", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);

    const incomplete = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ companyName: "Harbour Dental Care" }),
    });
    expect(incomplete.status).toBe(201);
    const partial = (await incomplete.json()) as {
      complete: boolean;
      status: string;
      clientId: string;
      missing: Array<{ field: string; question: string }>;
    };
    expect(partial.complete).toBe(false);
    expect(partial.status).toBe("draft");
    expect(partial.clientId).toBeTruthy();
    expect(partial.missing.some((row) => row.field === "ownerMobile")).toBe(true);
    expect(partial.missing[0]?.question.toLowerCase()).toMatch(/mobile|business|type/);

    const badPhone = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: partial.clientId, ownerMobile: "123" }),
    });
    expect(badPhone.status).toBe(400);
    const badPhoneJson = (await badPhone.json()) as { error: string };
    expect(badPhoneJson.error).toMatch(/07700 900123/);

    const complete = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: partial.clientId, ...completeDraft }),
    });
    expect(complete.status).toBe(200);
    const ready = (await complete.json()) as {
      complete: boolean;
      status: string;
      clientId: string;
      forwarding: { noAnswerCode: string; busyCode: string; unreachableCode: string; cancelCode: string };
      setupLinkUrl: string;
      testCall: { instructions: string };
    };
    expect(ready.complete).toBe(true);
    expect(ready.status).toBe("draft");
    expect(ready.forwarding.noAnswerCode).toContain("**61*");
    expect(ready.forwarding.busyCode).toContain("**67*");
    expect(ready.forwarding.unreachableCode).toContain("**62*");
    expect(ready.forwarding.cancelCode).toBe("##002#");
    expect(ready.setupLinkUrl).toContain("/setup/");
    expect(ready.testCall.instructions.toLowerCase()).toContain("not live");

    const resumed = await fetch(`${baseUrl}/api/onboard/${ready.clientId}`).then((r) => r.json()) as {
      clientId: string;
      status: string;
    };
    expect(resumed.clientId).toBe(ready.clientId);
    expect(resumed.status).toBe("draft");
  });

  it("keeps existing clients live and stops a draft taking real calls on its own number", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);

    const existing = bundle.store.getClient(DEFAULT_CLIENT_ID);
    expect(existing?.onboardingStatus).toBeUndefined();

    const liveXml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900301", To: "+447700900900", CallSid: "CA_DEFAULT_LIVE" }),
    }).then((r) => r.text());
    expect(liveXml).toContain("Torbay Heating");

    const created = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(completeDraft),
    }).then((r) => r.json()) as { clientId: string; status: string };
    expect(created.status).toBe("draft");

    const draftXml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900302", To: "+441634555111", CallSid: "CA_DRAFT" }),
    }).then((r) => r.text());
    expect(draftXml).toContain("not switched on yet");
    expect(draftXml).not.toContain("Harbour Dental Care");

    const live = await fetch(`${baseUrl}/api/clients/${created.clientId}/go-live`, { method: "POST" }).then((r) => r.json()) as {
      status: string;
    };
    expect(live.status).toBe("live");

    const afterLive = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900303", To: "+441634555111", CallSid: "CA_LIVE" }),
    }).then((r) => r.text());
    expect(afterLive).not.toContain("not switched on yet");
    expect(afterLive).toContain("Harbour Dental Care");

    const undone = await fetch(`${baseUrl}/api/clients/${created.clientId}/undo-go-live`, { method: "POST" }).then((r) => r.json()) as {
      status: string;
    };
    expect(undone.status).toBe("draft");
    const afterUndo = await fetch(`${baseUrl}/twilio/voice/incoming`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+447700900304", To: "+441634555111", CallSid: "CA_UNDO" }),
    }).then((r) => r.text());
    expect(afterUndo).toContain("not switched on yet");
  });

  it("protects onboarding admin routes and keeps customer invite pages free of dashboard data", async () => {
    process.env.ADMIN_API_TOKEN = "test-admin-token";
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);

    expect((await fetch(`${baseUrl}/api/onboard`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/onboard/invites`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);

    const inviteRes = await fetch(`${baseUrl}/api/onboard/invites`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-admin-token" },
      body: JSON.stringify({ companyName: "Invite Salon" }),
    });
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as { inviteUrl: string; inviteId: string; clientId: string };
    const token = invite.inviteUrl.split("/self-setup/")[1];

    const page = await fetch(`${baseUrl}/self-setup/${token}`).then((r) => r.text());
    expect(page).toContain("Set up your receptionist");
    expect(page).not.toContain("ADMIN_API_TOKEN");
    expect(page).not.toContain("test-admin-token");
    expect(page).not.toContain("/dashboard");
    expect(page).not.toContain("Torbay Heating");

    const other = await fetch(`${baseUrl}/api/clients`, { headers: { authorization: "Bearer test-admin-token" } }).then((r) => r.json()) as {
      clients: Array<{ id: string }>;
    };
    expect(other.clients.length).toBeGreaterThan(1);

    const customer = await fetch(`${baseUrl}/api/self-setup/${token}`).then((r) => r.json()) as {
      client: { id: string; companyName: string };
    };
    expect(customer.client.id).toBe(invite.clientId);
    expect(JSON.stringify(customer)).not.toContain("Torbay Heating");
    expect((await fetch(`${baseUrl}/dashboard`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/clients`)).status).toBe(401);
  });

  it("rejects expired, revoked, and cross-client invite use, then reviews and goes live", async () => {
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);

    const first = await fetch(`${baseUrl}/api/onboard/invites`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expiresInHours: 24 }),
    }).then((r) => r.json()) as { inviteUrl: string; inviteId: string; clientId: string };
    const token = first.inviteUrl.split("/self-setup/")[1];

    const second = await fetch(`${baseUrl}/api/onboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...completeDraft, companyName: "Other Garage", twilioNumber: "01634 555222" }),
    }).then((r) => r.json()) as { clientId: string };

    const submit = await fetch(`${baseUrl}/api/self-setup/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...completeDraft,
        companyName: "Invite Salon",
        greeting: "Hello, you're through to Invite Salon. How can I help today?",
        twilioNumber: "01634 555333",
        clientId: second.clientId,
        submit: true,
      }),
    });
    expect(submit.status).toBe(200);
    const submitted = (await submit.json()) as { reviewStatus: string; status: string; client: { id: string } };
    expect(submitted.status).toBe("draft");
    expect(submitted.reviewStatus).toBe("awaiting_review");
    expect(submitted.client.id).toBe(first.clientId);
    expect(bundle.store.getClient(second.clientId)?.config.companyName).toBe("Other Garage");
    expect(bundle.store.getClient(first.clientId)?.reviewStatus).toBe("awaiting_review");
    expect(bundle.store.getClient(first.clientId)?.onboardingStatus).toBe("draft");

    const dash = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
    expect(dash).toContain("Awaiting your review");

    const live = await fetch(`${baseUrl}/api/clients/${first.clientId}/go-live`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowNoNumber: true }),
    }).then((r) => r.json()) as {
      status: string;
      client: { reviewStatus?: string };
    };
    expect(live.status).toBe("live");
    expect(live.client.reviewStatus).toBeUndefined();

    await fetch(`${baseUrl}/api/onboard/invites/${first.inviteId}/revoke`, { method: "POST" });
    const revoked = await fetch(`${baseUrl}/api/self-setup/${token}`);
    expect(revoked.status).toBe(410);

    const expiredInvite = await fetch(`${baseUrl}/api/onboard/invites`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expiresInHours: 1 }),
    }).then((r) => r.json()) as { inviteUrl: string; inviteId: string };
    const expiredToken = expiredInvite.inviteUrl.split("/self-setup/")[1];
    const stored = bundle.store.getSelfSetupInvite(expiredInvite.inviteId)!;
    stored.expiresAt = "2020-01-01T00:00:00.000Z";
    bundle.store.saveSelfSetupInvite(stored);
    const expired = await fetch(`${baseUrl}/api/self-setup/${expiredToken}`);
    expect(expired.status).toBe(410);
  });

  it("rate-limits customer self-setup requests", async () => {
    process.env.SELF_SETUP_RATE_LIMIT = "3";
    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    const invite = await fetch(`${baseUrl}/api/onboard/invites`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json()) as { inviteUrl: string };
    const token = invite.inviteUrl.split("/self-setup/")[1];
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await fetch(`${baseUrl}/api/self-setup/${token}`)).status);
    }
    expect(statuses.filter((status) => status === 200).length).toBeGreaterThan(0);
    expect(statuses).toContain(429);
  });
});
