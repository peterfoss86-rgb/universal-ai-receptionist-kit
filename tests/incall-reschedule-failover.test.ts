import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import {
  buildClaudeSystemPrompt,
  ClaudeConversationClient,
  type ClaudeTurnContext,
} from "../src/ai/claudeClient.js";
import type { CallRecord } from "../src/types/index.js";

const configPath = path.resolve("config/firm-config.json");
const NOW = new Date("2026-12-25T10:54:00.000Z");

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

function emptyRecord(): CallRecord {
  return {
    callSid: "CA_TEST",
    callerPhone: "+447700900999",
    startedAt: NOW.toISOString(),
    durationSeconds: 0,
    category: "Callback Needed",
    safetyAlerts: [],
    extractedFields: {},
    booked: false,
    transcript: [],
    smsSentIds: [],
    fsmSynced: false,
    estimatedCostGbp: 0,
  };
}

function turnContext(utterance: string, booked = false): ClaudeTurnContext {
  return {
    config: loadConfigFromDisk(configPath),
    utterance,
    record: { ...emptyRecord(), booked },
    lastAskedField: "slot",
    availableSlots: [],
    availabilitySummary: "Monday 28 Dec (2026-12-28): 08:00\nTuesday 29 Dec (2026-12-29): 12:00, 13:00",
  };
}

function toolUseResponse(input: Record<string, unknown>) {
  return new Response(
    JSON.stringify({
      content: [{ type: "tool_use", name: "respond_to_caller", input }],
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function lastUserUtterance(init?: RequestInit): string {
  const body = JSON.parse(String(init?.body ?? "{}")) as {
    messages?: Array<{ role: string; content: string }>;
  };
  const messages = body.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") return messages[i].content;
  }
  return "";
}

function claudeClientFromHandler(
  handler: (utterance: string) => Record<string, unknown>
): ClaudeConversationClient {
  const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
    return toolUseResponse(handler(lastUserUtterance(init)));
  }) as unknown as typeof fetch;
  return new ClaudeConversationClient({ apiKey: "test-anthropic-key", fetchImpl });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Claude prompt and respond_to_caller schema — in-call change of mind", () => {
  it("tells Claude callers can reschedule after booking and forbids premature transfer or hangup", () => {
    const prompt = buildClaudeSystemPrompt(turnContext("oh, change of my mind", true));
    expect(prompt).toContain("even AFTER a slot has already been booked");
    expect(prompt).toContain('intent: "reschedule"');
    expect(prompt).toContain("NEVER set triggerWarmTransfer: true or endCall: true");
    expect(prompt).toContain("triggerWarmTransfer MUST ONLY be true");
    expect(prompt).toContain("endCall MUST ONLY be true");
    expect(prompt).toContain("preferredTime");
    expect(prompt).toContain("Already booked: yes");
  });

  it("parses preferredTime from the respond_to_caller tool payload", async () => {
    const fetchImpl = vi.fn(async () =>
      toolUseResponse({
        spokenText: "Tuesday afternoon is free — shall I move it?",
        extractedFields: { preferredDate: "2026-12-29", preferredTime: "afternoon" },
        sentiment: "neutral",
        angerLevel: "calm",
        intent: "reschedule",
        triggerWarmTransfer: false,
        readyToBook: false,
        endCall: false,
        nextAskedField: "slot",
      })
    ) as unknown as typeof fetch;

    const client = new ClaudeConversationClient({ apiKey: "test-key", fetchImpl });
    const result = await client.generateTurn(turnContext("Tuesday afternoon", true));
    expect(result?.extractedFields.preferredDate).toBe("2026-12-29");
    expect(result?.extractedFields.preferredTime).toBe("afternoon");
    expect(result?.intent).toBe("reschedule");
  });
});

