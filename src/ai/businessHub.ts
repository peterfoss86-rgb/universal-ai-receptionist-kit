/**
 * HVAC Business Claude Hub
 *
 * Lets the whole HVAC ResponseOps business stack (MailerLite nurture emails,
 * Shopify quote replies, Buffer social posts, Google Ads weekly summaries) use
 * the single ANTHROPIC_API_KEY already saved on the Render receptionist service.
 *
 * Guarantees:
 *  - Deterministic safety guardrails run BEFORE Claude is called, and the same
 *    checks are re-applied to Claude's output.
 *  - Draft-only: nothing here sends email, publishes posts, or touches orders.
 *  - Locked UK price list: Turnkey £300, Blueprint £79, Builder £79.
 *  - Graceful deterministic fallback when the key is missing or Claude fails.
 *
 * Uses native fetch only (no new npm dependencies), mirroring src/ai/claudeClient.ts.
 */

export const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-4-5-20251001";
const DEFAULT_ANTHROPIC_ENDPOINT = "https://api.anthropic.com/v1/messages";
const DEFAULT_TIMEOUT_MS = 10_000;

export const MAILERLITE_HVAC_ACCOUNT_ID = "2785404";
export const V10_VIDEO_FILENAME = "V10-how-it-works-3-steps-16x9.mp4" as const;
export const GOOGLE_ADS_DAILY_BUDGET_CAP_GBP = 15;

export const LOCKED_UK_PRICE_LIST = {
  turnkey: { name: "Turnkey kit", priceGbp: 300 },
  blueprint: { name: "Blueprint", priceGbp: 79 },
  builder: { name: "Builder kit", priceGbp: 79 },
} as const;

export type ProductTier = keyof typeof LOCKED_UK_PRICE_LIST;

export const LOCKED_PRICE_LIST_TEXT =
  "Official locked HVAC ResponseOps UK price list (one-off, pounds sterling only): " +
  "Turnkey kit £300; Blueprint £79; Builder kit £79. " +
  "Never quote any other price, never use £247, never use US dollars ($) or USD, and never invent statistics, reviews, or results.";

export const UK_GAS_SAFETY_SCRIPT =
  "Please stop straight away for your safety. Do not touch any electrical switches or use naked flames, open your doors and windows, turn off the gas at the meter if it is safe to do so, and call the National Gas Emergency Service immediately on 0800 111 999 (free, 24 hours a day). If anyone is in immediate danger, feels unwell, or there is a fire, call 999 right away.";

export const UK_ELECTRICAL_SAFETY_SCRIPT =
  "Please stop straight away for your safety. Do not touch the appliance, switch or socket if it is sparking, smoking or burning, and turn off the power at the fuse box only if it is safe to do so. If there is a fire or anyone is in immediate danger, call 999 right away. For electrical safety advice, contact a qualified electrician or your local electricity network on 105.";

export const CLAUDE_HUB_ENDPOINTS = [
  "GET /api/claude/status",
  "POST /api/claude/email-draft",
  "POST /api/claude/quote-draft",
  "POST /api/claude/social-draft",
  "POST /api/claude/ads-summary",
] as const;

// ---------------------------------------------------------------------------
// Deterministic guardrails
// ---------------------------------------------------------------------------

const GAS_CO_PATTERNS: RegExp[] = [
  /\bsmell(?:s|ing|ed)?\s+(?:of\s+)?gas\b/i,
  /\bgas\s+smell/i,
  /\bgassy\s+smell/i,
  /\b(?:gas|lpg)\s+leak/i,
  /\bleak(?:ing|s)?\s+gas\b/i,
  /\bcarbon\s+monoxide\b/i,
  /\bco\s+(?:alarm|detector|poisoning)\b/i,
  /\bmonoxide\b/i,
  /\bhissing\s+(?:from\s+)?(?:the\s+)?(?:gas|boiler|pipe)/i,
];

const ELECTRICAL_PATTERNS: RegExp[] = [
  /\bspark(?:s|ing|ed)\b/i,
  /\b(?:burning|burnt|burned)\s+(?:smell|electrics?|electrical|wires?|wiring|socket|plug|fuse\s*box|consumer\s+unit)\b/i,
  /\belectrics?\s+(?:are\s+|is\s+)?(?:burning|sparking|smoking|on\s+fire)\b/i,
  /\b(?:smoke|smoking)\s+(?:from|coming\s+from)\s+(?:the\s+)?(?:socket|plug|fuse\s*box|consumer\s+unit|electrics?|boiler)\b/i,
  /\belectrical\s+(?:fire|emergency|shock)\b/i,
  /\belectric\s+shock\b/i,
];

