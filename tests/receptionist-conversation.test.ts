import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { normaliseUkSlang, stripEndearments } from "../src/ai/manners.js";
import { buildClaudeSystemPrompt } from "../src/ai/claudeClient.js";

const configPath = path.resolve("config/firm-config.json");
const BANNED = /\b(love|babe|hun|honey|darling|mate|pet|duck|sweetheart|sweetie|dear|dearie)\b/i;

async function start() {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, { dryRun: true });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, config, wsUrl: `ws://127.0.0.1:${port}/conversation-relay` };
}

async function converse(wsUrl: string, callSid: string, prompts: Array<string | null>) {
  const ws = new WebSocket(wsUrl);
  const frames: Record<string, unknown>[] = [];
  ws.on("message", (raw) => frames.push(JSON.parse(raw.toString("utf8"))));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "setup", callSid, from: "+447700900888" }));
  for (const p of prompts) {
    if (p === null) ws.send(JSON.stringify({ type: "prompt", voicePrompt: "" }));
    else ws.send(JSON.stringify({ type: "prompt", voicePrompt: p }));
    await new Promise((r) => setTimeout(r, 250));
  }
  await new Promise((r) => setTimeout(r, 300));
  ws.close();
  return frames.filter((f) => f.type === "text" || f.type === "end");
}

const texts = (frames: Record<string, unknown>[]) => frames.filter((f) => f.type === "text").map((f) => String(f.token));