describe("Live call 10:54 UTC — in-call change of mind / reschedule", () => {
  it("books Monday 28th morning then reschedules to Tuesday afternoon without transfer or hangup", async () => {
    const claudeClient = claudeClientFromHandler((utterance) => {
      if (/yes,\s*morning on the 28th/i.test(utterance)) {
        return {
          spokenText: "That's booked for Monday morning the 28th. Anything else?",
          extractedFields: { preferredDate: "2026-12-28", preferredTime: "morning" },
          sentiment: "positive",
          angerLevel: "calm",
          intent: "book",
          triggerWarmTransfer: false,
          readyToBook: true,
          endCall: false,
          nextAskedField: null,
        };
      }
      if (/change of my mind/i.test(utterance) && /tuesday afternoon/i.test(utterance)) {
        return {
          spokenText: "No problem, I'll move you to Tuesday afternoon.",
          extractedFields: { preferredDate: "2026-12-29", preferredTime: "afternoon" },
          sentiment: "neutral",
          angerLevel: "calm",
          intent: "reschedule",
          triggerWarmTransfer: false,
          readyToBook: true,
          endCall: false,
          nextAskedField: null,
        };
      }
      return {
        spokenText: "Happy to help with that.",
        extractedFields: {},
        sentiment: "neutral",
        angerLevel: "calm",
        intent: "general",
        triggerWarmTransfer: false,
        readyToBook: false,
        endCall: false,
        nextAskedField: null,
      };
    });

    const { bundle } = await startServer({ claudeClient });
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_1054_RESCHEDULE",
        callerPhone: "+447700900954",
        operatingMode: "direct_ai_override",
      });

      await bundle.orchestrator.handleCallerTurn(session, "Hi, I'd like to book an annual boiler service please.");
      await bundle.orchestrator.handleCallerTurn(session, "TQ1 4AE");
      await bundle.orchestrator.handleCallerTurn(session, "Peter Foss");
      const booked = await bundle.orchestrator.handleCallerTurn(session, "yes, morning on the 28th");
      expect(session.record.booked).toBe(true);
      expect(session.record.bookingId).toBeTruthy();
      expect(booked.endCall).toBe(false);
      expect(booked.triggerWarmTransfer).toBeFalsy();

      const originalId = session.record.bookingId;
      const moved = await bundle.orchestrator.handleCallerTurn(
        session,
        "oh, change of my mind, can we move it to Tuesday afternoon instead?"
      );

      expect(moved.endCall).toBe(false);
      expect(moved.triggerWarmTransfer).toBeFalsy();
      expect(moved.spokenText.toLowerCase()).not.toContain("dave miller");
      expect(moved.spokenText.toLowerCase()).not.toContain("putting you through");
      expect(session.record.booked).toBe(true);
      expect(session.record.bookingId).toBe(originalId);
      expect(session.record.category).toBe("Booked");
      expect(session.warmTransferRequested).toBe(false);

      const booking = (await bundle.calendar.getBookingsForCaller("+447700900954"))[0];
      expect(booking.startIso.startsWith("2026-12-29")).toBe(true);
      expect(Number(booking.startIso.slice(11, 13))).toBeGreaterThanOrEqual(12);
      expect(Number(booking.startIso.slice(11, 13))).toBeLessThanOrEqual(17);
      expect(
        bundle.sms.sentLog.some(
          (s) => s.to === "+447700900954" && s.purpose === "caller_confirmation" && /updated booking/i.test(s.body)
        )
      ).toBe(true);
    } finally {
      await stopServer(bundle);
    }
  });

  it("blocks accidental Claude triggerWarmTransfer and endCall during a mid-call change of mind", async () => {
    const claudeClient = claudeClientFromHandler((utterance) => {
      if (/yes,\s*morning on the 28th/i.test(utterance)) {
        return {
          spokenText: "That's booked for Monday morning the 28th.",
          extractedFields: { preferredDate: "2026-12-28", preferredTime: "morning" },
          sentiment: "positive",
          angerLevel: "calm",
          intent: "book",
          triggerWarmTransfer: false,
          readyToBook: true,
          endCall: false,
          nextAskedField: null,
        };
      }
      if (/change of my mind/i.test(utterance)) {
        return {
          spokenText: "Let me put you through to Dave Miller.",
          extractedFields: {},
          sentiment: "neutral",
          angerLevel: "calm",
          intent: "general",
          triggerWarmTransfer: true,
          readyToBook: false,
          endCall: true,
          nextAskedField: null,
        };
      }
      return {
        spokenText: "Happy to help with that.",
        extractedFields: {},
        sentiment: "neutral",
        angerLevel: "calm",
        intent: "general",
        triggerWarmTransfer: false,
        readyToBook: false,
        endCall: false,
        nextAskedField: null,
      };
    });

    const { bundle } = await startServer({ claudeClient });
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_1054_GUARD",
        callerPhone: "+447700900955",
        operatingMode: "direct_ai_override",
      });
      await bundle.orchestrator.handleCallerTurn(session, "Hi, I'd like to book an annual boiler service please.");
      await bundle.orchestrator.handleCallerTurn(session, "TQ1 4AE");
      await bundle.orchestrator.handleCallerTurn(session, "Peter Foss");
      await bundle.orchestrator.handleCallerTurn(session, "yes, morning on the 28th");
      expect(session.record.booked).toBe(true);

      const guarded = await bundle.orchestrator.handleCallerTurn(
        session,
        "oh, change of my mind, can we change to another time?"
      );
      expect(guarded.endCall).toBe(false);
      expect(guarded.triggerWarmTransfer).toBeFalsy();
      expect(session.warmTransferRequested).toBe(false);
      expect(session.record.booked).toBe(true);
      expect(session.record.category).toBe("Booked");
      expect(guarded.spokenText.toLowerCase()).toMatch(/day|time|instead|prefer/);
    } finally {
      await stopServer(bundle);
    }
  });

  it("offers the next open slot when the caller asks to move to a closed Sunday", async () => {
    const claudeClient = claudeClientFromHandler((utterance) => {
      if (/yes,\s*morning on the 28th/i.test(utterance)) {
        return {
          spokenText: "That's booked for Monday morning the 28th.",
          extractedFields: { preferredDate: "2026-12-28", preferredTime: "morning" },
          sentiment: "positive",
          angerLevel: "calm",
          intent: "book",
          triggerWarmTransfer: false,
          readyToBook: true,
          endCall: false,
        };
      }
      if (/sunday/i.test(utterance)) {
        return {
          spokenText: "Sunday is closed.",
          extractedFields: { preferredDate: "2026-12-27", preferredTime: "morning" },
          sentiment: "neutral",
          angerLevel: "calm",
          intent: "reschedule",
          triggerWarmTransfer: false,
          readyToBook: true,
          endCall: false,
        };
      }
      return {
        spokenText: "Happy to help with that.",
        extractedFields: {},
        sentiment: "neutral",
        angerLevel: "calm",
        intent: "general",
        triggerWarmTransfer: false,
        readyToBook: false,
        endCall: false,
      };
    });

    const { bundle } = await startServer({ claudeClient });
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_1054_SUNDAY",
        callerPhone: "+447700900956",
        operatingMode: "direct_ai_override",
      });
      await bundle.orchestrator.handleCallerTurn(session, "Hi, I'd like to book an annual boiler service please.");
      await bundle.orchestrator.handleCallerTurn(session, "TQ1 4AE");
      await bundle.orchestrator.handleCallerTurn(session, "Peter Foss");
      await bundle.orchestrator.handleCallerTurn(session, "yes, morning on the 28th");

      const closed = await bundle.orchestrator.handleCallerTurn(
        session,
        "can we change it to Sunday morning instead?"
      );
      expect(closed.endCall).toBe(false);
      expect(closed.triggerWarmTransfer).toBeFalsy();
      expect(closed.spokenText.toLowerCase()).toMatch(/closed|no slots|sunday/);
      expect(closed.spokenText).toMatch(/Monday|28/);
      const booking = (await bundle.calendar.getBookingsForCaller("+447700900956"))[0];
      expect(booking.startIso.startsWith("2026-12-28")).toBe(true);
    } finally {
      await stopServer(bundle);
    }
  });
});