const REPAIR_ADVICE_PATTERNS: RegExp[] = [
  /\b(?:gas|technical|repair|diy|boiler|heating|electrical)\s+(?:repair\s+)?advice\b/i,
  /\bhow\s+(?:do|can|should)\s+(?:i|we|you)\s+(?:fix|repair|relight|reset|bleed|repressuri[sz]e|re-?pressuri[sz]e|service|replace|rewire)\b/i,
  /\bhow\s+to\s+(?:fix|repair|relight|reset|bleed|repressuri[sz]e|service|replace|rewire)\b/i,
  /\b(?:fix|repair|relight|repressuri[sz]e)\s+(?:my|the|our|a)\s+(?:boiler|gas|pilot|radiator|heating|fuse|electrics?)\b/i,
  /\b(?:troubleshoot|diagnos[ei])\s+(?:my|the|a)?\s*(?:boiler|gas|heating|fault)\b/i,
  /\bgas\s+safe\s+(?:work|repair)\s+(?:myself|yourself)\b/i,
];

const FINANCIAL_PATTERNS: RegExp[] = [
  /\brefund(?:s|ed|ing)?\b/i,
  /\bmoney\s+back\b/i,
  /\bcharge\s*back\b/i,
  /\b(?:change|update|amend|alter|switch|edit)\s+(?:my|the|our|your|their)?\s*(?:bank|payout|payment|billing|card)\s*(?:details|info|information|account)?\b/i,
  /\b(?:bank|payout)\s+(?:details|account)\b.*\b(?:change|update|amend|alter|new)\b/i,
  /\b(?:new|different)\s+(?:bank|payout)\s+(?:details|account)\b/i,
  /\b(?:stripe|shopify)\s+(?:billing|payouts?|refunds?)\b/i,
  /\b(?:alter|change|update|modify)\s+(?:the\s+)?(?:stripe|shopify)\s+(?:billing|payouts?|payment)/i,
  /\bsort\s+code\b/i,
  /\biban\b/i,
];

export type GuardrailHit =
  | {
      blocked: true;
      reason: "safety_emergency_blocked";
      category: "gas_co" | "electrical" | "repair_advice";
      safetyScript: string;
    }
  | { blocked: true; reason: "financial_action_requires_owner_approval"; category: "financial" }
  | { blocked: false };

/** Flattens any JSON-ish input into one searchable string. */
export function collectInputText(value: unknown, depth = 0): string {
  if (value === null || value === undefined || depth > 6) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((v) => collectInputText(v, depth + 1)).join(" \n ");
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>)
      .map((v) => collectInputText(v, depth + 1))
      .join(" \n ");
  }
  return "";
}

export function checkGuardrails(input: unknown): GuardrailHit {
  const text = collectInputText(input);
  if (GAS_CO_PATTERNS.some((p) => p.test(text))) {
    return { blocked: true, reason: "safety_emergency_blocked", category: "gas_co", safetyScript: UK_GAS_SAFETY_SCRIPT };
  }
  if (ELECTRICAL_PATTERNS.some((p) => p.test(text))) {
    return {
      blocked: true,
      reason: "safety_emergency_blocked",
      category: "electrical",
      safetyScript: UK_ELECTRICAL_SAFETY_SCRIPT,
    };
  }
  if (REPAIR_ADVICE_PATTERNS.some((p) => p.test(text))) {
    return {
      blocked: true,
      reason: "safety_emergency_blocked",
      category: "repair_advice",
      safetyScript: UK_GAS_SAFETY_SCRIPT,
    };
  }
  if (FINANCIAL_PATTERNS.some((p) => p.test(text))) {
    return { blocked: true, reason: "financial_action_requires_owner_approval", category: "financial" };
  }
  return { blocked: false };
}

// ---------------------------------------------------------------------------
// Locked pricing enforcement
// ---------------------------------------------------------------------------

export interface PricingCheck {
  ok: boolean;
  violations: string[];
}

