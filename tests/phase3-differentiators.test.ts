import { describe, expect, it } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { detectSpamOrSalesCall } from "../src/triage/safetyTriage.js";
import { detectCallerSentiment } from "../src/triage/callerSentiment.js";
import { buildOwnerSummarySms } from "../src/dashboard/ownerSummary.js";
import { calculateClientRoi } from "../src/dashboard/roi.js";
import { DEFAULT_CLIENT_ID } from "../src/dashboard/store.js";
import type { CallRecord, ClientProfile } from "../src/types/index.js";
import { ClaudeConversationClient } from "../src/ai/claudeClient.js";

const configPath = path.resolve("config/firm-config.json");
const MONTH = "2026-12";
const NOW = new Date("2026-12-25T22:00:00Z");

async function startServer(opts: Parameters<typeof createReceptionistServer>[1] = {}) {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, {
    dryRun: true,
    nowProvider: () => NOW,
    ...opts,
  });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return {
    bundle,
    config,
    baseUrl: `http://127.0.0.1:${port}`,
  };
}

async function stopServer(bundle: ReceptionistServerBundle) {
  await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
  await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
}

function sampleCall(partial: Partial<CallRecord> & Pick<CallRecord, "callSid" | "callerPhone">): CallRecord {
  return {
    startedAt: NOW.toISOString(),
    durationSeconds: 40,
    category: "Booked",
    safetyAlerts: [],
    extractedFields: {},
    booked: false,
    transcript: [],
    smsSentIds: [],
    fsmSynced: false,
    estimatedCostGbp: 0.08,
    ...partial,
  };
}