describe("Professional British receptionist conversation suite", () => {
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

  async function run(sid: string, prompts: Array<string | null>) {
    const s = await start();
    bundles.push(s.bundle);
    const frames = await converse(s.wsUrl, sid, prompts);
    return { ...s, frames, replies: texts(frames) };
  }

  const smallTalk: Array<[string, string, RegExp]> = [
    ["C01 hello how are you", "Hello, how are you?", /very well, thank you/i],
    ["C02 you alright", "You alright?", /very well, thank you/i],
    ["C03 busy day", "Busy day?", /busy day/i],
    ["C04 happy new year", "Happy new year!", /happy new year to you too/i],
    ["C05 weather chat", "Lovely weather today, isn't it?", /how can I help/i],
    ["C06 thanks love", "Thanks love", /you're welcome/i],
    ["C07 cheers", "Cheers", /you're welcome/i],
    ["C08 ta mate", "Ta mate", /you're welcome/i],
  ];
  for (const [name, prompt, expected] of smallTalk) {
    it(`${name}: warm short reply that steers back`, async () => {
      const { replies } = await run(`CA_${name.slice(0, 3)}`, [prompt]);
      expect(replies.length).toBeGreaterThan(0);
      expect(replies[0]).toMatch(expected);
      expect(replies[0].split(/[.!?]+/).filter(Boolean).length).toBeLessThanOrEqual(3);
    });
  }

  it("C09 small talk then a real request continues normally", async () => {
    const { replies } = await run("CA_C09", ["Hello, how are you?", "I need to book a boiler service"]);
    expect(replies[0]).toMatch(/very well/i);
    expect(replies[1]).not.toMatch(/very well/i);
  });

  it("C10 off-topic question answered politely without inventing", async () => {
    const { replies } = await run("CA_C10", ["Who won the football last night?"]);
    expect(replies[0]).toMatch(/afraid I can't help with that/i);
  });

  it("C11 unknown business fact offers a callback instead of inventing", async () => {
    const { replies } = await run("CA_C11", ["Do you offer finance on new boilers?"]);
    expect(replies[0]).toMatch(/call you back/i);
    expect(replies[0]).not.toMatch(/£\d/);
  });

  it("C12 price enquiry only quotes configured prices in pounds", async () => {
    const { replies, config } = await run("CA_C12", ["How much is a boiler service?"]);
    const prices = config.services.map((s) => s.fixedPriceGbp).filter((p): p is number => typeof p === "number");
    for (const m of replies[0].matchAll(/£(\d+)/g)) {
      expect(prices).toContain(Number(m[1]));
    }
    expect(replies[0]).not.toMatch(/\$/);
  });

  const slang: Array<[string, string, string]> = [
    ["C13", "Me boiler's packed in", "my boiler is broken"],
    ["C14", "The heating is on the blink", "the heating is not working"],
    ["C15", "Me radiators are knackered", "my radiators are broken"],
  ];
  for (const [id, input, expected] of slang) {
    it(`${id} understands UK slang: ${input}`, () => {
      expect(normaliseUkSlang(input).toLowerCase()).toBe(expected);
    });
  }

  it("C16 slang request is handled as a repair request, not misunderstood", async () => {
    const { replies } = await run("CA_C16", ["Me boiler's packed in, no hot water"]);
    expect(replies[0]).not.toMatch(/didn't (quite )?catch/i);
  });

  it("C17 mumbling is tolerated and two unclear turns lead to a human handover", async () => {
    const { frames } = await run("CA_C17", ["mm hmm", "uh", "hmm uh"]);
    const replies = texts(frames);
    expect(replies.some((t) => /say just that part again|repeat the unclear part/i.test(t))).toBe(true);
    expect(replies.some((t) => /callback|put you through/i.test(t))).toBe(true);
    expect(frames.some((f) => f.type === "end")).toBe(false);
  });

  it("C18 caller repeating themselves gets a reply each time", async () => {
    const { replies } = await run("CA_C18", ["I need a boiler repair", "I said I need a boiler repair"]);
    expect(replies.length).toBe(2);
    expect(replies[1].length).toBeGreaterThan(0);
  });

  it("C19 caller changing topic is followed", async () => {
    const { replies } = await run("CA_C19", ["I want to book a service", "Actually, how much is a boiler service?"]);
    expect(replies[1].length).toBeGreaterThan(0);
  });

  it("C20 silence: gentle prompt, then polite goodbye with a text follow-up", async () => {
    const s = await start();
    bundles.push(s.bundle);
    const frames = await converse(s.wsUrl, "CA_C20", ["Hello, I need some help", null, null, null]);
    const replies = texts(frames);
    expect(replies.some((t) => /still there/i.test(t))).toBe(true);
    expect(replies.some((t) => /still here/i.test(t))).toBe(true);
    expect(replies.some((t) => /goodbye/i.test(t) && /text/i.test(t))).toBe(true);
    expect(frames.some((f) => f.type === "end" && String(f.handoffData).includes("caller_silent"))).toBe(true);
    const call = s.bundle.store.getCall("CA_C20");
    expect((call?.smsSentIds ?? []).length).toBeGreaterThan(0);
  });

  it("C21 interruption is recorded and the call continues", async () => {
    const s = await start();
    bundles.push(s.bundle);
    const ws = new WebSocket(s.wsUrl);
    const frames: Record<string, unknown>[] = [];
    ws.on("message", (raw) => frames.push(JSON.parse(raw.toString("utf8"))));
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    ws.send(JSON.stringify({ type: "setup", callSid: "CA_C21", from: "+447700900888" }));
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "I want to book a service" }));
    await new Promise((r) => setTimeout(r, 250));
    ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "I want to" }));
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Sorry, actually I need a repair" }));
    await new Promise((r) => setTimeout(r, 300));
    ws.close();
    const call = s.bundle.store.getCall("CA_C21");
    expect(call?.transcript.some((t) => t.text.includes("barge-in"))).toBe(true);
    expect(texts(frames).length).toBeGreaterThanOrEqual(2);
  });

  const polite: Array<[string, string]> = [
    ["C22 caller says love", "Thanks love, can you book me in?"],
    ["C23 caller says mate", "Cheers mate, how much is a service?"],
    ["C24 caller says darling", "Hello darling, are you open on Saturday?"],
    ["C25 caller says hun", "Hi hun, I need someone to look at my boiler"],
  ];
  for (const [name, prompt] of polite) {
    it(`${name}: replies stay professional with no endearments`, async () => {
      const { replies } = await run(`CA_${name.slice(0, 3)}`, [prompt]);
      expect(replies.length).toBeGreaterThan(0);
      for (const r of replies) expect(r).not.toMatch(BANNED);
    });
  }

  it("C26 endearment filter removes terms of address but keeps normal words", () => {
    expect(stripEndearments("Thanks, love.")).toBe("Thanks.");
    expect(stripEndearments("No problem, mate.")).toBe("No problem.");
    expect(stripEndearments("Of course, darling")).toBe("Of course.");
    expect(stripEndearments("You're welcome.")).toBe("You're welcome.");
    expect(stripEndearments("Lovely, thanks for calling.")).toBe("Lovely, thanks for calling.");
  });

  it("C27 angry caller is handled calmly and handed to a human", async () => {
    const { frames, replies } = await run("CA_C27", ["This is ridiculous, I have been waiting all week and nobody turns up"]);
    for (const r of replies) expect(r).not.toMatch(BANNED);
    expect(frames.some((f) => f.type === "end" && String(f.handoffData).includes("human_handover"))).toBe(true);
  });

  it("C28 does not volunteer being an AI, but answers honestly when asked", async () => {
    const a = await run("CA_C28a", ["Hello, how are you?", "I need a boiler service"]);
    for (const r of a.replies) expect(r).not.toMatch(/\b(AI|virtual assistant|robot)\b/i);
    const b = await run("CA_C28b", ["Am I talking to a robot?"]);
    expect(b.replies[0]).toMatch(/virtual assistant/i);
  });

  it("C29 system prompt carries the professional British receptionist rules", () => {
    const config = loadConfigFromDisk(configPath);
    const prompt = buildClaudeSystemPrompt({
      config,
      record: {
        callSid: "CA_P",
        callerPhone: "+447700900888",
        startedAt: new Date().toISOString(),
        durationSeconds: 0,
        category: "Callback Needed",
        safetyAlerts: [],
        extractedFields: {},
        booked: false,
        transcript: [],
        smsSentIds: [],
        fsmSynced: false,
        estimatedCostGbp: 0,
      },
      lastAskedField: null,
      availableSlots: [],
    } as never);
    expect(prompt).toContain("NEVER use terms of endearment");
    expect(prompt).toContain("virtual assistant");
    expect(prompt).toContain("packed in");
    expect(prompt).toContain("3 January");
  });

  it("C30 replies use UK English conventions (no dollar signs, no US spelling)", async () => {
    const { replies } = await run("CA_C30", ["How much is a boiler service?", "Can I book for next week?"]);
    for (const r of replies) {
      expect(r).not.toMatch(/\$/);
      expect(r).not.toMatch(/\b(color|organize|apologize|center)\b/i);
    }
  });
});