/**
 * Checks generated text for prices outside the locked list (£300 / £79), £247,
 * USD or dollar signs. `allowedExtraGbp` lets the ads summary keep real £
 * figures that came from the supplied metrics (spend, budget, CPC).
 */
export function checkLockedPricing(text: string, allowedExtraGbp: number[] = []): PricingCheck {
  const violations: string[] = [];
  if (/\$/.test(text) || /\bUSD\b/i.test(text) || /\bdollars?\b/i.test(text)) violations.push("non_gbp_currency");
  if (/(?:£|\bGBP\s*)\s*247\b|\b247\s*(?:pounds|gbp)\b/i.test(text)) violations.push("legacy_price_247");

  const allowed = [300, 79, ...allowedExtraGbp.filter((n) => Number.isFinite(n))];
  const priceRegex = /(?:£|\bGBP\s*)\s*(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s*(?:pounds|gbp)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = priceRegex.exec(text)) !== null) {
    const raw = (m[1] ?? m[2] ?? "").replace(",", ".");
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    if (!allowed.some((a) => Math.abs(a - value) < 0.005)) violations.push(`unlocked_price_${raw}`);
  }
  return { ok: violations.length === 0, violations: [...new Set(violations)] };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type HubWorkflow = "email_draft" | "quote_draft" | "social_draft" | "ads_summary";

export interface DraftEnvelope {
  blocked: false;
  status: "draft_awaiting_owner_approval";
  autoSent: false;
  requiresOwnerSignOff: true;
  source: "claude" | "fallback";
  model: string;
  workflow: HubWorkflow;
  pricingEnforced: true;
  fallbackReason?: string;
  notes: string[];
}

export interface BlockedResponse {
  blocked: true;
  reason: "safety_emergency_blocked" | "financial_action_requires_owner_approval";
  category: string;
  message: string;
  safetyScript?: string;
  autoSent: false;
  requiresOwnerSignOff: true;
  workflow: HubWorkflow;
  claudeCalled: false;
}

export interface EmailDraftInput {
  purpose?: string;
  leadName?: string;
  businessName?: string;
  segment?: string;
  context?: string;
  notes?: string;
  [key: string]: unknown;
}

export interface QuoteDraftInput {
  customerName?: string;
  enquiry?: string;
  requestedTier?: string;
  businessType?: string;
  notes?: string;
  [key: string]: unknown;
}

export type SocialPlatform = "x" | "linkedin" | "pinterest";

export interface SocialDraftInput {
  platform?: string;
  topic?: string;
  notes?: string;
  [key: string]: unknown;
}

export interface AdsSummaryInput {
  impressions?: number;
  clicks?: number;
  spendGbp?: number;
  conversions?: number;
  dailyBudgetGbp?: number;
  maxCpcGbp?: number;
  notes?: string;
  [key: string]: unknown;
}

export interface EmailDraft extends DraftEnvelope {
  workflow: "email_draft";
  mailerLiteAccountId: string;
  subject: string;
  previewText: string;
  bodyPlain: string;
  bodyHtml: string;
  targetSegment: string;
  complianceNotes: string[];
}

export interface QuoteLine {
  tier: ProductTier;
  name: string;
  priceGbp: number;
  priceLabel: string;
}

export interface QuoteDraft extends DraftEnvelope {
  workflow: "quote_draft";
  recommendedTier: ProductTier;
  recommendedTierName: string;
  priceBreakdown: QuoteLine[];
  totalGbp: number;
  totalLabel: string;
  currency: "GBP";
  lockedPriceList: string;
  replyDraft: string;
}

export interface SocialDraft extends DraftEnvelope {
  workflow: "social_draft";
  platform: SocialPlatform;
  postText: string;
  hashtags: string[];
  suggestedScheduleNote: string;
  attachVideoReminder: typeof V10_VIDEO_FILENAME;
  scheduleOnly: true;
}

export interface AdsSummary extends DraftEnvelope {
  workflow: "ads_summary";
  headline: string;
  plainEnglishSummary: string;
  whatIsWorking: string[];
  watchouts: string[];
  safeNextSteps: string[];
  spendGuardStatus: string;
  metricsUsed: {
    impressions: number;
    clicks: number;
    spendGbp: number;
    conversions: number;
    dailyBudgetGbp: number | null;
    maxCpcGbp: number | null;
  };
}

export type HubResult<T> = T | BlockedResponse;