describe("Failover route preserves an existing conversation", () => {
  it("does not wipe transcript or booked:true when /twilio/voice/failover is hit for an existing call", async () => {
    const { bundle, baseUrl } = await startServer();
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_FAILOVER_KEEP",
        callerPhone: "+447700900957",
        operatingMode: "direct_ai_override",
      });
      await bundle.orchestrator.handleCallerTurn(session, "Hi, I'd like to book an annual boiler service please.");
      await bundle.orchestrator.handleCallerTurn(session, "TQ1 4AE");
      await bundle.orchestrator.handleCallerTurn(session, "Peter Foss");
      await bundle.orchestrator.handleCallerTurn(session, "Yes please, go ahead and book it.");
      expect(session.record.booked).toBe(true);
      const transcriptBefore = session.record.transcript.map((t) => t.text);
      expect(transcriptBefore.length).toBeGreaterThan(0);

      const res = await fetch(`${baseUrl}/twilio/voice/failover`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          CallSid: "CA_FAILOVER_KEEP",
          From: "+447700900957",
          CallStatus: "failed",
          ErrorCode: "64107",
        }),
      });
      expect(res.status).toBe(200);

      const saved = bundle.store.getCall("CA_FAILOVER_KEEP");
      expect(saved?.booked).toBe(true);
      expect(saved?.bookingId).toBe(session.record.bookingId);
      expect(saved?.category).toBe("Booked");
      expect(saved?.callerName).toBe("Peter Foss");
      expect(saved?.transcript.length).toBeGreaterThanOrEqual(transcriptBefore.length);
      for (const line of transcriptBefore) {
        expect(saved?.transcript.some((t) => t.text === line)).toBe(true);
      }
      expect(saved?.category).not.toBe("Failover SMS");
    } finally {
      await stopServer(bundle);
    }
  });
});

