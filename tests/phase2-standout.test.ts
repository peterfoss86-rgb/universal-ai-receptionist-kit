import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { loadConfigFromDisk, loadIndustryPack, resolveConfig } from "../src/config/loader.js";
import { ClaudeConversationClient } from "../src/ai/claudeClient.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { buildConversationRelayTwiml } from "../src/server/twiml.js";

const configPath = path.resolve("config/firm-config.json");
const packsDir = path.resolve("config/packs");

const savedEnv = {
  ADMIN_API_TOKEN: process.env.ADMIN_API_TOKEN,
  ELEVENLABS_VOICE_ID: process.env.ELEVENLABS_VOICE_ID,
  CALL_MODE_OVERRIDE: process.env.CALL_MODE_OVERRIDE,
  NODE_ENV: process.env.NODE_ENV,
};

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function startServer(opts: Parameters<typeof createReceptionistServer>[1] = {}) {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, { dryRun: true, ...opts });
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

describe("Phase 2 — Live-Call Bug Fixes (Bare Name, Filler Rejection, Postcode Recovery)", () => {
  it("replays Peter's exact live call transcript: natural postcode recovery, first-try bare name, and never captures 'Fine'", async () => {
    const { bundle } = await startServer();
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_PETER_REPLAY",
        callerPhone: "+447700900901",
        operatingMode: "direct_ai_override",
      });

      // Turn 1: Issue stated -> asks for postcode
      const t1 = await bundle.orchestrator.handleCallerTurn(
        session,
        "Hi. My boiler keeps switching on and off."
      );
      expect(session.lastAskedField).toBe("postcode");
      expect(session.record.serviceRequested).toBe("Boiler Breakdown Diagnostic");

      // Turn 2: Deepgram mishears TQ1 4AE as CQ148E -> natural clarification, NOT verbatim repeat of Turn 1
      const t2 = await bundle.orchestrator.handleCallerTurn(session, "CQ148E.");
      expect(t2.spokenText).not.toBe(t1.spokenText);
      expect(t2.spokenText.toLowerCase()).toContain("didn't quite catch");
      expect(session.lastAskedField).toBe("postcode");

      // Turn 3: Spaced postcode -> resolves TQ1 4AE and asks for name
      const t3 = await bundle.orchestrator.handleCallerTurn(session, "t q 1 4 a e.");
      expect(session.record.postcode).toBe("TQ1 4AE");
      expect(session.lastAskedField).toBe("callerName");
      expect(t3.spokenText).toContain("TQ1 4AE");

      // Turn 4: Bare name "Peter Foss." -> captured on FIRST try!
      const t4 = await bundle.orchestrator.handleCallerTurn(session, "Peter Foss.");
      expect(session.record.callerName).toBe("Peter Foss");
      expect(t4.spokenText).toContain("Peter Foss");
      expect(t4.spokenText.toLowerCase()).toContain("confirm");
      expect(session.lastAskedField).toBe("callerName");
      await bundle.orchestrator.handleCallerTurn(session, "Yes.");
      expect(session.nameConfirmed).toBe(true);

      // Turn 5: "It's fine." -> NEVER overwrites or extracts "Fine" as a name
      await bundle.orchestrator.handleCallerTurn(session, "It's fine.");
      expect(session.record.callerName).toBe("Peter Foss");
    } finally {
      await stopServer(bundle);
    }
  });

  it("rejects filler words ('It's fine.', 'Okay', 'Yes', 'Test') as names and accepts bare/exclaimed names ('Oh my god. Peter Foss.', 'Dave')", async () => {
    const { bundle } = await startServer();
    try {
      expect(bundle.orchestrator.extractName("It's fine.", "callerName")).toBeUndefined();
      expect(bundle.orchestrator.extractName("It's fine.", null)).toBeUndefined();
      expect(bundle.orchestrator.extractName("Okay", "callerName")).toBeUndefined();
      expect(bundle.orchestrator.extractName("Yes", "callerName")).toBeUndefined();
      expect(bundle.orchestrator.extractName("Test", "callerName")).toBeUndefined();

      expect(bundle.orchestrator.extractName("Peter Foss.", "callerName")).toBe("Peter Foss");
      expect(bundle.orchestrator.extractName("Peter", "callerName")).toBe("Peter");
      expect(bundle.orchestrator.extractName("Oh my god. Peter Foss.", "callerName")).toBe("Peter Foss");
      expect(bundle.orchestrator.extractName("Dave", "callerName")).toBe("Dave");
    } finally {
      await stopServer(bundle);
    }
  });

  it("sends SMS postcode fallback link after 2 failed postcode attempts and advances cleanly", async () => {
    const { bundle } = await startServer();
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_PC_FALLBACK",
        callerPhone: "+447700900902",
        operatingMode: "direct_ai_override",
      });
      await bundle.orchestrator.handleCallerTurn(session, "Need a boiler service");
      await bundle.orchestrator.handleCallerTurn(session, "CQ148E.");
      const t3 = await bundle.orchestrator.handleCallerTurn(session, "ZZ9999.");
      expect(session.postcodeSmsFallbackSent).toBe(true);
      expect(t3.spokenText.toLowerCase()).toContain("texted you a quick link");
      expect(session.lastAskedField).toBe("callerName");
      expect(bundle.sms.sentLog.some((s) => s.body.includes("/upload/CA_PC_FALLBACK?mode=postcode"))).toBe(true);
    } finally {
      await stopServer(bundle);
    }
  });
});

