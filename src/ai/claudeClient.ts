import type {
  AngerLevel,
  AskedField,
  CallRecord,
  ResolvedConfig,
} from "../types/index.js";

export interface ClaudeTurnResult {
  spokenText: string;
  extractedFields: {
    callerName?: string;
    postcode?: string;
    address?: string;
    service?: string;
    issue?: string;
    preferredDate?: string;
  };
  sentiment: "positive" | "neutral" | "frustrated" | "angry";
  angerLevel: AngerLevel;
  intent:
    | "book"
    | "reschedule"
    | "price_enquiry"
    | "urgent_transfer"
    | "callback"
    | "general"
    | "goodbye";
  triggerWarmTransfer: boolean;
  readyToBook: boolean;
  endCall: boolean;
  nextAskedField?: AskedField;
}

export interface ClaudeClientOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  endpoint?: string;
}

export interface ClaudeTurnContext {
  config: ResolvedConfig;
  utterance: string;
  record: CallRecord;
  lastAskedField: AskedField;
  returningCaller?: CallRecord;
  availableSlots: Array<{ startIso: string; label: string }>;
}

const DEFAULT_ANTHROPIC_ENDPOINT = "https://api.anthropic.com/v1/messages";
export const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-4-5-20251001";
const DEFAULT_TIMEOUT_MS = 8000;

/**
 * Resolves the Anthropic API key from the environment.
 * Render may hold an EMPTY ANTHROPIC_API_KEY="" alongside the populated doubled
 * name ANTHROPIC_API_KEYANTHROPIC_API_KEY (from an earlier paste mistake), so an
 * empty/whitespace value must never mask the populated fallback.
 */
export function resolveAnthropicApiKey(): string {
  return (
    process.env.ANTHROPIC_API_KEY?.trim() ||
    process.env.ANTHROPIC_API_KEYANTHROPIC_API_KEY?.trim() ||
    ""
  );
}

