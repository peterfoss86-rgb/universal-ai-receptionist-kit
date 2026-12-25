import { afterEach, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { buildConversationRelayTwiml } from "../src/server/twiml.js";
import {
  ClaudeConversationClient,
  createClaudeClientFromEnv,
  resolveAnthropicApiKey as resolveClientKey,
} from "../src/ai/claudeClient.js";
import {
  BusinessClaudeHub,
  resolveAnthropicApiKey as resolveHubKey,
} from "../src/ai/businessHub.js";
import {
  extractSpokenUkPostcode,
  type CallSession,
} from "../src/ai/orchestrator.js";

const configPath = path.resolve("config/firm-config.json");

const savedEnv = {
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  ANTHROPIC_API_KEYANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEYANTHROPIC_API_KEY,
  DISABLE_LLM: process.env.DISABLE_LLM,
  NODE_ENV: process.env.NODE_ENV,
};

beforeEach(() => {
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEYANTHROPIC_API_KEY;
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function startServer() {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, { dryRun: true });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, config, port };
}

async function stopServer(bundle: ReceptionistServerBundle) {
  await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
  await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
}

/** Replays Peter's live call up to the point the Annual Boiler Service was booked. */
async function bookPetersCall(bundle: ReceptionistServerBundle, callSid: string): Promise<CallSession> {
  const session = bundle.orchestrator.createSession({
    callSid,
    callerPhone: "+4477009009" + callSid.slice(-2),
    operatingMode: "direct_ai_override",
  });
  await bundle.orchestrator.handleCallerTurn(session, "Hi, I'd like to book an annual boiler service please.");
  await bundle.orchestrator.handleCallerTurn(session, "T Q 1 4 A E.");
  await bundle.orchestrator.handleCallerTurn(session, "Peter Foss.");
  expect(session.record.callerName).toBe("Peter Foss");
  const booked = await bundle.orchestrator.handleCallerTurn(session, "Yes please, go ahead and book it.");
  expect(session.record.bookingId).toBeTruthy();
  expect(booked.spokenText).toContain("Is there anything else I can help with?");
  return session;
}

describe("Live-call fix 1 — empty ANTHROPIC_API_KEY must not mask the doubled fallback", () => {
  it("resolves the populated doubled key when ANTHROPIC_API_KEY is an empty string", () => {
    process.env.ANTHROPIC_API_KEY = "";
    process.env.ANTHROPIC_API_KEYANTHROPIC_API_KEY = "sk-ant-doubled-populated";

    expect(resolveClientKey()).toBe("sk-ant-doubled-populated");
    expect(resolveHubKey()).toBe("sk-ant-doubled-populated");
    expect(new ClaudeConversationClient().isConfigured()).toBe(true);
    expect(new BusinessClaudeHub().isConfigured()).toBe(true);

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    delete process.env.DISABLE_LLM;
    try {
      expect(createClaudeClientFromEnv()?.isConfigured()).toBe(true);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it("treats a whitespace-only ANTHROPIC_API_KEY as empty and still prefers a populated primary key", () => {
    process.env.ANTHROPIC_API_KEY = "   ";
    process.env.ANTHROPIC_API_KEYANTHROPIC_API_KEY = "doubled";
    expect(resolveClientKey()).toBe("doubled");
    expect(resolveHubKey()).toBe("doubled");

    process.env.ANTHROPIC_API_KEY = "primary";
    expect(resolveClientKey()).toBe("primary");
    expect(resolveHubKey()).toBe("primary");
    expect(new ClaudeConversationClient().isConfigured()).toBe(true);
    expect(new BusinessClaudeHub().isConfigured()).toBe(true);

    process.env.ANTHROPIC_API_KEY = "";
    process.env.ANTHROPIC_API_KEYANTHROPIC_API_KEY = "";
    expect(new ClaudeConversationClient().isConfigured()).toBe(false);
    expect(new BusinessClaudeHub().isConfigured()).toBe(false);
  });
});

describe("Live-call fix 2 — post-booking goodbye and name protection", () => {
  it("replays Peter's post-booking transcript: warm goodbye, endCall true, name stays Peter Foss", async () => {
    const { bundle, config } = await startServer();
    try {
      const session = await bookPetersCall(bundle, "CA_LIVE_01");

      const t1 = await bundle.orchestrator.handleCallerTurn(session, "No. Thank you.");
      expect(t1.endCall).toBe(true);
      expect(t1.spokenText).toContain(`thanks for calling ${config.companyName}`);
      expect(t1.spokenText.toLowerCase()).toContain("have a great day");
      expect(t1.spokenText).not.toContain("Would you like me to book");
      expect(session.record.callerName).toBe("Peter Foss");

      const t2 = await bundle.orchestrator.handleCallerTurn(
        session,
        "No. That's fine. I'm done now. I'm done."
      );
      expect(t2.endCall).toBe(true);
      expect(t2.spokenText.toLowerCase()).toContain("have a great day");
      expect(t2.spokenText).not.toContain("call you back");
      expect(session.record.callerName).toBe("Peter Foss");
      expect(session.record.callerName).not.toMatch(/done/i);
    } finally {
      await stopServer(bundle);
    }
  });

  it("answers 'Yes.' after booking with 'what else can I help you with' instead of looping the booking prompt", async () => {
    const { bundle } = await startServer();
    try {
      const session = await bookPetersCall(bundle, "CA_LIVE_02");
      const t = await bundle.orchestrator.handleCallerTurn(session, "Yes.");
      expect(t.endCall).toBe(false);
      expect(t.spokenText.toLowerCase()).toContain("what else can i help you with");
      expect(t.spokenText).not.toContain("Would you like me to book our next available slot");
      expect(session.record.callerName).toBe("Peter Foss");

      // A later non-closing remark must not fall back into the booking prompt either
      const t2 = await bundle.orchestrator.handleCallerTurn(session, "Can you tell me about radiator bleeding?");
      expect(t2.spokenText).not.toContain("Would you like me to book our next available slot");
      expect(session.record.callerName).toBe("Peter Foss");
    } finally {
      await stopServer(bundle);
    }
  });

  it("never extracts closing words as a caller name", async () => {
    const { bundle } = await startServer();
    try {
      const o = bundle.orchestrator;
      for (const phrase of ["I'm done.", "I'm done now.", "Done", "Finished", "All good", "Thanks"]) {
        expect(o.extractName(phrase, "callerName")).toBeUndefined();
        expect(o.extractName(phrase, null)).toBeUndefined();
      }
      expect(o.extractName("Peter Foss.", "callerName")).toBe("Peter Foss");
    } finally {
      await stopServer(bundle);
    }
  });

  it("does not overwrite a captured name, but honours an explicit correction", async () => {
    const { bundle } = await startServer();
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_LIVE_03",
        callerPhone: "+447700900933",
        operatingMode: "direct_ai_override",
      });
      await bundle.orchestrator.handleCallerTurn(session, "My boiler is broken.");
      await bundle.orchestrator.handleCallerTurn(session, "TQ1 4AE");
      await bundle.orchestrator.handleCallerTurn(session, "Peter Foss.");
      expect(session.record.callerName).toBe("Peter Foss");

      await bundle.orchestrator.handleCallerTurn(session, "This is Sarah Jones.");
      expect(session.record.callerName).toBe("Peter Foss");

      await bundle.orchestrator.handleCallerTurn(session, "Actually my name is Pete Foss.");
      expect(session.record.callerName).toBe("Pete Foss");
    } finally {
      await stopServer(bundle);
    }
  });
});

describe("Live-call fix 3 — fast UK postcode recognition and ConversationRelay hints", () => {
  it("resolves NATO phonetic and spaced UK postcodes to TQ1 4AE", () => {
    expect(extractSpokenUkPostcode("Tango Quebec one four Alpha Echo")).toBe("TQ1 4AE");
    expect(extractSpokenUkPostcode("T Q 1 4 A E")).toBe("TQ1 4AE");
    expect(extractSpokenUkPostcode("It's tango, quebec, one, four, alpha, echo.")).toBe("TQ1 4AE");
  });

  it("captures a NATO-phonetic postcode during the call", async () => {
    const { bundle } = await startServer();
    try {
      const session = bundle.orchestrator.createSession({
        callSid: "CA_LIVE_04",
        callerPhone: "+447700900944",
        operatingMode: "direct_ai_override",
      });
      await bundle.orchestrator.handleCallerTurn(session, "I need my annual boiler service.");
      const t = await bundle.orchestrator.handleCallerTurn(session, "Tango Quebec one four Alpha Echo");
      expect(session.record.postcode).toBe("TQ1 4AE");
      expect(t.spokenText).toContain("TQ1 4AE");
    } finally {
      await stopServer(bundle);
    }
  });

  it("includes hints= on <ConversationRelay> with UK HVAC and postcode hints", () => {
    const config = loadConfigFromDisk(configPath);
    const twiml = buildConversationRelayTwiml(config, { wsUrl: "wss://example.test/conversation-relay" });
    const relay = twiml.match(/<ConversationRelay[^>]*>/)?.[0] ?? "";
    expect(relay).toContain("hints=");
    const hints = relay.match(/hints="([^"]*)"/)?.[1] ?? "";
    for (const h of ["TQ1", "TQ5", "EX1", "PL1", "annual boiler service", "landlord CP12", "postcode", "TQ12"]) {
      expect(hints.split(", ")).toContain(h);
    }
    // Existing pronunciation hints are preserved
    expect(hints).toContain("Worcester Bosch");
  });
});
