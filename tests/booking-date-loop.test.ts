import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { ClaudeConversationClient, type ClaudeTurnContext } from "../src/ai/claudeClient.js";
import {
  extractRequestedDateYmd,
  extractTimeOfDayPreference,
} from "../src/ai/orchestrator.js";
import type { CallRecord } from "../src/types/index.js";

const configPath = path.resolve("config/firm-config.json");
const NOW = new Date("2026-12-25T10:33:00.000Z");
const FALLBACK_LOOP =
  "Would you like me to book our next available slot for you, or have Dave Miller call you back?";

async function startServer(opts: Parameters<typeof createReceptionistServer>[1] = {}) {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, {
    dryRun: true,
    nowProvider: () => NOW,
    ...opts,
  });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, config, port };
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

function turnContext(utterance: string): ClaudeTurnContext {
  return {
    config: loadConfigFromDisk(configPath),
    utterance,
    record: emptyRecord(),
    lastAskedField: "slot",
    availableSlots: [],
    availabilitySummary: "Monday 28 Dec (2026-12-28): 08:00, 09:00",
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("extractRequestedDateYmd — ordinal, month, and weekday parsing", () => {
  it("parses 'on the 27th', 'morning on the 27th', 'December 27', and 'Monday'", () => {
    expect(extractRequestedDateYmd("on the 27th", NOW)).toBe("2026-12-27");
    expect(extractRequestedDateYmd("morning on the 27th", NOW)).toBe("2026-12-27");
    expect(extractRequestedDateYmd("In fact, can we change it to the morning on the 27th?", NOW)).toBe(
      "2026-12-27"
    );
    expect(extractRequestedDateYmd("December 27", NOW)).toBe("2026-12-27");
    expect(extractRequestedDateYmd("27 December", NOW)).toBe("2026-12-27");
    expect(extractRequestedDateYmd("Monday", NOW)).toBe("2026-12-28");
  });

  it("parses morning preference and explicit hours", () => {
    expect(extractTimeOfDayPreference("the morning on the 27th")).toEqual({ period: "morning" });
    expect(extractTimeOfDayPreference("9 o'clock")).toEqual({ hour: 9, period: "morning" });
    expect(extractTimeOfDayPreference("10am")).toEqual({ hour: 10, period: "morning" });
    expect(extractTimeOfDayPreference("afternoon")).toEqual({ period: "afternoon" });
  });
});

describe("ClaudeConversationClient structured responses", () => {
  it("parses Anthropic tool_use structured responses", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        max_tokens?: number;
        tools?: Array<{ name: string }>;
        tool_choice?: { type: string; name: string };
      };
      expect(body.max_tokens).toBe(512);
      expect(body.tools?.[0]?.name).toBe("respond_to_caller");
      expect(body.tool_choice).toEqual({ type: "tool", name: "respond_to_caller" });
      return new Response(
        JSON.stringify({
          content: [
            {
              type: "tool_use",
              name: "respond_to_caller",
              input: {
                spokenText: "We're closed on Sunday the 27th — Monday at 8am is free. Shall I book that?",
                extractedFields: { preferredDate: "2026-12-28" },
                sentiment: "neutral",
                angerLevel: "calm",
                intent: "book",
                triggerWarmTransfer: false,
                readyToBook: false,
                endCall: false,
                nextAskedField: "slot",
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const client = new ClaudeConversationClient({ apiKey: "test-key", fetchImpl });
    const result = await client.generateTurn(turnContext("morning on the 27th"));
    expect(result?.spokenText).toContain("Monday at 8am");
    expect(result?.extractedFields.preferredDate).toBe("2026-12-28");
    expect(result?.intent).toBe("book");
  });

  it("still parses a legacy JSON text block so mocked tests stay green", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                spokenText: "Saturday morning is free — would 8 o'clock suit you?",
                extractedFields: { callerName: "Peter Foss" },
                sentiment: "positive",
                angerLevel: "calm",
                intent: "book",
                triggerWarmTransfer: false,
                readyToBook: false,
                endCall: false,
                nextAskedField: "slot",
              }),
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const client = new ClaudeConversationClient({ apiKey: "test-key", fetchImpl });
    const result = await client.generateTurn(turnContext("December 26 would work"));
    expect(result?.spokenText).toContain("8 o'clock");
    expect(result?.extractedFields.callerName).toBe("Peter Foss");
  });

  it("recovers a clean plain-text spoken reply instead of dropping the turn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: "We're closed on Sunday the 27th, the next morning slot is Monday the 28th at 8am — shall I book that for you?",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const client = new ClaudeConversationClient({ apiKey: "test-key", fetchImpl });
    const result = await client.generateTurn(turnContext("can we change it to the 27th?"));
    expect(result?.spokenText).toContain("Monday the 28th at 8am");
    expect(result?.readyToBook).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("logs HTTP status, timeout, and parse failure without leaking the API key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const httpClient = new ClaudeConversationClient({
      apiKey: "sk-secret-should-not-leak",
      fetchImpl: (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch,
    });
    expect(await httpClient.generateTurn(turnContext("hello"))).toBeNull();
    expect(warn.mock.calls.some((c) => String(c[0]).includes("HTTP status 503"))).toBe(true);

    const timeoutClient = new ClaudeConversationClient({
      apiKey: "sk-secret-should-not-leak",
      timeoutMs: 20,
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        await new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(await timeoutClient.generateTurn(turnContext("hello"))).toBeNull();
    expect(warn.mock.calls.some((c) => String(c[0]).includes("timeout"))).toBe(true);

    const garbageClient = new ClaudeConversationClient({
      apiKey: "sk-secret-should-not-leak",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ content: [{ type: "text", text: "{not valid json" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    expect(await garbageClient.generateTurn(turnContext("hello"))).toBeNull();
    expect(warn.mock.calls.some((c) => String(c[0]).includes("parse failure"))).toBe(true);

    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).not.toContain("sk-secret-should-not-leak");
  });
});

describe("Live call CA9d1a5898b0450181743cd61ff83c2981 — date change and callback loop", () => {
  it("replays the 10:33 UTC call with no repeating Dave Miller callback loop", async () => {
    const { bundle } = await startServer();
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA9d1a5898b0450181743cd61ff83c2981",
        callerPhone: "+447700900925",
        operatingMode: "direct_ai_override",
      });

      const turns = [
        "I have a problem with my boiler",
        "Peter Foss",
        "TQ1 4AE",
        "cycling on and off",
        "December 26 would work",
        "In fact, can we change it to the morning on the 27th?",
        "Yes. I would like it to be on the 27th.",
        "Yes.",
      ];

      const replies: string[] = [];
      for (const utterance of turns) {
        const out = await bundle.orchestrator.handleCallerTurn(session, utterance);
        replies.push(out.spokenText);
      }

      expect(session.record.callerName).toBe("Peter Foss");
      expect(session.record.postcode).toBe("TQ1 4AE");

      const fallbackHits = replies.filter((text) => text.includes(FALLBACK_LOOP));
      expect(fallbackHits.length).toBeLessThanOrEqual(1);
      for (let i = 1; i < replies.length; i += 1) {
        expect(replies[i]).not.toBe(replies[i - 1]);
      }

      const dateChangeReply = replies[5];
      expect(dateChangeReply.toLowerCase()).toMatch(/closed|no slots|sunday/);
      expect(dateChangeReply).toMatch(/Monday|28/);
      expect(dateChangeReply).not.toContain(FALLBACK_LOOP);

      const insistReply = replies[6];
      expect(insistReply).not.toContain(FALLBACK_LOOP);
      expect(insistReply).not.toBe(dateChangeReply);

      expect(session.record.booked).toBe(true);
      expect(session.record.bookingId).toBeTruthy();
      const booking = (await bundle.calendar.getBookingsForCaller("+447700900925"))[0];
      expect(booking.startIso.startsWith("2026-12-28")).toBe(true);
      expect(Number(booking.startIso.slice(11, 13))).toBeGreaterThanOrEqual(8);
      expect(Number(booking.startIso.slice(11, 13))).toBeLessThanOrEqual(11);
      expect(replies[7].toLowerCase()).toContain("booked");
    } finally {
      await stopServer(bundle);
    }
  });

  it("selects a morning slot on an available weekday instead of always taking slots[0] afternoon", async () => {
    const { bundle } = await startServer();
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_MORNING_SLOT",
        callerPhone: "+447700900926",
        operatingMode: "direct_ai_override",
      });
      await bundle.orchestrator.handleCallerTurn(session, "I have a problem with my boiler");
      await bundle.orchestrator.handleCallerTurn(session, "TQ1 4AE");
      await bundle.orchestrator.handleCallerTurn(session, "Peter Foss");
      const booked = await bundle.orchestrator.handleCallerTurn(
        session,
        "Please book Monday morning at 9 o'clock"
      );
      expect(session.record.booked).toBe(true);
      const booking = (await bundle.calendar.getBookingsForCaller("+447700900926"))[0];
      expect(booking.startIso.startsWith("2026-12-28T09:00")).toBe(true);
      expect(booked.spokenText.toLowerCase()).toContain("booked");
    } finally {
      await stopServer(bundle);
    }
  });

  it("confirms an explicit callback request and never repeats the book-or-callback question", async () => {
    const { bundle } = await startServer();
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_CALLBACK_CONFIRM",
        callerPhone: "+447700900927",
        operatingMode: "direct_ai_override",
      });
      await bundle.orchestrator.handleCallerTurn(session, "I have a problem with my boiler");
      await bundle.orchestrator.handleCallerTurn(session, "TQ1 4AE");
      await bundle.orchestrator.handleCallerTurn(session, "Peter Foss");
      const first = await bundle.orchestrator.handleCallerTurn(
        session,
        "Please have Dave Miller call me back"
      );
      expect(first.spokenText).not.toContain(FALLBACK_LOOP);
      expect(first.spokenText.toLowerCase()).toContain("call you back");
      expect(session.record.category).toBe("Callback Needed");
      expect(session.lastAskedField).toBeNull();

      const second = await bundle.orchestrator.handleCallerTurn(session, "Yes.");
      expect(second.spokenText).not.toContain(FALLBACK_LOOP);
      expect(second.spokenText).not.toBe(first.spokenText);
    } finally {
      await stopServer(bundle);
    }
  });
});
