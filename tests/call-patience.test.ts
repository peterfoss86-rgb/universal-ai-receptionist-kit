import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { createSilenceWatch } from "../src/server/silenceWatch.js";
import { conversationPatience } from "../src/clients/extras.js";
import { parsePostcodeAttempt, speakUkPostcode } from "../src/routing/postcodeSpeech.js";
import { buildConversationRelayTwiml, buildGreetingText } from "../src/server/twiml.js";

const configPath = path.resolve("config/firm-config.json");

describe("UK postcode speech", () => {
  it("speaks TQ1 4AE character by character with a pause", () => {
    expect(speakUkPostcode("TQ1 4AE")).toBe("T, Q, one ... four, A, E");
    expect(speakUkPostcode("TQ14 88")).toBeNull();
    expect(speakUkPostcode("TQ14AE")).toBe("T, Q, one ... four, A, E");
  });

  it("rejects the live mishear CQ14 8 8 and asks again", () => {
    const attempt = parsePostcodeAttempt("C q 1 4 8 8");
    expect(attempt.status).not.toBe("complete");
    expect(attempt.postcode).toBeNull();
    expect(attempt.prompt.toLowerCase()).toMatch(/postcode|letters|numbers/);
  });

  it("asks only for the missing inward code", () => {
    const attempt = parsePostcodeAttempt("TQ1");
    expect(attempt.status).toBe("partial");
    expect(attempt.missing).toBe("inward");
  });
});

describe("silence timer starts after playback", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not prompt until 10s after the agent has finished speaking", () => {
    vi.useFakeTimers();
    const prompts: string[] = [];
    const watch = createSilenceWatch({
      promptMs: 10000,
      secondPromptMs: 8000,
      hangupMs: 30000,
      onFirstPrompt: () => prompts.push("first"),
      onSecondPrompt: () => prompts.push("second"),
      onHangup: () => prompts.push("hangup"),
    });

    watch.agentStarted();
    vi.advanceTimersByTime(12000);
    expect(prompts).toEqual([]);

    watch.agentFinished();
    vi.advanceTimersByTime(9999);
    expect(prompts).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(prompts).toEqual(["first"]);

    watch.agentStarted();
    watch.agentFinished();
    vi.advanceTimersByTime(8000);
    expect(prompts).toEqual(["first", "second"]);
    watch.dispose();
  });

  it("resets the timer on partial speech and never prompts mid-answer", () => {
    vi.useFakeTimers();
    const prompts: string[] = [];
    const watch = createSilenceWatch({
      promptMs: 10000,
      secondPromptMs: 8000,
      hangupMs: 30000,
      onFirstPrompt: () => prompts.push("first"),
      onSecondPrompt: () => prompts.push("second"),
      onHangup: () => prompts.push("hangup"),
    });
    watch.agentFinished();
    vi.advanceTimersByTime(7000);
    watch.callerActivity();
    vi.advanceTimersByTime(10000);
    expect(prompts).toEqual([]);
    watch.callerStopped();
    vi.advanceTimersByTime(10000);
    expect(prompts).toEqual(["first"]);
    watch.dispose();
  });

  it("defaults the first silence prompt to 10 seconds", () => {
    const config = loadConfigFromDisk(configPath);
    expect(conversationPatience(config).silencePromptMs).toBe(10000);
  });
});