export interface BusinessHubOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  endpoint?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function str(v: unknown, max = 2000): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const cleaned = v.replace(/[£,\s]/g, "");
    if (cleaned !== "" && Number.isFinite(Number(cleaned))) return Number(cleaned);
  }
  return null;
}

function strArray(v: unknown, max = 8): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => x.trim())
    .slice(0, max);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function plainToHtml(plain: string): string {
  return plain
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtml(para).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

function parseJsonFromModelText(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      /* ignore */
    }
    return null;
  };
  const direct = tryParse(candidate);
  if (direct) return direct;
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first >= 0 && last > first) return tryParse(candidate.slice(first, last + 1));
  return null;
}

function normaliseTier(v: unknown): ProductTier | null {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if (s.includes("turnkey")) return "turnkey";
  if (s.includes("blueprint")) return "blueprint";
  if (s.includes("builder")) return "builder";
  return null;
}

function inferTierFromText(text: string): ProductTier {
  const s = text.toLowerCase();
  if (/\bturnkey\b/.test(s)) return "turnkey";
  if (/\bbuilder\b|\bconstruction\b|\bsurveys?\b|\bestimates?\b|\bhandovers?\b/.test(s)) return "builder";
  return "blueprint";
}

function normalisePlatform(v: unknown): SocialPlatform {
  const s = typeof v === "string" ? v.toLowerCase().trim() : "";
  if (s === "x" || s === "twitter") return "x";
  if (s === "pinterest") return "pinterest";
  return "linkedin";
}

function gbp(n: number): string {
  return Number.isInteger(n) ? `£${n}` : `£${n.toFixed(2)}`;
}

const BASE_SYSTEM_PROMPT = [
  "You are the HVAC ResponseOps business assistant for a UK business that sells digital operation kits to UK trade firms.",
  "Write in clear, friendly British English.",
  "You ONLY produce drafts for the owner (Peter) to review. You never send, publish, schedule, refund, or change anything.",
  LOCKED_PRICE_LIST_TEXT,
  "Never give gas, carbon monoxide, electrical or technical repair advice.",
  "Never approve refunds or discuss changing bank, payout or billing details.",
  "Never invent statistics, testimonials, customer numbers or results.",
  "Return ONLY a single valid JSON object, with no markdown fences and no commentary.",
].join("\n");

/**
 * Resolves the Anthropic API key shared by the receptionist and the Business Hub.
 * An empty ANTHROPIC_API_KEY="" on Render must never mask a populated
 * ANTHROPIC_API_KEYANTHROPIC_API_KEY fallback.
 */
export function resolveAnthropicApiKey(): string {
  return (
    process.env.ANTHROPIC_API_KEY?.trim() ||
    process.env.ANTHROPIC_API_KEYANTHROPIC_API_KEY?.trim() ||
    ""
  );
}

// ---------------------------------------------------------------------------
// Hub
// ---------------------------------------------------------------------------

export class BusinessClaudeHub {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: string;