function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*[-•*]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseJsonFromModelText(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Try extracting the outermost JSON object if the model added prose
    const first = candidate.indexOf("{");
    const last = candidate.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        const parsed = JSON.parse(candidate.slice(first, last + 1));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function normaliseAngerLevel(val: unknown): AngerLevel {
  if (val === "angry" || val === "frustrated" || val === "calm") return val;
  return "calm";
}

function normaliseSentiment(
  val: unknown,
  angerLevel: AngerLevel
): ClaudeTurnResult["sentiment"] {
  if (val === "positive" || val === "neutral" || val === "frustrated" || val === "angry") {
    return val;
  }
  if (angerLevel === "angry") return "angry";
  if (angerLevel === "frustrated") return "frustrated";
  return "neutral";
}

function normaliseIntent(val: unknown): ClaudeTurnResult["intent"] {
  const valid = new Set([
    "book",
    "reschedule",
    "price_enquiry",
    "urgent_transfer",
    "callback",
    "general",
    "goodbye",
  ]);
  return typeof val === "string" && valid.has(val)
    ? (val as ClaudeTurnResult["intent"])
    : "general";
}

function normaliseAskedField(val: unknown): AskedField | undefined {
  if (
    val === "postcode" ||
    val === "callerName" ||
    val === "address" ||
    val === "service" ||
    val === "slot" ||
    val === null
  ) {
    return val;
  }
  return undefined;
}

export function buildClaudeSystemPrompt(ctx: ClaudeTurnContext): string {
  const { config, record, lastAskedField, returningCaller, availableSlots } = ctx;

  const servicesBlock = config.services
    .map((s) => {
      const price =
        s.fixedPriceGbp !== undefined
          ? s.fixedPriceGbp === 0
            ? s.priceNote ?? "Free quote"
            : `£${s.fixedPriceGbp}${s.priceNote ? ` (${s.priceNote})` : ""}`
          : s.priceNote ?? "Confirmed on inspection / callback";
      return `- ${s.name} (${s.durationMinutes} mins): ${price}`;
    })
    .join("\n");

  const extendedZonesBlock =
    config.postcodeRouting.extendedZones.length > 0
      ? config.postcodeRouting.extendedZones
          .map(
            (z) =>
              `- Extended outward codes [${z.outwardCodes.join(", ")}]: +£${z.surchargeGbp} (${z.disclosure})`
          )
          .join("\n")
      : "None";

  const slotsBlock =
    availableSlots.length > 0
      ? availableSlots.slice(0, 4).map((s) => `- ${s.label} (${s.startIso})`).join("\n")
      : "No immediate slots fetched — offer to arrange a callback.";

  const returningBlock = returningCaller
    ? `Returning caller: name=${returningCaller.callerName ?? "unknown"}, previous postcode=${returningCaller.postcode ?? "unknown"}, previous service=${returningCaller.serviceRequested ?? "unknown"}.`
    : "First-time caller (no prior call history).";

  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const openDays = config.businessHours.days.map((d) => dayNames[d] ?? String(d)).join(", ");

  return [
    `You are the live UK AI phone receptionist for ${config.companyName} (owner: ${config.ownerName}, industry: ${config.pack.name}).`,
    `Domain instructions: ${config.pack.llmDomainInstructions}`,
    "",
    "SPEAKING STYLE (CRITICAL — THIS IS SPOKEN ALOUD OVER A UK PHONE LINE):",
    "- Speak natural, warm, everyday British English like a real local receptionist.",
    "- Keep replies concise: 1 to 2 short sentences maximum. Never use markdown, bullet points, asterisks, or robotic phrasing.",
    "- Understand UK accents, colloquialisms, and trade terms (e.g. 'combi playing up', 'rads stone cold', 'stopcock seized', 'boiler cycling on and off', 'leaking under the sink').",
    "- When confirming a UK postcode, read it back clearly and phonetically if ambiguous.",
    "- NEVER repeat the exact same question verbatim if the caller wasn't understood — acknowledge naturally and rephrase.",
    "- When you asked for their name and they give a bare name like 'Peter Foss' or 'Dave', accept it immediately and move forward. Never treat filler like 'it\'s fine' or 'okay' as a name.",
    "",
    "ANGRY / FRUSTRATED CALLER DE-ESCALATION PROTOCOL:",
    "- Monitor tone on every turn and set angerLevel to 'calm', 'frustrated', or 'angry'.",
    "- If the caller sounds angry, upset, or frustrated (e.g. waiting too long, no heating with children/elderly, frustrated with repeating themselves):",
    "  1. Immediately respond with calm, sincere empathy (e.g. 'I'm really sorry you're dealing with that — let's get this sorted for you right away.').",
    "  2. Never argue, sound defensive, or repeat robotic questions.",
    "  3. Offer a priority live transfer to the owner (set triggerWarmTransfer: true) or an immediate priority callback.",
    "",
    "STRICT FACTUAL & PRICING RULES:",
    "- ONLY quote prices explicitly listed below. NEVER invent, estimate, or guess any price.",
    "- Never collect payment card numbers over the phone.",
    `- Business hours (${config.timezone}): ${openDays} ${config.businessHours.start}-${config.businessHours.end}.`,
    config.emergencyCalloutFeeGbp !== undefined
      ? `- Emergency call-out fee: £${config.emergencyCalloutFeeGbp}${config.emergencyCalloutDisclosure ? ` — ${config.emergencyCalloutDisclosure}` : ""}`
      : "- Emergency call-out fee: confirmed by owner.",
    "Configured services & exact GBP prices:",
    servicesBlock,
    "",
    "POSTCODE COVERAGE:",
    config.postcodeRouting.enabled
      ? `Enabled. Core outward codes: ${config.postcodeRouting.coreOutwardCodes.join(", ")}.\nExtended zones:\n${extendedZonesBlock}`
      : "Postcode restriction disabled (all UK areas accepted).",
    "",
    "LIVE CALL STATE:",
    `- ${returningBlock}`,
    `- Last question asked by receptionist (lastAskedField): ${lastAskedField ?? "none"}`,
    `- Known caller name: ${record.callerName ?? "unknown"}`,
    `- Known postcode: ${record.postcode ?? "unknown"} (zone: ${record.postcodeZone ?? "unknown"})`,
    `- Known service: ${record.serviceRequested ?? "unknown"}`,
    `- Known address: ${record.extractedFields.address ?? "unknown"}`,
    `- Known issue: ${record.extractedFields.issue ?? "unknown"}`,
    `- Already booked: ${record.booked ? "yes" : "no"}`,
    "Next available calendar slots:",
    slotsBlock,
    "",
    "OUTPUT FORMAT:",
    "Respond ONLY with a single valid JSON object (no markdown fences, no commentary) matching this exact schema:",
    "{",
    '  "spokenText": "1-2 natural spoken UK English sentences",',
    '  "extractedFields": { "callerName"?: string, "postcode"?: string, "address"?: string, "service"?: string, "issue"?: string, "preferredDate"?: "YYYY-MM-DD" },',
    '  "sentiment": "positive" | "neutral" | "frustrated" | "angry",',
    '  "angerLevel": "calm" | "frustrated" | "angry",',
    '  "intent": "book" | "reschedule" | "price_enquiry" | "urgent_transfer" | "callback" | "general" | "goodbye",',
    '  "triggerWarmTransfer": boolean,',
    '  "readyToBook": boolean,',
    '  "endCall": boolean,',
    '  "nextAskedField": "postcode" | "callerName" | "address" | "service" | "slot" | null',
    "}",
  ].join("\n");
}

export class ClaudeConversationClient {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: string;

  constructor(opts: ClaudeClientOptions = {}) {
    this.apiKey = opts.apiKey !== undefined ? opts.apiKey.trim() : resolveAnthropicApiKey();
    this.model = (opts.model ?? process.env.ANTHROPIC_MODEL ?? DEFAULT_ANTHROPIC_MODEL).trim();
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

  async generateTurn(ctx: ClaudeTurnContext): Promise<ClaudeTurnResult | null> {
    if (!this.isConfigured()) return null;

    const systemPrompt = buildClaudeSystemPrompt(ctx);

    // Build compact recent conversation history (last 10 caller/ai turns)
    const historyMessages: Array<{ role: "user" | "assistant"; content: string }> = [];
    const recentTurns = ctx.record.transcript
      .filter((t) => t.speaker === "caller" || t.speaker === "ai")
      .slice(-10);

    for (const turn of recentTurns) {
      const role: "user" | "assistant" = turn.speaker === "caller" ? "user" : "assistant";
      const last = historyMessages[historyMessages.length - 1];
      if (last && last.role === role) {
        last.content = `${last.content} ${turn.text}`.trim();
      } else {
        historyMessages.push({ role, content: turn.text });
      }
    }

    // Ensure the messages array starts with a user turn and ends with the latest utterance
    while (historyMessages.length > 0 && historyMessages[0].role !== "user") {
      historyMessages.shift();
    }
    if (historyMessages.length === 0) {
      historyMessages.push({ role: "user", content: ctx.utterance });
    }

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
          max_tokens: 380,
          temperature: 0.3,
          system: systemPrompt,
          messages: historyMessages,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        return null;
      }

      const data = (await res.json()) as {
        content?: Array<{ type: string; text?: string }>;
      };
      const textBlock = data.content?.find((c) => c.type === "text" && typeof c.text === "string");
      if (!textBlock?.text) return null;

      const parsed = parseJsonFromModelText(textBlock.text);
      if (!parsed || typeof parsed.spokenText !== "string" || !parsed.spokenText.trim()) {
        return null;
      }

      const angerLevel = normaliseAngerLevel(parsed.angerLevel);
      const rawFields =
        parsed.extractedFields && typeof parsed.extractedFields === "object"
          ? (parsed.extractedFields as Record<string, unknown>)
          : {};

      const extractedFields: ClaudeTurnResult["extractedFields"] = {};
      if (typeof rawFields.callerName === "string" && rawFields.callerName.trim()) {
        extractedFields.callerName = rawFields.callerName.trim();
      }
      if (typeof rawFields.postcode === "string" && rawFields.postcode.trim()) {
        extractedFields.postcode = rawFields.postcode.trim();
      }
      if (typeof rawFields.address === "string" && rawFields.address.trim()) {
        extractedFields.address = rawFields.address.trim();
      }
      if (typeof rawFields.service === "string" && rawFields.service.trim()) {
        extractedFields.service = rawFields.service.trim();
      }
      if (typeof rawFields.issue === "string" && rawFields.issue.trim()) {
        extractedFields.issue = rawFields.issue.trim();
      }
      if (typeof rawFields.preferredDate === "string" && /^20\d{2}-\d{2}-\d{2}$/.test(rawFields.preferredDate.trim())) {
        extractedFields.preferredDate = rawFields.preferredDate.trim();
      }

      return {
        spokenText: stripMarkdownForSpeech(parsed.spokenText),
        extractedFields,
        sentiment: normaliseSentiment(parsed.sentiment, angerLevel),
        angerLevel,
        intent: normaliseIntent(parsed.intent),
        triggerWarmTransfer: Boolean(parsed.triggerWarmTransfer),
        readyToBook: Boolean(parsed.readyToBook),
        endCall: Boolean(parsed.endCall),
        nextAskedField: normaliseAskedField(parsed.nextAskedField),
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createClaudeClientFromEnv(): ClaudeConversationClient | undefined {
  if (process.env.DISABLE_LLM === "true") return undefined;
  if (process.env.NODE_ENV === "test") return undefined;
  const apiKey = resolveAnthropicApiKey();
  if (!apiKey) return undefined;
  return new ClaudeConversationClient({ apiKey });
}

export function createDefaultClaudeClient(): ClaudeConversationClient | undefined {
  return createClaudeClientFromEnv();
}