describe("Phase 2 — Anthropic Claude UK Conversation Brain & Safety Precedence", () => {
  it("handles natural UK reply, angry-caller de-escalation, and triggers warm transfer via mocked Anthropic API", async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                spokenText:
                  "I'm really sorry you've been left in the cold, Peter — let's get this sorted for you right away. I'm putting you through to Peter at Torbay Heating now.",
                extractedFields: {
                  callerName: "Peter Foss",
                  postcode: "TQ1 4AE",
                  service: "Boiler Breakdown & Diagnostic",
                  issue: "No heating for two days, very frustrated",
                },
                sentiment: "angry",
                angerLevel: "angry",
                intent: "urgent_transfer",
                triggerWarmTransfer: true,
                readyToBook: false,
                endCall: false,
                nextAskedField: null,
              }),
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const claudeClient = new ClaudeConversationClient({
      apiKey: "test-anthropic-key",
      fetchImpl: mockFetch,
    });

    const { bundle } = await startServer({ claudeClient });
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_CLAUDE_ANGRY",
        callerPhone: "+447700900903",
        operatingMode: "direct_ai_override",
      });

      const out = await bundle.orchestrator.handleCallerTurn(
        session,
        "This is ridiculous, I'm Peter Foss in TQ1 4AE and my combi has been dead for two days!"
      );

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(out.spokenText).toContain("really sorry");
      expect(out.triggerWarmTransfer).toBe(true);
      expect(session.record.angerLevel).toBe("angry");
      expect(session.record.deescalationTriggered).toBe(true);
      expect(session.record.callerName).toBe("Peter Foss");
      expect(session.record.postcode).toBe("TQ1 4AE");
      expect(session.record.category).toBe("Urgent");
    } finally {
      await stopServer(bundle);
    }
  });

  it("runs deterministic safety triage BEFORE Claude (gas smell never even calls Claude)", async () => {
    const mockFetch = vi.fn();
    const claudeClient = new ClaudeConversationClient({
      apiKey: "test-anthropic-key",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const { bundle } = await startServer({ claudeClient });
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_SAFETY_FIRST",
        callerPhone: "+447700900904",
        operatingMode: "direct_ai_override",
      });

      const out = await bundle.orchestrator.handleCallerTurn(
        session,
        "Help, I can smell gas in the kitchen right now!"
      );
      expect(mockFetch).not.toHaveBeenCalled();
      expect(out.spokenText).toContain("0800 111 999");
      expect(out.endCall).toBe(true);
      expect(session.record.category).toBe("Safety Redirect");
    } finally {
      await stopServer(bundle);
    }
  });

  it("falls back gracefully to rule-based engine when Anthropic API errors or times out", async () => {
    const failingFetch = vi.fn(async () => new Response("Internal error", { status: 500 })) as unknown as typeof fetch;
    const claudeClient = new ClaudeConversationClient({
      apiKey: "test-anthropic-key",
      fetchImpl: failingFetch,
    });

    const { bundle } = await startServer({ claudeClient });
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_CLAUDE_FALLBACK",
        callerPhone: "+447700900905",
        operatingMode: "direct_ai_override",
      });

      const out = await bundle.orchestrator.handleCallerTurn(
        session,
        "Hi my boiler is playing up"
      );
      expect(failingFetch).toHaveBeenCalledTimes(1);
      expect(out.spokenText.toLowerCase()).toContain("postcode");
      expect(out.endCall).toBe(false);
    } finally {
      await stopServer(bundle);
    }
  });
});