  constructor(opts: BusinessHubOptions = {}) {
    this.apiKey = opts.apiKey !== undefined ? opts.apiKey.trim() : resolveAnthropicApiKey();
    this.model =
      (opts.model ?? process.env.ANTHROPIC_MODEL ?? DEFAULT_ANTHROPIC_MODEL).trim() || DEFAULT_ANTHROPIC_MODEL;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.endpoint = opts.endpoint ?? DEFAULT_ANTHROPIC_ENDPOINT;
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  getModel(): string {
    return this.model;
  }

  getStatus() {
    return {
      configured: this.isConfigured(),
      model: this.model,
      endpoints: [...CLAUDE_HUB_ENDPOINTS],
      draftOnly: true,
      lockedPriceListGbp: { turnkey: 300, blueprint: 79, builder: 79 },
    };
  }

  /** Calls the Anthropic Messages API. Returns parsed JSON or a failure reason. */
  private async callClaude(
    taskPrompt: string,
    maxTokens: number
  ): Promise<{ ok: true; json: Record<string, unknown> } | { ok: false; reason: string }> {
    if (!this.isConfigured()) return { ok: false, reason: "anthropic_api_key_missing" };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: maxTokens,
          temperature: 0.4,
          system: BASE_SYSTEM_PROMPT,
          messages: [{ role: "user", content: taskPrompt }],
        }),
        signal: controller.signal,
      });

      if (!res.ok) return { ok: false, reason: `anthropic_http_${res.status}` };

      const data = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
      const textBlock = data.content?.find((c) => c.type === "text" && typeof c.text === "string");
      if (!textBlock?.text) return { ok: false, reason: "anthropic_empty_response" };
      const parsed = parseJsonFromModelText(textBlock.text);
      if (!parsed) return { ok: false, reason: "anthropic_unparseable_response" };
      return { ok: true, json: parsed };
    } catch (err) {
      const aborted = err instanceof Error && err.name === "AbortError";
      return { ok: false, reason: aborted ? "anthropic_timeout" : "anthropic_request_failed" };
    } finally {
      clearTimeout(timer);
    }
  }

  private envelope<W extends HubWorkflow>(
    workflow: W,
    source: "claude" | "fallback",
    notes: string[],
    fallbackReason?: string
  ): DraftEnvelope & { workflow: W } {
    return {
      blocked: false,
      status: "draft_awaiting_owner_approval",
      autoSent: false,
      requiresOwnerSignOff: true,
      source,
      model: this.model,
      workflow,
      pricingEnforced: true,
      ...(fallbackReason ? { fallbackReason } : {}),
      notes,
    };
  }

  private blocked(workflow: HubWorkflow, hit: Exclude<GuardrailHit, { blocked: false }>): BlockedResponse {
    if (hit.reason === "safety_emergency_blocked") {
      return {
        blocked: true,
        reason: hit.reason,
        category: hit.category,
        message:
          "Blocked before calling Claude: gas, carbon monoxide, electrical emergency or technical repair advice. Use the standard UK safety script only.",
        safetyScript: hit.safetyScript,
        autoSent: false,
        requiresOwnerSignOff: true,
        workflow,
        claudeCalled: false,
      };
    }
    return {
      blocked: true,
      reason: hit.reason,
      category: hit.category,
      message:
        "Blocked before calling Claude: refunds, bank/payout detail changes and Stripe/Shopify billing changes need Peter to handle them personally.",
      autoSent: false,
      requiresOwnerSignOff: true,
      workflow,
      claudeCalled: false,
    };
  }

  /**
   * Guardrails on input -> Claude (or fallback) -> guardrails + locked pricing
   * re-checked on Claude's output.
   */
  private async run<T extends DraftEnvelope>(
    workflow: HubWorkflow,
    input: unknown,
    taskPrompt: string,
    maxTokens: number,
    build: (json: Record<string, unknown> | null, source: "claude" | "fallback", reason?: string) => T,
    allowedExtraGbp: number[] = []
  ): Promise<HubResult<T>> {
    const hit = checkGuardrails(input);
    if (hit.blocked) return this.blocked(workflow, hit);

    const result = await this.callClaude(taskPrompt, maxTokens);
    if (!result.ok) return build(null, "fallback", result.reason);

    const outHit = checkGuardrails(result.json);
    if (outHit.blocked) {
      const fb = build(null, "fallback", `output_${outHit.reason}`);
      fb.notes.push(
        "Claude's draft touched a blocked safety or financial topic, so a safe fallback draft was used instead."
      );
      return fb;
    }

    const draft = build(result.json, "claude");
    const pricing = checkLockedPricing(JSON.stringify(draft), allowedExtraGbp);
    if (!pricing.ok) {
      const fb = build(null, "fallback", "locked_pricing_violation");
      fb.notes.push(
        "Claude's draft broke the locked UK price list (only Turnkey £300, Blueprint £79 and Builder £79 in pounds are allowed), so it was replaced."
      );
      return fb;
    }
    return draft;
  }

  // 1. MailerLite email draft ------------------------------------------------
  async draftMailerLiteEmail(input: EmailDraftInput = {}): Promise<HubResult<EmailDraft>> {
    const purpose = str(input.purpose, 200) || "lead nurture";
    const leadName = str(input.leadName, 100);
    const businessName = str(input.businessName, 150);
    const segment = str(input.segment, 150) || "HVAC leads";
    const context = str(input.context) || str(input.notes);

    const prompt = [
      `Task: draft a UK ${purpose} email for the HVAC ResponseOps MailerLite account ${MAILERLITE_HVAC_ACCOUNT_ID}.`,
      `Lead name: ${leadName || "(unknown)"}`,
      `Lead business: ${businessName || "(unknown)"}`,
      `Target segment: ${segment}`,
      `Context: ${context || "(none)"}`,
      LOCKED_PRICE_LIST_TEXT,
      "Point readers to https://www.hvacresponseops.co.uk and keep the MailerLite unsubscribe link.",
      'JSON shape: {"subject": string, "previewText": string, "bodyPlain": string, "targetSegment": string, "complianceNotes": string[]}',
    ].join("\n");

    return this.run("email_draft", input, prompt, 1200, (json, source, reason) => {
      const greeting = leadName ? `Hi ${leadName},` : "Hi there,";
      const fallbackPlain = [
        greeting,
        "",
        "Thanks for your interest in HVAC ResponseOps. Our kits help UK trade firms follow up the calls and enquiries that arrive when nobody is free.",
        "",
        "Here are the options, all one-off prices:",
        "- Blueprint: £79, a written plan you use yourself.",
        "- Builder kit: £79, a written workflow kit for construction firms.",
        "- Turnkey kit: £300, importable flows and exact build steps you set up yourself.",
        "",
        "Have a look at https://www.hvacresponseops.co.uk and just reply if you have any questions.",
        "",
        "Best wishes,",
        "Peter",
        "HVAC ResponseOps",
      ].join("\n");

      const bodyPlain = (json && str(json.bodyPlain, 8000)) || fallbackPlain;
      const subject = (json && str(json.subject, 200)) || "Following up from HVAC ResponseOps";
      const previewText =
        (json && str(json.previewText, 300)) || "A quick follow-up on the HVAC ResponseOps kits, from £79 one-off.";
      const targetSegment = (json && str(json.targetSegment, 150)) || segment;
      const compliance = json ? strArray(json.complianceNotes) : [];

      return {
        ...this.envelope("email_draft", source, ["Draft only. Review in MailerLite before sending."], reason),
        workflow: "email_draft",
        mailerLiteAccountId: MAILERLITE_HVAC_ACCOUNT_ID,
        subject,
        previewText,
        bodyPlain,
        bodyHtml: plainToHtml(bodyPlain),
        targetSegment,
        complianceNotes: [
          ...compliance,
          "Send only to contacts who opted in; keep the MailerLite unsubscribe link in the footer (UK GDPR / PECR).",
          `Use the HVAC ResponseOps MailerLite account ${MAILERLITE_HVAC_ACCOUNT_ID} only.`,
          "Peter must approve before anything is scheduled or sent.",
        ],
      };
    });
  }

  // 2. Shopify quote draft --------------------------------------------------
  async draftShopifyQuote(input: QuoteDraftInput = {}): Promise<HubResult<QuoteDraft>> {
    const customerName = str(input.customerName, 100);
    const enquiry = str(input.enquiry) || str(input.notes);
    const requested = normaliseTier(input.requestedTier) ?? normaliseTier(enquiry);
    const businessType = str(input.businessType, 150);

    const prompt = [
      "Task: draft a reply to a customer quote or order enquiry for HVAC ResponseOps, using ONLY the locked UK price list.",
      `Customer name: ${customerName || "(unknown)"}`,
      `Business type: ${businessType || "(unknown)"}`,
      `Requested tier: ${requested ?? "(not stated)"}`,
      `Enquiry: ${enquiry || "(none)"}`,
      LOCKED_PRICE_LIST_TEXT,
      'JSON shape: {"recommendedTier": "turnkey" | "blueprint" | "builder", "replyDraft": string}',
    ].join("\n");

    return this.run("quote_draft", input, prompt, 900, (json, source, reason) => {
      const tier: ProductTier =
        (json && normaliseTier(json.recommendedTier)) || requested || inferTierFromText(`${enquiry} ${businessType}`);
      const product = LOCKED_UK_PRICE_LIST[tier];
      const line: QuoteLine = {
        tier,
        name: product.name,
        priceGbp: product.priceGbp,
        priceLabel: `${gbp(product.priceGbp)} one-off`,
      };
      const greeting = customerName ? `Hi ${customerName},` : "Hi there,";
      const fallbackReply = [
        greeting,
        "",
        `Thanks for getting in touch. Based on what you've told us, the ${product.name} looks like the best fit at ${gbp(product.priceGbp)} one-off.`,
        "",
        "For reference, our full price list is: Turnkey kit £300, Blueprint £79 and Builder kit £79, all one-off with no monthly fee to HVAC ResponseOps.",
        "",
        "You can see the details at https://www.hvacresponseops.co.uk. Let me know if you have any questions.",
        "",
        "Best wishes,",
        "Peter",
        "HVAC ResponseOps",
      ].join("\n");

      return {
        ...this.envelope(
          "quote_draft",
          source,
          ["Draft only. Peter approves before any reply is sent or order changed."],
          reason
        ),
        workflow: "quote_draft",
        recommendedTier: tier,
        recommendedTierName: product.name,
        priceBreakdown: [line],
        totalGbp: product.priceGbp,
        totalLabel: `${gbp(product.priceGbp)} one-off`,
        currency: "GBP",
        lockedPriceList: "Turnkey kit £300; Blueprint £79; Builder kit £79 (one-off, GBP)",
        replyDraft: (json && str(json.replyDraft, 6000)) || fallbackReply,
      };
    });
  }

  // 3. Buffer social post draft ---------------------------------------------
  async draftBufferSocialPost(input: SocialDraftInput = {}): Promise<HubResult<SocialDraft>> {
    const platform = normalisePlatform(input.platform);
    const topic = str(input.topic, 500) || str(input.notes, 500) || "missed calls and enquiries for UK trade firms";

    const prompt = [
      `Task: draft a ${platform} post for HVAC ResponseOps to be scheduled in Buffer (never published directly).`,
      `Topic: ${topic}`,
      LOCKED_PRICE_LIST_TEXT,
      'Keep the word "instant" if you describe the missed-call text-back.',
      platform === "x" ? "Keep the post under 260 characters." : "Keep the post concise and professional.",
      `The V10 video ${V10_VIDEO_FILENAME} will be attached.`,
      'JSON shape: {"postText": string, "hashtags": string[], "suggestedScheduleNote": string}',
    ].join("\n");

    return this.run("social_draft", input, prompt, 700, (json, source, reason) => {
      const fallbackText =
        platform === "x"
          ? "Missed a call while you're on the tools? HVAC ResponseOps helps UK trade firms send an instant text-back so the enquiry isn't lost. Blueprint £79, Turnkey kit £300. hvacresponseops.co.uk"
          : "Missed calls while you're on the tools can mean lost jobs. HVAC ResponseOps gives UK trade firms a clear way to follow up every enquiry, including an instant text-back. Start with the Blueprint at £79, or get the Turnkey kit at £300, both one-off. See how it works in three steps at hvacresponseops.co.uk.";
      let postText = (json && str(json.postText, 3000)) || fallbackText;
      if (platform === "x" && postText.length > 280) postText = postText.slice(0, 277).trimEnd() + "...";
      const hashtags = json ? strArray(json.hashtags, 6) : [];

      return {
        ...this.envelope(
          "social_draft",
          source,
          ["Draft only. Schedule in the HVAC ResponseOps Buffer account after Peter approves."],
          reason
        ),
        workflow: "social_draft",
        platform,
        postText,
        hashtags: hashtags.length
          ? hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`))
          : ["#HVAC", "#UKTrades", "#MissedCalls"],
        suggestedScheduleNote:
          (json && str(json.suggestedScheduleNote, 400)) ||
          "Schedule only (do not publish immediately) in the HVAC ResponseOps Buffer account, in a UK daytime slot.",
        attachVideoReminder: V10_VIDEO_FILENAME,
        scheduleOnly: true,
      };
    });
  }

  // 4. Google Ads weekly summary --------------------------------------------
  async summarizeGoogleAds(input: AdsSummaryInput = {}): Promise<HubResult<AdsSummary>> {
    const impressions = num(input.impressions) ?? 0;
    const clicks = num(input.clicks) ?? 0;
    const spendGbp = num(input.spendGbp) ?? 0;
    const conversions = num(input.conversions) ?? 0;
    const dailyBudgetGbp = num(input.dailyBudgetGbp);
    const maxCpcGbp = num(input.maxCpcGbp);
    const notes = str(input.notes, 1000);

    const metricsUsed = { impressions, clicks, spendGbp, conversions, dailyBudgetGbp, maxCpcGbp };
    const allowedExtra = [spendGbp, dailyBudgetGbp ?? NaN, maxCpcGbp ?? NaN, GOOGLE_ADS_DAILY_BUDGET_CAP_GBP].filter(
      (n) => Number.isFinite(n)
    );

    const overCap = dailyBudgetGbp !== null && dailyBudgetGbp > GOOGLE_ADS_DAILY_BUDGET_CAP_GBP;
    const spendGuardStatus = overCap
      ? `Over cap: daily budget ${gbp(dailyBudgetGbp as number)} is above the £${GOOGLE_ADS_DAILY_BUDGET_CAP_GBP}/day limit. Peter must approve any budget above £${GOOGLE_ADS_DAILY_BUDGET_CAP_GBP}/day.`
      : dailyBudgetGbp !== null
        ? `Within cap: daily budget ${gbp(dailyBudgetGbp)} is at or below the £${GOOGLE_ADS_DAILY_BUDGET_CAP_GBP}/day limit.`
        : `Daily budget not supplied. The approved limit is £${GOOGLE_ADS_DAILY_BUDGET_CAP_GBP}/day.`;

    const prompt = [
      "Task: write a plain-English weekly Google Ads summary for the owner of HVAC ResponseOps, using ONLY the metrics supplied.",
      `Metrics: ${JSON.stringify(metricsUsed)}`,
      `Owner notes: ${notes || "(none)"}`,
      `Spend guard: ${spendGuardStatus}`,
      "Do not invent numbers. Do not recommend raising the budget above the cap.",
      'JSON shape: {"headline": string, "plainEnglishSummary": string, "whatIsWorking": string[], "watchouts": string[], "safeNextSteps": string[]}',
    ].join("\n");

    return this.run(
      "ads_summary",
      input,
      prompt,
      900,
      (json, source, reason) => {
        const ctr = impressions > 0 ? ((clicks / impressions) * 100).toFixed(1) : null;
        const cpc = clicks > 0 ? spendGbp / clicks : null;
        const fallbackSummary = [
          `This week the ads were shown ${impressions} times and got ${clicks} clicks${ctr ? ` (a click-through rate of ${ctr}%)` : ""}.`,
          `Spend was ${gbp(spendGbp)}${cpc !== null ? `, about ${gbp(Math.round(cpc * 100) / 100)} per click` : ""}.`,
          `Conversions recorded: ${conversions}.`,
        ].join(" ");

        const whatIsWorking: string[] = [];
        if (clicks > 0) whatIsWorking.push(`The ads attracted ${clicks} clicks from ${impressions} impressions.`);
        if (conversions > 0) whatIsWorking.push(`${conversions} conversion(s) were recorded.`);
        if (!whatIsWorking.length) whatIsWorking.push("Nothing stands out yet; there is not enough activity to judge.");

        const watchouts: string[] = [];
        if (clicks > 0 && conversions === 0) {
          watchouts.push("Clicks came in but no conversions were recorded, so check the landing page and tracking.");
        }
        if (impressions === 0) watchouts.push("No impressions were recorded this week.");
        if (overCap) watchouts.push(spendGuardStatus);
        if (!watchouts.length) watchouts.push("No major issues in the supplied figures.");

        const safeNextSteps = [
          "Review the search terms report and add irrelevant searches as negatives.",
          `Keep the daily budget at or below £${GOOGLE_ADS_DAILY_BUDGET_CAP_GBP}/day unless Peter approves a change.`,
          "Check that conversion tracking is recording enquiries correctly.",
        ];

        const modelWorking = json ? strArray(json.whatIsWorking) : [];
        const modelWatchouts = json ? strArray(json.watchouts) : [];
        const modelSteps = json ? strArray(json.safeNextSteps) : [];
        const watch = modelWatchouts.length ? modelWatchouts : watchouts;

        return {
          ...this.envelope("ads_summary", source, ["Summary only. No Google Ads settings were changed."], reason),
          workflow: "ads_summary",
          headline:
            (json && str(json.headline, 200)) ||
            `Google Ads weekly summary: ${clicks} clicks, ${gbp(spendGbp)} spend, ${conversions} conversions`,
          plainEnglishSummary: (json && str(json.plainEnglishSummary, 3000)) || fallbackSummary,
          whatIsWorking: modelWorking.length ? modelWorking : whatIsWorking,
          watchouts: overCap && !watch.includes(spendGuardStatus) ? [...watch, spendGuardStatus] : watch,
          safeNextSteps: modelSteps.length ? modelSteps : safeNextSteps,
          spendGuardStatus,
          metricsUsed,
        };
      },
      allowedExtra
    );
  }
}
