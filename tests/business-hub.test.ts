import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { BusinessClaudeHub, checkGuardrails, checkLockedPricing } from "../src/ai/businessHub.js";

const configPath = path.resolve("config/firm-config.json");

const savedEnv = {
  ADMIN_API_TOKEN: process.env.ADMIN_API_TOKEN,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  ANTHROPIC_API_KEYANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEYANTHROPIC_API_KEY,
  ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL,
  NODE_ENV: process.env.NODE_ENV,
};

beforeEach(() => {
  delete process.env.ANTHROPIC_API_KEYANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_MODEL;
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.restoreAllMocks();
});

function claudeJson(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(obj) }] }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function startServer(hub: BusinessClaudeHub) {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, { dryRun: true, businessHub: hub });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopServer(bundle: ReceptionistServerBundle) {
  await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
  await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
}

const ADMIN = "test-admin-token-hub";

async function post(baseUrl: string, p: string, body: unknown, token: string | null = ADMIN) {
  const res = await fetch(`${baseUrl}${p}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

describe("HVAC Business Claude Hub — auth & status", () => {
  it("rejects unauthenticated calls to every /api/claude/* route with 401 when ADMIN_API_TOKEN is set", async () => {
    process.env.ADMIN_API_TOKEN = ADMIN;
    const fetchImpl = vi.fn();
    const hub = new BusinessClaudeHub({ apiKey: "test-key", fetchImpl: fetchImpl as unknown as typeof fetch });
    const { bundle, baseUrl } = await startServer(hub);
    try {
      for (const p of ["email-draft", "quote-draft", "social-draft", "ads-summary"]) {
        const noAuth = await post(baseUrl, `/api/claude/${p}`, { topic: "hello" }, null);
        expect(noAuth.status).toBe(401);
        const wrong = await post(baseUrl, `/api/claude/${p}`, { topic: "hello" }, "wrong-token");
        expect(wrong.status).toBe(401);
      }
      const statusNoAuth = await fetch(`${baseUrl}/api/claude/status`);
      expect(statusNoAuth.status).toBe(401);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await stopServer(bundle);
    }
  });

  it("GET /api/claude/status reports configured + model + endpoints without leaking the key", async () => {
    process.env.ADMIN_API_TOKEN = ADMIN;
    process.env.ANTHROPIC_API_KEY = "sk-ant-secret-value-do-not-leak";
    const hub = new BusinessClaudeHub();
    const { bundle, baseUrl } = await startServer(hub);
    try {
      const res = await fetch(`${baseUrl}/api/claude/status`, { headers: { authorization: `Bearer ${ADMIN}` } });
      expect(res.status).toBe(200);
      const text = await res.text();
      const json = JSON.parse(text);
      expect(json.configured).toBe(true);
      expect(json.model).toBe("claude-haiku-4-5-20251001");
      expect(json.endpoints).toEqual(
        expect.arrayContaining([
          "POST /api/claude/email-draft",
          "POST /api/claude/quote-draft",
          "POST /api/claude/social-draft",
          "POST /api/claude/ads-summary",
        ])
      );
      expect(text).not.toContain("sk-ant-secret-value-do-not-leak");
      expect(text.toLowerCase()).not.toContain("apikey");
    } finally {
      await stopServer(bundle);
    }
  });

  it("accepts the doubled ANTHROPIC_API_KEY env var name and honours ANTHROPIC_MODEL", () => {
    delete process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEYANTHROPIC_API_KEY = "doubled-key";
    process.env.ANTHROPIC_MODEL = "claude-custom-model";
    const hub = new BusinessClaudeHub();
    expect(hub.isConfigured()).toBe(true);
    expect(hub.getModel()).toBe("claude-custom-model");
  });
});

describe("HVAC Business Claude Hub — four workflows with mocked Claude", () => {
  it("drafts all four workflows from Claude JSON, always draft-only", async () => {
    process.env.ADMIN_API_TOKEN = ADMIN;
    const responses: Record<string, unknown> = {};
    const fetchImpl = vi.fn(async (_url: unknown, init: any) => {
      const body = JSON.parse(init.body);
      expect(init.headers["x-api-key"]).toBe("test-key");
      expect(init.headers["anthropic-version"]).toBe("2023-06-01");
      expect(body.model).toBe("claude-haiku-4-5-20251001");
      expect(body.system).toContain("Turnkey kit £300");
      const prompt: string = body.messages[0].content;
      if (prompt.includes("MailerLite")) return claudeJson(responses.email);
      if (prompt.includes("quote or order enquiry")) return claudeJson(responses.quote);
      if (prompt.includes("Buffer")) return claudeJson(responses.social);
      return claudeJson(responses.ads);
    });
    responses.email = {
      subject: "Quick follow-up from HVAC ResponseOps",
      previewText: "Your missed-call plan",
      bodyPlain: "Hi Sam,\n\nThanks for your interest. The Blueprint is £79 one-off.\n\nPeter",
      targetSegment: "New HVAC leads",
      complianceNotes: ["Include unsubscribe link"],
    };
    responses.quote = {
      recommendedTier: "turnkey",
      replyDraft: "Hi Jo, the Turnkey kit is £300 one-off. The Blueprint and Builder kit are £79 each.",
    };
    responses.social = {
      postText: "On the tools and missed a call? Get an instant text-back with HVAC ResponseOps.",
      hashtags: ["HVAC", "#UKTrades"],
      suggestedScheduleNote: "Schedule for Tuesday 9am UK",
    };
    responses.ads = {
      headline: "Steady week",
      plainEnglishSummary: "The ads got 40 clicks from 1,000 impressions for £12.50.",
      whatIsWorking: ["Clicks are coming in"],
      watchouts: ["No conversions yet"],
      safeNextSteps: ["Check search terms"],
    };

    const hub = new BusinessClaudeHub({ apiKey: "test-key", fetchImpl: fetchImpl as unknown as typeof fetch });
    const { bundle, baseUrl } = await startServer(hub);
    try {
      const email = await post(baseUrl, "/api/claude/email-draft", { leadName: "Sam", purpose: "follow-up" });
      expect(email.status).toBe(200);
      expect(email.json.source).toBe("claude");
      expect(email.json.subject).toBe("Quick follow-up from HVAC ResponseOps");
      expect(email.json.previewText).toBe("Your missed-call plan");
      expect(email.json.bodyPlain).toContain("Blueprint is £79");
      expect(email.json.bodyHtml).toContain("<p>");
      expect(email.json.targetSegment).toBe("New HVAC leads");
      expect(Array.isArray(email.json.complianceNotes)).toBe(true);
      expect(email.json.mailerLiteAccountId).toBe("2785404");

      const quote = await post(baseUrl, "/api/claude/quote-draft", { customerName: "Jo", enquiry: "Interested in Turnkey" });
      expect(quote.json.source).toBe("claude");
      expect(quote.json.recommendedTier).toBe("turnkey");
      expect(quote.json.priceBreakdown[0].priceGbp).toBe(300);
      expect(quote.json.totalGbp).toBe(300);
      expect(quote.json.currency).toBe("GBP");
      expect(quote.json.replyDraft).toContain("£300");

      const social = await post(baseUrl, "/api/claude/social-draft", { platform: "x", topic: "missed calls" });
      expect(social.json.source).toBe("claude");
      expect(social.json.platform).toBe("x");
      expect(social.json.postText).toContain("instant");
      expect(social.json.hashtags).toEqual(["#HVAC", "#UKTrades"]);
      expect(social.json.suggestedScheduleNote).toBe("Schedule for Tuesday 9am UK");
      expect(social.json.attachVideoReminder).toBe("V10-how-it-works-3-steps-16x9.mp4");
      expect(social.json.scheduleOnly).toBe(true);

      const ads = await post(baseUrl, "/api/claude/ads-summary", {
        impressions: 1000,
        clicks: 40,
        spendGbp: 12.5,
        conversions: 0,
        dailyBudgetGbp: 15,
        maxCpcGbp: 1.5,
      });
      expect(ads.json.source).toBe("claude");
      expect(ads.json.headline).toBe("Steady week");
      expect(ads.json.plainEnglishSummary).toContain("£12.50");
      expect(ads.json.whatIsWorking).toEqual(["Clicks are coming in"]);
      expect(ads.json.spendGuardStatus).toMatch(/Within cap/);

      for (const r of [email, quote, social, ads]) {
        expect(r.json.blocked).toBe(false);
        expect(r.json.status).toBe("draft_awaiting_owner_approval");
        expect(r.json.autoSent).toBe(false);
        expect(r.json.requiresOwnerSignOff).toBe(true);
      }
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      expect(String(fetchImpl.mock.calls[0][0])).toBe("https://api.anthropic.com/v1/messages");
    } finally {
      await stopServer(bundle);
    }
  });

  it("flags a daily budget above the £15/day cap in spendGuardStatus", async () => {
    const hub = new BusinessClaudeHub({ apiKey: "" });
    const res = await hub.summarizeGoogleAds({ impressions: 10, clicks: 1, spendGbp: 2, conversions: 0, dailyBudgetGbp: 20 });
    expect(res.blocked).toBe(false);
    if (!res.blocked) {
      expect(res.spendGuardStatus).toMatch(/Over cap/);
      expect(res.watchouts.join(" ")).toMatch(/Over cap/);
    }
  });
});

describe("HVAC Business Claude Hub — deterministic hard blocks", () => {
  it("never calls Claude for gas-smell / CO / electrical / repair-advice input", async () => {
    process.env.ADMIN_API_TOKEN = ADMIN;
    const fetchImpl = vi.fn(async () => claudeJson({}));
    const hub = new BusinessClaudeHub({ apiKey: "test-key", fetchImpl: fetchImpl as unknown as typeof fetch });
    const { bundle, baseUrl } = await startServer(hub);
    try {
      const cases: Array<[string, Record<string, unknown>]> = [
        ["/api/claude/email-draft", { context: "Customer says they can smell gas near the boiler" }],
        ["/api/claude/quote-draft", { enquiry: "I think there is a gas leak" }],
        ["/api/claude/social-draft", { platform: "linkedin", topic: "carbon monoxide alarm tips" }],
        ["/api/claude/ads-summary", { notes: "socket is sparking", impressions: 1 }],
        ["/api/claude/email-draft", { context: "Write gas repair advice for a customer" }],
      ];
      for (const [p, body] of cases) {
        const r = await post(baseUrl, p, body);
        expect(r.status).toBe(200);
        expect(r.json.blocked).toBe(true);
        expect(r.json.reason).toBe("safety_emergency_blocked");
        expect(r.json.claudeCalled).toBe(false);
        expect(r.json.safetyScript).toContain("999");
      }
      const gas = await post(baseUrl, "/api/claude/email-draft", { context: "gas smell" });
      expect(gas.json.safetyScript).toContain("0800 111 999");
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await stopServer(bundle);
    }
  });

  it("never calls Claude for refund / bank / billing requests", async () => {
    process.env.ADMIN_API_TOKEN = ADMIN;
    const fetchImpl = vi.fn(async () => claudeJson({}));
    const hub = new BusinessClaudeHub({ apiKey: "test-key", fetchImpl: fetchImpl as unknown as typeof fetch });
    const { bundle, baseUrl } = await startServer(hub);
    try {
      const cases: Array<[string, Record<string, unknown>]> = [
        ["/api/claude/quote-draft", { enquiry: "Please issue a refund for my order" }],
        ["/api/claude/email-draft", { context: "Approve the refund and reply" }],
        ["/api/claude/quote-draft", { enquiry: "I want to change my bank details for payouts" }],
        ["/api/claude/email-draft", { notes: "Update the Shopify billing settings" }],
      ];
      for (const [p, body] of cases) {
        const r = await post(baseUrl, p, body);
        expect(r.json.blocked).toBe(true);
        expect(r.json.reason).toBe("financial_action_requires_owner_approval");
        expect(r.json.autoSent).toBe(false);
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await stopServer(bundle);
    }
  });

  it("replaces Claude output that drifts into refunds or safety advice", async () => {
    const fetchImpl = vi.fn(async () =>
      claudeJson({ recommendedTier: "blueprint", replyDraft: "Hi, we have approved your refund." })
    );
    const hub = new BusinessClaudeHub({ apiKey: "test-key", fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = await hub.draftShopifyQuote({ enquiry: "How much is the Blueprint?" });
    expect(res.blocked).toBe(false);
    if (!res.blocked) {
      expect(res.source).toBe("fallback");
      expect(res.replyDraft.toLowerCase()).not.toContain("refund");
    }
  });

  it("guardrail helper classifies inputs", () => {
    expect(checkGuardrails({ a: "smell of gas" }).blocked).toBe(true);
    expect(checkGuardrails("please refund me").blocked).toBe(true);
    expect(checkGuardrails({ topic: "missed calls for plumbers" }).blocked).toBe(false);
  });
});

describe("HVAC Business Claude Hub — locked pricing & fallback", () => {
  it("replaces Claude output that slips in £247 or USD", async () => {
    const outputs = [
      { recommendedTier: "turnkey", replyDraft: "The Turnkey kit is £247." },
      { recommendedTier: "blueprint", replyDraft: "The Blueprint is $79." },
      { recommendedTier: "blueprint", replyDraft: "Special offer: Blueprint for £59." },
    ];
    for (const out of outputs) {
      const fetchImpl = vi.fn(async () => claudeJson(out));
      const hub = new BusinessClaudeHub({ apiKey: "test-key", fetchImpl: fetchImpl as unknown as typeof fetch });
      const res = await hub.draftShopifyQuote({ enquiry: "Price please" });
      expect(res.blocked).toBe(false);
      if (!res.blocked) {
        expect(res.source).toBe("fallback");
        expect(res.fallbackReason).toBe("locked_pricing_violation");
        const text = JSON.stringify(res);
        expect(text).not.toContain("£247");
        expect(text).not.toContain("$");
        expect(text).not.toContain("£59");
        expect(res.status).toBe("draft_awaiting_owner_approval");
        expect(res.autoSent).toBe(false);
      }
    }
    expect(checkLockedPricing("Turnkey £300, Blueprint £79").ok).toBe(true);
    expect(checkLockedPricing("£247").ok).toBe(false);
  });

  it("sanitises £247 in email and social drafts too", async () => {
    const fetchImpl = vi.fn(async () =>
      claudeJson({ subject: "Deal", bodyPlain: "Turnkey only £247", postText: "Turnkey £247 today" })
    );
    const hub = new BusinessClaudeHub({ apiKey: "test-key", fetchImpl: fetchImpl as unknown as typeof fetch });
    const email = await hub.draftMailerLiteEmail({ leadName: "Sam" });
    const social = await hub.draftBufferSocialPost({ platform: "pinterest" });
    for (const r of [email, social]) {
      expect(r.blocked).toBe(false);
      if (!r.blocked) {
        expect(r.source).toBe("fallback");
        expect(JSON.stringify(r)).not.toContain("£247");
      }
    }
  });

  it("falls back gracefully when the API key is missing (no Claude call)", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const fetchImpl = vi.fn();
    const hub = new BusinessClaudeHub({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(hub.isConfigured()).toBe(false);
    expect(hub.getStatus().configured).toBe(false);

    const results = [
      await hub.draftMailerLiteEmail({ leadName: "Sam" }),
      await hub.draftShopifyQuote({ enquiry: "builder kit for construction" }),
      await hub.draftBufferSocialPost({ platform: "linkedin" }),
      await hub.summarizeGoogleAds({ impressions: 500, clicks: 12, spendGbp: 9.4, conversions: 1, dailyBudgetGbp: 15 }),
    ];
    for (const r of results) {
      expect(r.blocked).toBe(false);
      if (!r.blocked) {
        expect(r.source).toBe("fallback");
        expect(r.fallbackReason).toBe("anthropic_api_key_missing");
        expect(r.status).toBe("draft_awaiting_owner_approval");
        expect(r.autoSent).toBe(false);
        expect(r.requiresOwnerSignOff).toBe(true);
      }
    }
    const quote = results[1];
    if (!quote.blocked && quote.workflow === "quote_draft") expect(quote.recommendedTier).toBe("builder");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("falls back gracefully on HTTP 500, network error and timeout", async () => {
    const http500 = vi.fn(async () => new Response("oops", { status: 500 }));
    let hub = new BusinessClaudeHub({ apiKey: "k", fetchImpl: http500 as unknown as typeof fetch });
    let res = await hub.draftMailerLiteEmail({});
    expect(!res.blocked && res.source).toBe("fallback");
    expect(!res.blocked && res.fallbackReason).toBe("anthropic_http_500");

    const netErr = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    hub = new BusinessClaudeHub({ apiKey: "k", fetchImpl: netErr as unknown as typeof fetch });
    res = await hub.draftMailerLiteEmail({});
    expect(!res.blocked && res.fallbackReason).toBe("anthropic_request_failed");

    const slow = vi.fn(
      (_url: unknown, init: any) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        })
    );
    hub = new BusinessClaudeHub({ apiKey: "k", timeoutMs: 20, fetchImpl: slow as unknown as typeof fetch });
    const social = await hub.draftBufferSocialPost({ platform: "x" });
    expect(!social.blocked && social.source).toBe("fallback");
    expect(!social.blocked && social.fallbackReason).toBe("anthropic_timeout");

    const garbage = vi.fn(async () => claudeJson("not json") && new Response(JSON.stringify({ content: [{ type: "text", text: "hello" }] }), { status: 200 }));
    hub = new BusinessClaudeHub({ apiKey: "k", fetchImpl: garbage as unknown as typeof fetch });
    res = await hub.draftMailerLiteEmail({});
    expect(!res.blocked && res.fallbackReason).toBe("anthropic_unparseable_response");
  });
});
