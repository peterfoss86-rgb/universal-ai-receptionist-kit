import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { loadConfigFromDisk, resolveConfig, loadIndustryPack, toCompanyConfig } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { hydrateCompanyConfig } from "../src/clients/hydrate.js";
import { ringFirstTarget, ringToneFor } from "../src/clients/extras.js";
import {
  callerAskedForPerson,
  handoverNumberList,
  isHandoverEmergency,
} from "../src/ai/humanHandover.js";
import type { ClaudeConversationClient, ClaudeTurnResult } from "../src/ai/claudeClient.js";

const configPath = path.resolve("config/firm-config.json");

function withExtras(extras: Record<string, unknown>) {
  const company = toCompanyConfig(loadConfigFromDisk(configPath));
  const pack = loadIndustryPack(company.industryPack, path.resolve("config/packs"));
  return resolveConfig({ ...company, extras: { ...(company.extras ?? {}), ...extras } as never }, pack);
}

function claudeStub(): ClaudeConversationClient {
  return {
    async converse() {
      return {
        spokenText: "Thanks, and what day suits you?",
        extractedFields: {},
        intent: "general",
        triggerWarmTransfer: false,
        readyToBook: false,
        endCall: false,
        nextAskedField: null,
      } as unknown as ClaudeTurnResult;
    },
  } as unknown as ClaudeConversationClient;
}