describe("ConversationRelay playback events", () => {
  const bundles: ReceptionistServerBundle[] = [];
  afterEach(async () => {
    while (bundles.length) {
      const bundle = bundles.pop();
      if (!bundle) continue;
      await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
      await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
    }
  });

  it("subscribes to speaker events and does not treat a partial prompt as a turn", async () => {
    const config = loadConfigFromDisk(configPath);
    const twiml = buildConversationRelayTwiml(config, { wsUrl: "wss://example.test/conversation-relay" });
    expect(twiml).toContain('events="speaker-events tokens-played"');
    expect(twiml).toContain('partialPrompts="true"');
    expect(twiml).toContain('interruptSensitivity="low"');
    expect(twiml).toContain('speechTimeout="5000"');
    expect(twiml).toContain("HVAC ResponseOps");

    const bundle = createReceptionistServer(config, { dryRun: true });
    bundles.push(bundle);
    await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = bundle.httpServer.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/conversation-relay`);
    const frames: Record<string, unknown>[] = [];
    ws.on("message", (raw) => frames.push(JSON.parse(raw.toString("utf8"))));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ type: "setup", callSid: "CA_PARTIAL", from: "+447700900888" }));
    ws.send(JSON.stringify({ type: "info", name: "agentSpeaking", value: "off" }));
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "TQ", last: false, turnState: "interim" }));
    await new Promise((r) => setTimeout(r, 200));
    expect(frames.filter((f) => f.type === "text")).toHaveLength(0);
    ws.close();
  });
});

describe("call ending", () => {
  it("does not hang up after a booking confirmation and logs a normal caller hang-up", async () => {
    const config = loadConfigFromDisk(configPath);
    const bundle = createReceptionistServer(config, { dryRun: true });
    await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = bundle.httpServer.address() as AddressInfo;
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_END_9adacd",
        callerPhone: "+447700900111",
        operatingMode: "direct_ai_override",
      });
      await bundle.orchestrator.handleCallerTurn(session, "I'd like to book an annual boiler service.");
      await bundle.orchestrator.handleCallerTurn(session, "TQ1 4AE");
      await bundle.orchestrator.handleCallerTurn(session, "yes");
      await bundle.orchestrator.handleCallerTurn(session, "Peter Foss");
      const booked = await bundle.orchestrator.handleCallerTurn(session, "Yes please, go ahead and book it.");
      expect(booked.endCall).toBe(false);
      if (session.record.booked) {
        expect(booked.spokenText.toLowerCase()).toContain("anything else");
      }

      const res = await fetch(`http://127.0.0.1:${port}/twilio/voice/failover`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          CallSid: "CA_END_9adacd",
          From: "+447700900111",
          CallStatus: "completed",
        }),
      });
      const xml = await res.text();
      expect(xml).toContain("<Hangup/>");
      expect(xml).not.toContain("couldn't connect");
      const saved = bundle.store.getCall("CA_END_9adacd");
      expect(saved?.transcript.some((t) => t.text.includes("[call-end] caller_hung_up"))).toBe(true);
      expect(saved?.transcript.some((t) => t.text.includes("[failover]"))).toBe(false);
      expect(saved?.endReason).toBe("caller_hung_up");
    } finally {
      await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
      await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
    }
  });

  it("opens a returning call with the company name before the caller name", () => {
    const config = loadConfigFromDisk(configPath);
    const greeting = buildGreetingText(config, "Peter");
    expect(greeting.toLowerCase().indexOf(config.companyName.toLowerCase())).toBeLessThan(
      greeting.toLowerCase().indexOf("peter")
    );
  });

  it("asks for and confirms the caller name before booking", async () => {
    const config = loadConfigFromDisk(configPath);
    const bundle = createReceptionistServer(config, { dryRun: true });
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_NAME_CONFIRM",
        callerPhone: "+447700900113",
        operatingMode: "direct_ai_override",
      });
      session.record.callerName = "Peter Foss";
      session.record.postcode = "TQ1 4AE";
      session.nameConfirmed = false;
      const ask = await bundle.orchestrator.handleCallerTurn(session, "Yes please, go ahead and book it.");
      expect(session.record.booked).toBe(false);
      expect(ask.spokenText).toMatch(/is your name Peter Foss/i);
      const confirmed = await bundle.orchestrator.handleCallerTurn(session, "Yes, Peter Foss.");
      expect(session.nameConfirmed).toBe(true);
      expect(confirmed.endCall).toBe(false);
    } finally {
      await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
    }
  });

  it("does not store a postcode fragment as the caller name", async () => {
    const config = loadConfigFromDisk(configPath);
    const bundle = createReceptionistServer(config, { dryRun: true });
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_NAME_TQ",
        callerPhone: "+447700900112",
        operatingMode: "direct_ai_override",
      });
      await bundle.orchestrator.handleCallerTurn(session, "TQ1 4AE");
      expect(session.record.callerName).toBeUndefined();
      expect(bundle.orchestrator.extractName("Tq", "callerName")).toBeUndefined();
    } finally {
      // orchestrator-only server still holds timers via the store; close it
      await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
    }
  });
});