describe("Dry-run warm transfer keeps ConversationRelay alive", () => {
  it("speaks the handover line and ends the relay with human_handover data so the call is dialled to a person", async () => {
    const claudeClient = claudeClientFromHandler(() => ({
      spokenText:
        "I'm really sorry you've been left in the cold — I'm putting you through to Dave Miller now.",
      extractedFields: { callerName: "Peter Foss", postcode: "TQ1 4AE" },
      sentiment: "angry",
      angerLevel: "angry",
      intent: "urgent_transfer",
      triggerWarmTransfer: true,
      readyToBook: false,
      endCall: false,
      nextAskedField: null,
    }));

    const { bundle, wsUrl } = await startServer({ claudeClient });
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

      ws.send(JSON.stringify({ type: "setup", callSid: "CA_DRY_TRANSFER", from: "+447700900958" }));
      ws.send(
        JSON.stringify({
          type: "prompt",
          voicePrompt: "This is ridiculous, I'm Peter Foss in TQ1 4AE and I need to speak to Dave now!",
        })
      );

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && frames.filter((f) => f.type === "text").length < 2) {
        await new Promise((r) => setTimeout(r, 50));
      }

      // Smart human handover: the AI says the handover line, then ends the relay session with
      // handoff data so the <Connect action> (/twilio/voice/failover) returns the <Dial> TwiML.
      expect(frames.some((f) => f.type === "text" && String(f.token).includes("put you through"))).toBe(true);
      const end = frames.find((f) => f.type === "end");
      expect(end).toBeDefined();
      expect(String(end?.handoffData)).toContain("human_handover");
      expect(bundle.store.getCall("CA_DRY_TRANSFER")?.handoverState).toBe("dialing");
    } finally {
      ws.close();
      await stopServer(bundle);
    }
  });
});