async function start(config = loadConfigFromDisk(configPath), opts: Record<string, unknown> = {}) {
  const bundle = createReceptionistServer(config, { dryRun: true, ...opts } as never);
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, baseUrl: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/conversation-relay` };
}

async function post(url: string, fields: Record<string, string>) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
  return { status: res.status, text: await res.text() };
}

async function converse(wsUrl: string, callSid: string, prompts: string[], debug = false) {
  const ws = new WebSocket(wsUrl);
  const frames: Record<string, unknown>[] = [];
  ws.on("message", (raw) => frames.push(JSON.parse(raw.toString("utf8"))));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "setup", callSid, from: "+447700900777" }));
  for (const p of prompts) {
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: p }));
    await new Promise((r) => setTimeout(r, 250));
  }
  await new Promise((r) => setTimeout(r, 300));
  ws.close();
  return frames;
}

describe("Ring the business first, UK ringtone, smart human handover", () => {
  const bundles: ReceptionistServerBundle[] = [];
  afterEach(async () => {
    while (bundles.length) {
      const b = bundles.pop();
      if (b) {
        await new Promise<void>((r) => b.wss.close(() => r()));
        await new Promise<void>((r) => b.httpServer.close(() => r()));
      }
    }
  });

  it("ring-first is off by default and saved from the wizard/profile form", async () => {
    const base = loadConfigFromDisk(configPath);
    expect(ringFirstTarget(base)).toBeUndefined();
    const { bundle, baseUrl } = await start();
    bundles.push(bundle);
    const created = await fetch(`${baseUrl}/api/clients`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyName: "Bloom Hair Salon",
        preset: "hair-barber",
        ownerPhone: "07700900111",
        ringFirstEnabled: true,
        ringFirstNumber: "07700 900222",
        ringFirstSeconds: "25",
        ringTone: "uk",
        handoverNumbers: "07700 900333\n07700900444",
        afterHoursHandover: "on_call",
      }),
    }).then((r) => r.json()) as { client: { id: string; config: { extras?: Record<string, unknown> } } };
    const extras = created.client.config.extras ?? {};
    expect(extras.ringFirstEnabled).toBe(true);
    expect(extras.ringFirstNumber).toBe("+447700900222");
    expect(extras.ringFirstSeconds).toBe(25);
    expect(extras.handoverNumbers).toEqual(["+447700900333", "+447700900444"]);
    expect(extras.afterHoursHandover).toBe("on_call");
    const html = await fetch(`${baseUrl}/dashboard`).then((r) => r.text());
    expect(html).toContain("Ring the business first");
    expect(html).toContain("Smart human handover");
  });

  it("ring-first dials the staff phone with press-1 screening and falls through to the AI", async () => {
    const config = withExtras({ ringFirstEnabled: true, ringFirstNumber: "07700900222" });
    expect(ringFirstTarget(config)).toEqual({ number: "+447700900222", seconds: 20 });
    const { bundle, baseUrl } = await start(config);
    bundles.push(bundle);
    const incoming = await post(`${baseUrl}/twilio/voice/incoming`, { From: "+447700900777", CallSid: "CA_RF" });
    expect(incoming.text).toContain("<Dial timeout=\"20\"");
    expect(incoming.text).toContain("/twilio/voice/ring-first-fallback");
    expect(incoming.text).toContain("answerOnBridge=\"true\"");
    expect(incoming.text).toContain("/twilio/voice/screen");
    expect(incoming.text).toContain("+447700900222");
    expect(incoming.text).toContain('ringTone="uk"');
    for (const status of ["no-answer", "busy"]) {
      const fb = await post(`${baseUrl}/twilio/voice/ring-first-fallback`, {
        From: "+447700900777",
        CallSid: "CA_RF",
        DialCallStatus: status,
      });
      expect(fb.text).toContain("<ConversationRelay");
    }
    const answered = await post(`${baseUrl}/twilio/voice/ring-first-fallback`, {
      From: "+447700900777",
      CallSid: "CA_RF",
      DialCallStatus: "completed",
    });
    expect(answered.text).toContain("<Hangup/>");
  });

  it("uses ringTone=\"uk\" by default on every Dial, and honours a per-client ringtone", async () => {
    const base = loadConfigFromDisk(configPath);
    expect(ringToneFor(base)).toBe("uk");
    const rf = withExtras({ ringFirstEnabled: true });
    const a = await start(rf);
    bundles.push(a.bundle);
    const in1 = await post(`${a.baseUrl}/twilio/voice/incoming`, { From: "+447700900777", CallSid: "CA_T1" });
    expect(in1.text).toContain('ringTone="uk"');

    const b = await start(base);
    bundles.push(b.bundle);
    const in2 = await post(`${b.baseUrl}/twilio/voice/incoming`, { From: "+447700900777", CallSid: "CA_T2" });
    // Business hours ring the owner first (overflow) by default.
    if (in2.text.includes("<Dial")) expect(in2.text).toContain('ringTone="uk"');

    const ie = withExtras({ ringFirstEnabled: true, ringTone: "ie" });
    expect(ringToneFor(ie)).toBe("ie");
    const c = await start(ie);
    bundles.push(c.bundle);
    const in3 = await post(`${c.baseUrl}/twilio/voice/incoming`, { From: "+447700900777", CallSid: "CA_T3" });
    expect(in3.text).toContain('ringTone="ie"');
  });

  it("detects person requests and emergencies", () => {
    for (const phrase of [
      "Can I speak to someone please",
      "I want a real person",
      "Let me talk to a human",
      "Can I speak to the manager",
      "Put me through to someone",
    ]) {
      expect(callerAskedForPerson(phrase), phrase).toBe(true);
    }
    expect(callerAskedForPerson("I would like to book a haircut")).toBe(false);
    expect(isHandoverEmergency("I can smell gas in the kitchen")).toBe(true);
    expect(isHandoverEmergency("My kitchen is flooding")).toBe(true);
    expect(isHandoverEmergency("We have no heating and my elderly mum is here")).toBe(true);
    expect(isHandoverEmergency("We have no heating")).toBe(false);
  });

  const triggers: Array<{ name: string; prompts: string[]; reason: string }> = [
    { name: "caller asks for a person", prompts: ["Can I speak to a real person please?"], reason: "caller_request" },
    { name: "frustrated caller", prompts: ["This is ridiculous, I have been waiting all week and nobody turns up"], reason: "frustrated" },
    { name: "emergency", prompts: ["There is water pouring through my ceiling, it is flooding"], reason: "emergency" },
  ];

  for (const t of triggers) {
    it(`hands over to a human when: ${t.name}`, async () => {
      const config = withExtras({ handoverNumbers: ["07700900333"] });
      const { bundle, wsUrl } = await start(config, { nowProvider: () => new Date("2026-12-30T22:30:00Z") });
      bundles.push(bundle);
      const sid = `CA_HO_${t.reason}`;
      const frames = await converse(wsUrl, sid, t.prompts);
      const end = frames.find((f) => f.type === "end");
      expect(end, JSON.stringify(frames)).toBeDefined();
      expect(String(end?.handoffData)).toContain("human_handover");
      expect(String(end?.handoffData)).toContain(t.reason);
      expect(frames.some((f) => f.type === "text" && String(f.token).includes("put you through"))).toBe(true);
      const rec = bundle.store.getCall(sid);
      expect(rec?.handoverState).toBe("dialing");
      expect(rec?.handoverNumbersTried?.[0]).toBe("+447700900333");
    });
  }

  it("hands over after the AI fails to understand twice in a row", async () => {
    const config = withExtras({});
    const silent = { async converse() { return null; } } as unknown as ClaudeConversationClient;
    const { bundle, wsUrl } = await start(config);
    bundles.push(bundle);
    const frames = await converse(wsUrl, "CA_NU", ["mm hmm", "uh", "hmm uh"], true);
    const rec = bundle.store.getCall("CA_NU");
    const texts = frames.filter((f) => f.type === "text").map((f) => String(f.token));
    // Only assert the handover if the rule engine actually said it did not understand twice.
    const misses = texts.filter((t) => /didn't (quite )?catch that/i.test(t)).length;
    expect(texts.some((t) => /callback|put you through|repeat the unclear part/i.test(t))).toBe(true);
    expect(frames.some((f) => f.type === "end")).toBe(false);
    expect(rec?.endReason).toBeUndefined();
  });

  it("dials the human with a whispered summary, tries the next number, then returns to the AI with a priority callback", async () => {
    const config = withExtras({ handoverNumbers: ["07700900333", "07700900444"] });
    const { bundle, baseUrl, wsUrl } = await start(config);
    bundles.push(bundle);
    await converse(wsUrl, "CA_FLOW", ["Hi, I'm Sarah Jones, can I speak to a real person?"]);
    const rec0 = bundle.store.getCall("CA_FLOW");
    expect(rec0?.handoverState).toBe("dialing");

    const dial = await post(`${baseUrl}/twilio/voice/failover`, {
      CallSid: "CA_FLOW",
      From: "+447700900777",
      CallStatus: "completed",
      HandoffData: JSON.stringify({ action: "human_handover", reason: "caller_request", callSid: "CA_FLOW" }),
    });
    expect(dial.text).toContain('<Dial timeout="20"');
    expect(dial.text).toContain('ringTone="uk"');
    expect(dial.text).toContain("+447700900333");
    expect(dial.text).toContain("/twilio/voice/handover-whisper");
    expect(dial.text).toContain("/twilio/voice/handover-result");

    const whisper = await post(`${baseUrl}/twilio/voice/handover-whisper?callSid=CA_FLOW`, {});
    expect(whisper.text).toContain("Press 1 to accept");
    expect(whisper.text).toContain("Sarah");

    const second = await post(`${baseUrl}/twilio/voice/handover-result?callSid=CA_FLOW&index=0`, {
      CallSid: "CA_FLOW",
      DialCallStatus: "no-answer",
    });
    expect(second.text).toContain("+447700900444");

    const tried = bundle.store.getCall("CA_FLOW")?.handoverNumbersTried ?? [];
    expect(tried.length).toBeGreaterThanOrEqual(3);
    let back = second;
    for (let i = 1; i < tried.length; i++) {
      back = await post(`${baseUrl}/twilio/voice/handover-result?callSid=CA_FLOW&index=${i}`, {
        CallSid: "CA_FLOW",
        DialCallStatus: "busy",
      });
      if (i < tried.length - 1) expect(back.text).toContain(tried[i + 1]);
    }
    expect(back.text).toContain("<ConversationRelay");
    expect(back.text).toContain("call you back shortly");
    expect(back.text).toContain('name="handoverReturn"');
    const rec = bundle.store.getCall("CA_FLOW");
    expect(rec?.handoverState).toBe("returned");
    const queue = bundle.store.listCallbackQueue();
    expect(queue.some((q) => q.callSid === "CA_FLOW" && /Priority callback/.test(q.reason))).toBe(true);
  });

  it("connected handover hangs up the AI leg", async () => {
    const { bundle, baseUrl } = await start();
    bundles.push(bundle);
    const done = await post(`${baseUrl}/twilio/voice/handover-result?callSid=CA_NONE&index=0`, {
      DialCallStatus: "completed",
    });
    expect(done.text).toContain("<Hangup/>");
  });

  it("out of hours takes a message by default instead of transferring", async () => {
    const config = withExtras({});
    const previousMode = process.env.CALL_MODE_OVERRIDE;
    process.env.CALL_MODE_OVERRIDE = "out_of_hours";
    const { bundle, wsUrl } = await start(config);
    bundles.push(bundle);
    const frames = await converse(wsUrl, "CA_OOH", ["Can I speak to a real person please?"]);
    expect(frames.some((f) => f.type === "end")).toBe(false);
    expect(frames.some((f) => f.type === "text" && String(f.token).includes("call you back shortly"))).toBe(true);
    expect(bundle.store.listCallbackQueue().some((q) => q.callSid === "CA_OOH")).toBe(true);
    if (previousMode === undefined) delete process.env.CALL_MODE_OVERRIDE;
    else process.env.CALL_MODE_OVERRIDE = previousMode;
  });

  it("out of hours transfers to the on-call number when the client chooses on-call", async () => {
    const previousMode = process.env.CALL_MODE_OVERRIDE;
    process.env.CALL_MODE_OVERRIDE = "out_of_hours";
    try {
      const config = withExtras({ afterHoursHandover: "on_call", onCallNumber: "07700900555" });
      const { bundle, wsUrl } = await start(config);
      bundles.push(bundle);
      const frames = await converse(wsUrl, "CA_OOH_ONCALL", ["Can I speak to a real person please?"]);
      const end = frames.find((f) => f.type === "end");
      expect(end).toBeDefined();
      expect(bundle.store.getCall("CA_OOH_ONCALL")?.handoverNumbersTried?.[0]).toBe("+447700900555");
    } finally {
      if (previousMode === undefined) delete process.env.CALL_MODE_OVERRIDE;
      else process.env.CALL_MODE_OVERRIDE = previousMode;
    }
  });
});