describe("Phase 2 — Warm Transfer, Photo Upload, URL Importer, Packs & Dashboard", () => {
  it("handles warm transfer whisper & decision (1 = bridge conference, 2 = priority callback)", async () => {
    const { bundle, baseUrl } = await startServer();
    try {
      bundle.store.upsertCall({
        callSid: "CA_WARM_1",
        callerPhone: "+447700900906",
        callerName: "Jane Doe",
        startedAt: new Date().toISOString(),
        durationSeconds: 30,
        category: "Urgent",
        safetyAlerts: [],
        extractedFields: {},
        booked: false,
        transcript: [],
        smsSentIds: [],
        fsmSynced: false,
        estimatedCostGbp: 0.04,
      });

      const whisperRes = await fetch(
        `${baseUrl}/twilio/transfer/whisper?callSid=CA_WARM_1&callerName=Jane&postcode=TQ1+4AE&summary=Burst+pipe&conference=warm_CA_WARM_1`,
        { method: "POST" }
      );
      expect(whisperRes.status).toBe(200);
      const whisperXml = await whisperRes.text();
      expect(whisperXml).toContain("Press 1 to accept");
      expect(whisperXml).toContain("warm_CA_WARM_1");

      const acceptRes = await fetch(
        `${baseUrl}/twilio/transfer/decision?callSid=CA_WARM_1&conference=warm_CA_WARM_1`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ Digits: "1" }),
        }
      );
      const acceptXml = await acceptRes.text();
      expect(acceptXml).toContain("<Conference");
      expect(bundle.store.getCall("CA_WARM_1")?.warmTransferStatus).toBe("accepted");

      const declineRes = await fetch(
        `${baseUrl}/twilio/transfer/decision?callSid=CA_WARM_1&callerPhone=%2B447700900906`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ Digits: "2" }),
        }
      );
      const declineXml = await declineRes.text();
      expect(declineXml).toContain("priority callback");
      expect(bundle.store.getCall("CA_WARM_1")?.warmTransferStatus).toBe("declined");
    } finally {
      await stopServer(bundle);
    }
  });

  it("serves GET /upload/:callSid, accepts POST photo + postcode, and renders KPIs & badges on /dashboard", async () => {
    const { bundle, baseUrl } = await startServer();
    try {
      // Seed a booked call and a spam call + angry call
      bundle.store.upsertCall({
        callSid: "CA_UPLOAD_1",
        callerPhone: "+447700900907",
        callerName: "Peter Foss",
        startedAt: new Date().toISOString(),
        durationSeconds: 90,
        category: "Booked",
        safetyAlerts: [],
        serviceRequested: "Annual Boiler Service",
        extractedFields: {},
        booked: true,
        bookingId: "BK_999",
        transcript: [],
        smsSentIds: [],
        fsmSynced: true,
        estimatedCostGbp: 0.12,
        angerLevel: "angry",
        deescalationTriggered: true,
      });
      bundle.store.upsertCall({
        callSid: "CA_SPAM_1",
        callerPhone: "+447700900908",
        startedAt: new Date().toISOString(),
        durationSeconds: 10,
        category: "Spam",
        safetyAlerts: [],
        extractedFields: {},
        booked: false,
        transcript: [],
        smsSentIds: [],
        fsmSynced: false,
        estimatedCostGbp: 0.01,
      });

      const getRes = await fetch(`${baseUrl}/upload/CA_UPLOAD_1`);
      expect(getRes.status).toBe(200);
      const getHtml = await getRes.text();
      expect(getHtml).toContain("Torbay Heating");
      expect(getHtml).toContain('type="file"');

      const tinyPngB64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const postRes = await fetch(`${baseUrl}/upload/CA_UPLOAD_1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          filename: "boiler-fault.png",
          mimeType: "image/png",
          dataBase64: tinyPngB64,
          postcode: "TQ1 4AE",
          address: "14 High Street",
          note: "F28 fault code",
        }),
      });
      expect(postRes.status).toBe(200);
      const postJson = (await postRes.json()) as { ok: boolean; photoCount: number; postcode: string };
      expect(postJson.ok).toBe(true);
      expect(postJson.photoCount).toBe(1);
      expect(postJson.postcode).toBe("TQ1 4AE");

      const dashRes = await fetch(`${baseUrl}/dashboard`);
      expect(dashRes.status).toBe(200);
      const dashHtml = await dashRes.text();
      expect(dashHtml).toContain("Est. Recovered Revenue");
      expect(dashHtml).toContain("Spam Blocked");
      expect(dashHtml).toContain("Angry — De-escalated");
      expect(dashHtml).toContain("1 photo");
    } finally {
      await stopServer(bundle);
    }
  });

  it("enforces admin auth, blocks SSRF, and extracts draft-only config on POST /api/setup/import-url", async () => {
    process.env.ADMIN_API_TOKEN = "secret-admin-token-123";
    const mockHtml = `<!doctype html>
      <html>
        <head><title>Devon Dental Care | Torquay</title></head>
        <body>
          <h1>Devon Dental Care</h1>
          <p>Open Monday to Friday 8:30am - 5:30pm</p>
          <ul>
            <li>New Patient Check-up - £65</li>
            <li>Hygienist Scale &amp; Polish - £85</li>
          </ul>
          <h2>Do you offer same-day emergency appointments?</h2>
        </body>
      </html>`;

    const { bundle, baseUrl } = await startServer({
      urlImporterOptions: {
        dnsLookup: async (host) =>
          host === "private.example"
            ? [{ address: "10.0.0.5", family: 4 }]
            : [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: (async () => new Response(mockHtml, { status: 200 })) as unknown as typeof fetch,
      },
    });

    try {
      // Unauthenticated -> 401
      const unauth = await fetch(`${baseUrl}/api/setup/import-url`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://devondental.co.uk" }),
      });
      expect(unauth.status).toBe(401);

      const authHeaders = {
        "content-type": "application/json",
        authorization: "Bearer secret-admin-token-123",
      };

      // SSRF blocked targets -> 400
      for (const badUrl of [
        "http://localhost:3080/health",
        "http://127.0.0.1/admin",
        "http://169.254.169.254/latest/meta-data/",
        "file:///etc/passwd",
        "https://private.example/",
      ]) {
        const ssrfRes = await fetch(`${baseUrl}/api/setup/import-url`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ url: badUrl }),
        });
        expect(ssrfRes.status).toBe(400);
      }

      // Valid public website -> draft_awaiting_owner_approval
      const okRes = await fetch(`${baseUrl}/api/setup/import-url`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ url: "https://devondental.co.uk" }),
      });
      expect(okRes.status).toBe(200);
      const draft = (await okRes.json()) as {
        status: string;
        draft: { companyName: string; services: Array<{ name: string; fixedPriceGbp?: number }>; faqs: string[] };
      };
      expect(draft.status).toBe("draft_awaiting_owner_approval");
      expect(draft.draft.companyName).toBe("Devon Dental Care");
      expect(draft.draft.services.some((s) => s.fixedPriceGbp === 65)).toBe(true);
      expect(draft.draft.faqs.length).toBeGreaterThan(0);
    } finally {
      await stopServer(bundle);
    }
  });

  it("supports ELEVENLABS_VOICE_ID and CALL_MODE_OVERRIDE=ai_first overrides", async () => {
    process.env.ELEVENLABS_VOICE_ID = "jasper_uk_voice_v4";
    process.env.CALL_MODE_OVERRIDE = "ai_first";

    const businessHours = new Date("2026-12-24T10:30:00Z"); // Normally overflow
    const { bundle, config, baseUrl } = await startServer({ nowProvider: () => businessHours });
    try {
      const twiml = buildConversationRelayTwiml(config, { wsUrl: "wss://example.com/conversation-relay" });
      expect(twiml).toContain('voice="jasper_uk_voice_v4"');

      const incoming = await fetch(`${baseUrl}/twilio/voice/incoming`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ From: "+447700900909" }),
      }).then((r) => r.text());
      expect(incoming).toContain("<ConversationRelay");
      expect(incoming).toContain('voice="jasper_uk_voice_v4"');
    } finally {
      await stopServer(bundle);
    }
  });

  it("loads all 5 new universal UK industry packs cleanly via loader.ts", () => {
    const baseCompany = loadConfigFromDisk(configPath);
    const newPacks = ["dental-uk", "legal-uk", "salon-uk", "garage-uk", "estate-agent-uk"];
    for (const packId of newPacks) {
      const pack = loadIndustryPack(packId, packsDir);
      expect(pack.packId).toBe(packId);
      expect(pack.safetyRules.length).toBeGreaterThan(0);
      const resolved = resolveConfig({ ...baseCompany, industryPack: packId }, pack);
      expect(resolved.pack.packId).toBe(packId);
      expect(resolved.mergedSafetyRules.length).toBeGreaterThan(0);
    }
  });

  it("never sends an invalid type: 'ack' frame on ConversationRelay interrupt", async () => {
    const { bundle, wsUrl } = await startServer();
    const ws = new WebSocket(wsUrl);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      const frames: Record<string, unknown>[] = [];
      ws.on("message", (raw) => {
        frames.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
      });

      ws.send(JSON.stringify({ type: "setup", callSid: "CA_NO_ACK", from: "+447700900910" }));
      ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Hi there..." }));
      await new Promise((r) => setTimeout(r, 100));

      expect(frames.some((f) => f.type === "ack")).toBe(false);
    } finally {
      ws.close();
      await stopServer(bundle);
    }
  });
});