describe("Phase 3 — spam blocklist, sales transcripts, and spam_blocked handling", () => {
  it("detects PPI, solar panel, and Google listing sales transcripts", () => {
    expect(detectSpamOrSalesCall("Hi, I'm calling about your PPI claim refund").isSpam).toBe(true);
    expect(detectSpamOrSalesCall("We can fit solar panels on a free government grant").isSpam).toBe(true);
    expect(detectSpamOrSalesCall("Please claim your Google listing and Google business profile").isSpam).toBe(
      true
    );
    expect(detectSpamOrSalesCall("My boiler is not working in TQ1 4AE").isSpam).toBe(false);
  });

  it("does not treat genuine customers as spam just because they mention Google, solar, or marketing", () => {
    expect(
      detectSpamOrSalesCall("I found you on your Google listing, my boiler is broken").isSpam
    ).toBe(false);
    expect(detectSpamOrSalesCall("Can you quote me to install solar panels?").isSpam).toBe(false);
    expect(
      detectSpamOrSalesCall("I run a marketing agency and my heating has broken").isSpam
    ).toBe(false);
    expect(
      detectSpamOrSalesCall("I found you on the first page of Google, my boiler's leaking").isSpam
    ).toBe(false);
    expect(
      detectSpamOrSalesCall("I was wondering if we can get solar panels fitted").isSpam
    ).toBe(false);
    expect(
      detectSpamOrSalesCall("My son works in lead generation, but I need a plumber").isSpam
    ).toBe(false);
    expect(
      detectSpamOrSalesCall("I'm an energy broker and my radiator is cold").isSpam
    ).toBe(false);
  });

  it("still flags clear pitches aimed at the business", () => {
    expect(
      detectSpamOrSalesCall("We can get your business on the first page of Google").isSpam
    ).toBe(true);
    expect(
      detectSpamOrSalesCall("We're offering free solar panels under a government scheme").isSpam
    ).toBe(true);
    expect(
      detectSpamOrSalesCall("I'm calling from a lead generation agency to offer you more enquiries").isSpam
    ).toBe(true);
    expect(
      detectSpamOrSalesCall("Hello, we noticed your website and want to offer an SEO package for first page of Google rankings.").isSpam
    ).toBe(true);
  });

  it("still ends actual cold-sales calls and keeps explicit blocklist behaviour", async () => {
    const { bundle, baseUrl } = await startServer();
    try {
      const genuineGoogle = bundle.orchestrator.createSession({
        callSid: "CA_GENUINE_GOOGLE",
        callerPhone: "+447700900811",
        operatingMode: "direct_ai_override",
        clientId: DEFAULT_CLIENT_ID,
      });
      const googleTurn = await bundle.orchestrator.handleCallerTurn(
        genuineGoogle,
        "I found you on your Google listing, my boiler is broken"
      );
      expect(googleTurn.endCall).toBe(false);
      expect(genuineGoogle.record.category).not.toBe("Spam");
      expect(genuineGoogle.record.category).not.toBe("spam_blocked");

      const genuineSolar = bundle.orchestrator.createSession({
        callSid: "CA_GENUINE_SOLAR",
        callerPhone: "+447700900812",
        operatingMode: "direct_ai_override",
        clientId: DEFAULT_CLIENT_ID,
      });
      const solarTurn = await bundle.orchestrator.handleCallerTurn(
        genuineSolar,
        "Can you quote me to install solar panels?"
      );
      expect(solarTurn.endCall).toBe(false);
      expect(genuineSolar.record.category).not.toBe("Spam");

      const genuineAgency = bundle.orchestrator.createSession({
        callSid: "CA_GENUINE_AGENCY",
        callerPhone: "+447700900813",
        operatingMode: "direct_ai_override",
        clientId: DEFAULT_CLIENT_ID,
      });
      const agencyTurn = await bundle.orchestrator.handleCallerTurn(
        genuineAgency,
        "I run a marketing agency and my heating has broken"
      );
      expect(agencyTurn.endCall).toBe(false);
      expect(genuineAgency.record.category).not.toBe("Spam");

      for (const [callSid, phone, utterance] of [
        ["CA_GENUINE_FIRST_PAGE", "+447700900821", "I found you on the first page of Google, my boiler's leaking"],
        ["CA_GENUINE_SOLAR_FIT", "+447700900822", "I was wondering if we can get solar panels fitted"],
        ["CA_GENUINE_LEADGEN", "+447700900823", "My son works in lead generation, but I need a plumber"],
        ["CA_GENUINE_BROKER", "+447700900824", "I'm an energy broker and my radiator is cold"],
      ] as const) {
        const session = bundle.orchestrator.createSession({
          callSid,
          callerPhone: phone,
          operatingMode: "direct_ai_override",
          clientId: DEFAULT_CLIENT_ID,
        });
        const turn = await bundle.orchestrator.handleCallerTurn(session, utterance);
        expect(turn.endCall).toBe(false);
        expect(session.record.category).not.toBe("Spam");
        expect(session.record.category).not.toBe("spam_blocked");
      }

      const pitch = bundle.orchestrator.createSession({
        callSid: "CA_PITCH_GOOGLE",
        callerPhone: "+447700900825",
        operatingMode: "direct_ai_override",
        clientId: DEFAULT_CLIENT_ID,
      });
      const pitchTurn = await bundle.orchestrator.handleCallerTurn(
        pitch,
        "We can get your business on the first page of Google"
      );
      expect(pitchTurn.endCall).toBe(true);
      expect(pitch.record.category).toBe("Spam");

      const sales = bundle.orchestrator.createSession({
        callSid: "CA_COLD_SALES",
        callerPhone: "+447700900814",
        operatingMode: "direct_ai_override",
        clientId: DEFAULT_CLIENT_ID,
      });
      const salesTurn = await bundle.orchestrator.handleCallerTurn(
        sales,
        "Hello, we noticed your website and want to offer an SEO package for first page of Google rankings."
      );
      expect(salesTurn.endCall).toBe(true);
      expect(sales.record.category).toBe("Spam");

      const client = bundle.store.getDefaultClient()!;
      bundle.store.addSpamNumber(client.id, "+447700900815");
      const blockedXml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ From: "+447700900815", CallSid: "CA_BLOCKLIST_KEEP" }),
      }).then((r) => r.text());
      expect(blockedXml).toContain("<Hangup");
      expect(bundle.store.getCall("CA_BLOCKLIST_KEEP")?.category).toBe("spam_blocked");
    } finally {
      await stopServer(bundle);
    }
  });

  it("ends a blocklisted incoming call as spam_blocked without owner alerts or genuine leads", async () => {
    const { bundle, baseUrl, config } = await startServer();
    try {
      const created = await fetch(`${baseUrl}/api/clients`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          companyName: "Spam Guard Plumbing",
          preset: "heating-plumbing",
          ownerPhone: "07700900111",
          spamBlocklist: ["07700 900222"],
        }),
      }).then((r) => r.json()) as { client: { id: string; spamGuardEnabled: boolean; spamBlocklist: string[] } };

      expect(created.client.spamGuardEnabled).toBe(true);
      expect(created.client.spamBlocklist).toContain("+447700900222");

      await fetch(`${baseUrl}/api/clients/${created.client.id}/set-demo`, { method: "POST" });

      const xml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          From: "+447700900222",
          CallSid: "CA_SPAM_BLOCK_1",
        }),
      }).then((r) => r.text());

      expect(xml).toContain("We are not able to take this call");
      expect(xml).toContain("<Hangup");
      expect(xml).not.toContain("<ConversationRelay");

      const record = bundle.store.getCall("CA_SPAM_BLOCK_1");
      expect(record?.category).toBe("spam_blocked");
      expect(record?.spamBlocked).toBe(true);
      expect(bundle.store.getUnbookedLeads().some((c) => c.callSid === "CA_SPAM_BLOCK_1")).toBe(false);
      expect(bundle.sms.sentLog.filter((s) => s.to === config.ownerMobile || s.purpose === "owner_job_card")).toHaveLength(
        0
      );
    } finally {
      await stopServer(bundle);
    }
  });

  it("blocks spam SMS and still lets a genuine caller through when the guard is on", async () => {
    const { bundle, baseUrl } = await startServer();
    try {
      const client = bundle.store.getDefaultClient()!;
      bundle.store.addSpamNumber(client.id, "+447700900333");

      const smsRes = await fetch(`${baseUrl}/twilio/sms/incoming`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          From: "+447700900333",
          Body: "Claim your Google listing today",
          MessageSid: "SM_SPAM_2",
        }),
      });
      const smsJson = (await smsRes.json()) as { spamBlocked?: boolean };
      expect(smsJson.spamBlocked).toBe(true);
      expect(bundle.store.getCall("SM_SPAM_2")?.category).toBe("spam_blocked");

      const genuine = await fetch(`${baseUrl}/twilio/voice/incoming`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ From: "+447700900444", CallSid: "CA_GENUINE_1" }),
      }).then((r) => r.text());
      expect(genuine).toContain("<ConversationRelay");
    } finally {
      await stopServer(bundle);
    }
  });

  it("lets a blocklisted number through when spamGuardEnabled is false", async () => {
    const { bundle, baseUrl } = await startServer();
    try {
      const client = bundle.store.getDefaultClient()!;
      await fetch(`${baseUrl}/api/clients/${client.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          spamGuardEnabled: false,
          spamBlocklist: ["+447700900556"],
        }),
      });

      const xml = await fetch(`${baseUrl}/twilio/voice/incoming`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ From: "+447700900556", CallSid: "CA_GUARD_OFF" }),
      }).then((r) => r.text());
      expect(xml).toContain("<ConversationRelay");
      expect(bundle.store.getCall("CA_GUARD_OFF")).toBeUndefined();
    } finally {
      await stopServer(bundle);
    }
  });

  it("blocks a spam number from a dashboard call row and lists it on the client", async () => {
    const { bundle, baseUrl } = await startServer();
    try {
      bundle.store.upsertCall(
        sampleCall({
          callSid: "CA_BLOCK_ROW",
          callerPhone: "+447700900666",
          clientId: DEFAULT_CLIENT_ID,
          category: "Callback Needed",
        })
      );

      const dash = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
      expect(dash).toContain("Block Spam Number");

      const blocked = await fetch(`${baseUrl}/api/calls/CA_BLOCK_ROW/block-spam`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(blocked.status).toBe(200);
      const json = (await blocked.json()) as { client: { spamBlocklist: string[] } };
      expect(json.client.spamBlocklist).toContain("+447700900666");
      expect(bundle.store.getCall("CA_BLOCK_ROW")?.category).toBe("spam_blocked");
      expect(bundle.store.getCall("CA_BLOCK_ROW")?.priorityEscalation).toBe(false);
      expect(bundle.store.getCall("CA_BLOCK_ROW")?.ownerSummarySms).toBeUndefined();

      const editHtml = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
      expect(editHtml).toContain("Blocked spam numbers");
      expect(editHtml).toContain("+447700900666");
    } finally {
      await stopServer(bundle);
    }
  });
});

describe("Phase 3 — angry / urgent sentiment and priority escalation", () => {
  it("flags UK frustration and urgent vulnerability cues", () => {
    const frustrated = detectCallerSentiment({ utterance: "This is ridiculous, I want to speak to the manager" });
    expect(frustrated.callerSentiment).toBe("frustrated");
    expect(frustrated.priorityEscalation).toBe(true);

    const complaint = detectCallerSentiment({ utterance: "I am furious and I want to make a complaint" });
    expect(complaint.priorityEscalation).toBe(true);

    const urgent = detectCallerSentiment({
      utterance: "There is a gas leak and no heating with a baby in the house",
    });
    expect(urgent.callerSentiment).toBe("urgent");
    expect(urgent.priorityEscalation).toBe(true);

    const flood = detectCallerSentiment({ utterance: "The kitchen is flooding and my elderly mum is here" });
    expect(flood.callerSentiment).toBe("urgent");
  });

  it("stores callerSentiment and priorityEscalation from Claude structured output", async () => {
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                spokenText: "I'm really sorry you're dealing with that — let's get this sorted right away.",
                extractedFields: { callerName: "Pat", issue: "No heating with elderly parent" },
                sentiment: "frustrated",
                angerLevel: "frustrated",
                callerSentiment: "urgent",
                priorityEscalation: true,
                intent: "urgent_transfer",
                triggerWarmTransfer: true,
                readyToBook: false,
                endCall: false,
              }),
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as unknown as typeof fetch;

    const { bundle } = await startServer({
      claudeClient: new ClaudeConversationClient({ apiKey: "test-key", fetchImpl: mockFetch }),
    });
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_PRIORITY_1",
        callerPhone: "+447700900777",
        operatingMode: "direct_ai_override",
        clientId: DEFAULT_CLIENT_ID,
      });
      await bundle.orchestrator.handleCallerTurn(
        session,
        "No heating and my elderly mum is freezing, this is a complaint"
      );
      expect(session.record.callerSentiment).toBe("urgent");
      expect(session.record.priorityEscalation).toBe(true);
    } finally {
      await stopServer(bundle);
    }
  });

  it("shows the red Priority / Frustrated badge on the dashboard", async () => {
    const { bundle, baseUrl } = await startServer();
    try {
      bundle.store.upsertCall(
        sampleCall({
          callSid: "CA_BADGE_1",
          callerPhone: "+447700900778",
          callerName: "Sam Patel",
          category: "Urgent",
          callerSentiment: "frustrated",
          priorityEscalation: true,
          angerLevel: "angry",
          deescalationTriggered: true,
        })
      );
      const html = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
      expect(html).toContain("Priority / Frustrated");
      expect(html).toContain("badge-priority");
    } finally {
      await stopServer(bundle);
    }
  });
});

describe("Phase 3 — owner summary, ROI endpoint, and dashboard script", () => {
  it("builds a plain-English owner summary with priority flag", () => {
    const summary = buildOwnerSummarySms(
      sampleCall({
        callSid: "CA_SUM_1",
        callerPhone: "+447700900123",
        callerName: "Jane Doe",
        companyName: "Torbay Heating & Plumbing Ltd",
        postcode: "TQ1 4AE",
        serviceRequested: "Boiler Breakdown Diagnostic",
        booked: true,
        bookingId: "BK_1",
        extractedFields: { preferredDate: "2026-12-28", preferredTime: "morning" },
        priorityEscalation: true,
        callerSentiment: "frustrated",
      })
    );
    expect(summary).toContain("Torbay Heating");
    expect(summary).toContain("Jane Doe");
    expect(summary).toContain("+447700900123");
    expect(summary).toContain("TQ1 4AE");
    expect(summary).toContain("Boiler Breakdown Diagnostic");
    expect(summary).toContain("Booked 2026-12-28 morning");
    expect(summary).toContain("PRIORITY");
  });

  it("stores ownerSummarySms on finalise and includes priority in the owner alert", async () => {
    const { bundle, config } = await startServer();
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_SUM_FINAL",
        callerPhone: "+447700900124",
        operatingMode: "direct_ai_override",
        clientId: DEFAULT_CLIENT_ID,
        companyName: config.companyName,
      });
      session.record.callerName = "Jane Doe";
      session.record.postcode = "TQ1 4AE";
      session.record.serviceRequested = "Annual Boiler Service";
      session.record.booked = true;
      session.record.bookingId = "BK_SUM";
      session.record.category = "Booked";
      session.record.priorityEscalation = true;
      session.record.callerSentiment = "frustrated";
      const finalised = await bundle.orchestrator.finaliseCall(session);
      expect(finalised.ownerSummarySms).toContain("Jane Doe");
      expect(finalised.ownerSummarySms).toContain("PRIORITY");
      expect(finalised.ownerAlertDryRun).toBe(true);
      const ownerSms = bundle.sms.sentLog.find((s) => s.purpose === "owner_job_card");
      expect(ownerSms?.body).toContain("PRIORITY");
      expect(ownerSms?.body).toContain(finalised.ownerSummarySms ?? "missing");
    } finally {
      await stopServer(bundle);
    }
  });

  it("keeps Safety Redirect ahead of priority escalation in the owner alert header", async () => {
    const { bundle, config } = await startServer();
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_SAFETY_HEADER",
        callerPhone: "+447700900816",
        operatingMode: "direct_ai_override",
        clientId: DEFAULT_CLIENT_ID,
        companyName: config.companyName,
      });
      session.record.category = "Safety Redirect";
      session.record.priorityEscalation = true;
      session.record.callerSentiment = "urgent";
      session.record.serviceRequested = "Gas leak";
      const sent = await bundle.sms.sendOwnerJobCard(session.record);
      expect(sent.body.startsWith("[SAFETY REDIRECT]")).toBe(true);
      expect(sent.body).not.toMatch(/^\[PRIORITY\]/);
    } finally {
      await stopServer(bundle);
    }
  });

  it("calculates monthly ROI from genuine calls, spam, bookings, job value, and fee", async () => {
    const { bundle, baseUrl } = await startServer();
    try {
      const clientRes = await fetch(`${baseUrl}/api/clients`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          companyName: "ROI Heating",
          preset: "heating-plumbing",
          ownerPhone: "07700900125",
          monthlyFeeGbp: 149,
          averageJobValueGbp: 180,
        }),
      });
      const created = (await clientRes.json()) as { client: ClientProfile };
      const client = bundle.store.getClient(created.client.id)!;

      bundle.store.upsertCall(
        sampleCall({
          callSid: "CA_ROI_BOOK",
          callerPhone: "+447700900801",
          clientId: client.id,
          booked: true,
          bookingId: "BK_ROI",
          category: "Booked",
        })
      );
      bundle.store.upsertCall(
        sampleCall({
          callSid: "CA_ROI_LEAD",
          callerPhone: "+447700900802",
          clientId: client.id,
          booked: false,
          category: "Callback Needed",
        })
      );
      bundle.store.upsertCall(
        sampleCall({
          callSid: "CA_ROI_SPAM",
          callerPhone: "+447700900803",
          clientId: client.id,
          booked: false,
          category: "spam_blocked",
          spamBlocked: true,
        })
      );

      const report = calculateClientRoi({
        client,
        calls: bundle.store.listCalls(),
        defaultClientId: DEFAULT_CLIENT_ID,
        now: NOW,
        monthKey: MONTH,
      });
      expect(report.genuineCallsAnswered).toBe(2);
      expect(report.spamBlocked).toBe(1);
      expect(report.bookingsCaptured).toBe(1);
      expect(report.averageJobValueGbp).toBe(180);
      expect(report.estimatedJobValueSavedGbp).toBe(180);
      expect(report.monthlyFeeGbp).toBe(149);
      expect(report.netRoiGbp).toBe(31);
      expect(report.valuesAreEstimates).toBe(true);
      expect(report.usedDefaultAverageJobValue).toBe(true);
      expect(report.usedDefaultMonthlyFee).toBe(true);

      const api = await fetch(`${baseUrl}/api/clients/${client.id}/roi?month=${MONTH}`);
      expect(api.status).toBe(200);
      const apiJson = (await api.json()) as typeof report;
      expect(apiJson.bookingsCaptured).toBe(1);
      expect(apiJson.estimatedJobValueSavedGbp).toBe(180);
      expect(apiJson.netRoiGbp).toBe(31);

      const missing = await fetch(`${baseUrl}/api/clients/does-not-exist/roi`);
      expect(missing.status).toBe(404);

      const defaulted = await fetch(`${baseUrl}/api/clients`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          companyName: "Default Assumptions Shop",
          preset: "general-shop",
          ownerPhone: "07700900126",
          services: [{ name: "Call out", duration: 60 }],
        }),
      }).then((r) => r.json()) as { client: ClientProfile };
      const defaultClient = bundle.store.getClient(defaulted.client.id)!;
      const defaultReport = calculateClientRoi({
        client: defaultClient,
        calls: [],
        defaultClientId: DEFAULT_CLIENT_ID,
        now: NOW,
        monthKey: MONTH,
      });
      expect(defaultReport.usedDefaultAverageJobValue).toBe(true);
      expect(defaultReport.averageJobValueGbp).toBe(180);
      expect(defaultReport.usedDefaultMonthlyFee).toBe(true);
      expect(defaultReport.monthlyFeeGbp).toBe(149);
    } finally {
      await stopServer(bundle);
    }
  });

  it("renders the ROI card, copy summary button, and under-10-minute shop script", async () => {
    const { bundle, baseUrl } = await startServer();
    try {
      bundle.store.upsertCall(
        sampleCall({
          callSid: "CA_DASH_SUM",
          callerPhone: "+447700900804",
          callerName: "Jane Doe",
          companyName: "Torbay Heating & Plumbing Ltd",
          booked: true,
          bookingId: "BK_DASH",
          ownerSummarySms: "Torbay Heating: Jane Doe, +447700900804. Annual Boiler Service. Booking captured.",
          ownerAlertDryRun: true,
        })
      );
      const html = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
      expect(html).toContain("Monthly ROI &amp; Jobs Saved");
      expect(html).toContain("Genuine calls answered");
      expect(html).toContain("figures are estimates");
      expect(html).toContain("Estimated job value saved");
      expect(html).toContain("Estimated net ROI");
      expect(html).toContain("default assumptions of £180 average job value and £149 monthly fee");
      expect(html).toContain("Copy Summary");
      expect(html).toContain("Dry-run alert");
      expect(html).toContain("Under-10-Minute Verbal Shop Script");
      expect(html).toContain("Minute 0–1 (The Hook)");
      expect(html).toContain("How many calls do you miss when you’re on a job or with a customer?");
      expect(html).toContain("Minute 1–4 (60-Second Setup + Live Call)");
      expect(html).toContain("07427 135 413");
      expect(html).toContain("Minute 4–7 (Two-Tier Close)");
      expect(html).toContain("£79 / £300 Missed-Call Text-Back Kit");
      expect(html).toContain("£249–£299 setup");
      expect(html).toContain("Minute 7–10 (Same-Day Go Live)");
      expect(html).toContain("60-Second Setup");
      expect(html).toContain("£99–£199");
    } finally {
      await stopServer(bundle);
    }
  });
});
