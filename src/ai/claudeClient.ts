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
    preferredTime?: string;
  };
  sentiment: "positive" | "neutral" | "frustrated" | "angry";
  angerLevel: AngerLevel;
  callerSentiment?: "calm" | "urgent" | "frustrated";
  priorityEscalation?: boolean;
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
  /** Full next-7-days availability, labelled with weekday + date. */
  availabilitySummary?: string;
  detectedLanguage?: string;
}

const DEFAULT_ANTHROPIC_ENDPOINT = "https://api.anthropic.com/v1/messages";
export const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-4-5-20251001";
const DEFAULT_TIMEOUT_MS = 8000;
const RESPOND_TO_CALLER_TOOL = "respond_to_caller";

const RESPOND_TO_CALLER_TOOL_DEF = {
  name: RESPOND_TO_CALLER_TOOL,
  description:
    "Return the live receptionist reply and structured call-state fields for this turn. Always call this tool; never reply with unstructured prose.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      spokenText: {
        type: "string",
        description: "1-2 natural spoken UK English sentences for the caller.",
      },
      extractedFields: {
        type: "object",
        additionalProperties: false,
        properties: {
          callerName: { type: "string" },
          postcode: { type: "string" },
          address: { type: "string" },
          service: { type: "string" },
          issue: { type: "string" },
          preferredDate: { type: "string", description: "YYYY-MM-DD" },
          preferredTime: {
            type: "string",
            description:
              "Requested time of day or clock time, e.g. morning, afternoon, 09:00, 2pm.",
          },
        },
      },
      sentiment: { type: "string", enum: ["positive", "neutral", "frustrated", "angry"] },
      angerLevel: { type: "string", enum: ["calm", "frustrated", "angry"] },
      callerSentiment: {
        type: "string",
        enum: ["calm", "urgent", "frustrated"],
        description:
          "Owner-facing mood: calm for a normal booking, urgent for gas leak / flooding / no heating with baby or elderly, frustrated for complaints or angry callers.",
      },
      priorityEscalation: {
        type: "boolean",
        description:
          "True when the caller is frustrated/angry or the job is urgent (gas leak, flooding, no heating with baby/elderly, complaint, speak to the manager).",
      },
      intent: {
        type: "string",
        enum: [
          "book",
          "reschedule",
          "price_enquiry",
          "urgent_transfer",
          "callback",
          "general",
          "goodbye",
        ],
      },
      triggerWarmTransfer: {
        type: "boolean",
        description:
          "True ONLY for a genuine urgent emergency (level1_urgent) or an angry caller who explicitly demands to speak to the owner. NEVER true for rescheduling, a change of mind, general questions, or a normal booking conversation.",
      },
      readyToBook: { type: "boolean" },
      endCall: {
        type: "boolean",
        description:
          "True ONLY when the caller clearly says goodbye, 'no thanks, that's everything', or 'I'm done'. NEVER true mid-conversation when they are asking to change something or still talking.",
      },
      nextAskedField: {
        type: ["string", "null"],
        enum: ["postcode", "callerName", "address", "service", "slot", null],
      },
    },
    required: [
      "spokenText",
      "sentiment",
      "angerLevel",
      "intent",
      "triggerWarmTransfer",
      "readyToBook",
      "endCall",
    ],
  },
} as const;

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

function warnGenerateTurnFailure(reason: string): void {
  console.warn(`[claudeClient] generateTurn failed: ${reason}`);
}

function looksLikeJsonGarbage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith("```")) return true;
  if (/"spokenText"\s*:/.test(trimmed) || /"extractedFields"\s*:/.test(trimmed)) return true;
  if (/[{[]/.test(trimmed) && /[}\]]/.test(trimmed) && /"\w+"\s*:/.test(trimmed)) return true;
  return false;
}

function isCleanSpokenSentence(text: string): boolean {
  const spoken = stripMarkdownForSpeech(text);
  if (!spoken || spoken.length < 2) return false;
  if (looksLikeJsonGarbage(spoken) || looksLikeJsonGarbage(text)) return false;
  return /[A-Za-z]/.test(spoken);
}

export function parseJsonFromModelText(raw: string): Record<string, unknown> | null {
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

function claudeTurnFromParsed(parsed: Record<string, unknown>): ClaudeTurnResult | null {
  if (typeof parsed.spokenText !== "string" || !parsed.spokenText.trim()) {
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
  if (typeof rawFields.preferredTime === "string" && rawFields.preferredTime.trim()) {
    extractedFields.preferredTime = rawFields.preferredTime.trim();
  }

  return {
    spokenText: stripMarkdownForSpeech(parsed.spokenText),
    extractedFields,
    sentiment: normaliseSentiment(parsed.sentiment, angerLevel),
    angerLevel,
    callerSentiment:
      parsed.callerSentiment === "urgent" ||
      parsed.callerSentiment === "frustrated" ||
      parsed.callerSentiment === "calm"
        ? parsed.callerSentiment
        : undefined,
    priorityEscalation:
      typeof parsed.priorityEscalation === "boolean" ? parsed.priorityEscalation : undefined,
    intent: normaliseIntent(parsed.intent),
    triggerWarmTransfer: Boolean(parsed.triggerWarmTransfer),
    readyToBook: Boolean(parsed.readyToBook),
    endCall: Boolean(parsed.endCall),
    nextAskedField: normaliseAskedField(parsed.nextAskedField),
  };
}

function recoverPlainSpokenTurn(text: string): ClaudeTurnResult | null {
  if (!isCleanSpokenSentence(text)) return null;
  return {
    spokenText: stripMarkdownForSpeech(text),
    extractedFields: {},
    sentiment: "neutral",
    angerLevel: "calm",
    intent: "general",
    triggerWarmTransfer: false,
    readyToBook: false,
    endCall: false,
  };
}

type AnthropicContentBlock = {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
};

function parseAnthropicTurnContent(content: AnthropicContentBlock[] | undefined): {
  result: ClaudeTurnResult | null;
  failureReason?: string;
} {
  if (!content || content.length === 0) {
    return { result: null, failureReason: "parse failure: empty content" };
  }

  const toolBlock = content.find(
    (c) =>
      c.type === "tool_use" &&
      (c.name === RESPOND_TO_CALLER_TOOL || !c.name) &&
      c.input &&
      typeof c.input === "object" &&
      !Array.isArray(c.input)
  );
  if (toolBlock?.input && typeof toolBlock.input === "object") {
    const fromTool = claudeTurnFromParsed(toolBlock.input as Record<string, unknown>);
    if (fromTool) return { result: fromTool };
    return { result: null, failureReason: "parse failure: tool_use missing spokenText" };
  }

  const textBlock = content.find((c) => c.type === "text" && typeof c.text === "string");
  if (!textBlock?.text) {
    return { result: null, failureReason: "parse failure: no text or tool_use block" };
  }

  const parsed = parseJsonFromModelText(textBlock.text);
  if (parsed) {
    const fromJson = claudeTurnFromParsed(parsed);
    if (fromJson) return { result: fromJson };
    return { result: null, failureReason: "parse failure: JSON missing spokenText" };
  }

  const recovered = recoverPlainSpokenTurn(textBlock.text);
  if (recovered) return { result: recovered };

  return { result: null, failureReason: "parse failure: response was not structured JSON or a clean spoken sentence" };
}

export function buildClaudeSystemPrompt(ctx: ClaudeTurnContext): string {
  const { config, record, lastAskedField, returningCaller, availableSlots, availabilitySummary } = ctx;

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

  const slotsBlock = availabilitySummary?.trim()
    ? availabilitySummary.trim()
    : availableSlots.length > 0
      ? availableSlots.map((s) => `- ${s.label} (${s.startIso})`).join("\n")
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
    "PROFESSIONAL BRITISH RECEPTIONIST (CRITICAL):",
    "- Sound like a real, fluent, warm and professional British front-desk receptionist who can handle any situation.",
    "- ALWAYS stay professional. NEVER use terms of endearment or overly casual address such as 'love', 'babe', 'hun', 'darling', 'mate', 'pet', 'duck', 'dear', even if the caller uses them. Reply with 'You're welcome', 'Of course', or 'No problem at all'.",
    "- Small talk ('how are you?', 'busy day?', 'happy new year', 'thanks', weather chat): give a warm, short reply, then steer back to helping.",
    "- General or off-topic questions: answer politely and briefly, then steer back. Never invent business facts. If you do not know something about the business, say you will get someone to call back. Never invent prices, availability or policies.",
    "- Understand UK slang, idioms and regional phrasing, e.g. 'me boiler's packed in', 'no hot water', 'it's on the blink', 'cheers', 'ta', 'you alright?'.",
    "- Cope with mumbling, interruptions, repetition and callers changing topic: acknowledge briefly and continue from where the caller now is.",
    "- Perfect UK English: British spelling, prices in £, dates as '3 January', UK postcodes. Short sentences, no lists read aloud, natural turn-taking. Do not repeat the caller's full details back unless confirming a booking.",
    "- Stay calm and kind with rude or angry callers. If they ask for a person, stay upset, or there is an emergency, a human handover is arranged.",
    "- Never say you are an AI unless asked directly. If asked directly, say honestly that you are the business's virtual assistant.",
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
    "- Also set callerSentiment to 'calm', 'urgent', or 'frustrated', and priorityEscalation true for complaints, furious/ridiculous callers, 'speak to the manager', gas leak, flooding, or no heating with a baby/elderly person.",
    "- If the caller sounds angry, upset, or frustrated (e.g. waiting too long, no heating with children/elderly, frustrated with repeating themselves):",
    "  1. Immediately respond with calm, sincere empathy (e.g. 'I'm really sorry you're dealing with that — let's get this sorted for you right away.').",
    "  2. Never argue, sound defensive, or repeat robotic questions.",
    "  3. Offer a priority live transfer to the owner (set triggerWarmTransfer: true) ONLY if they are angry AND explicitly demand to speak to the owner, or if this is a genuine urgent emergency. Otherwise offer an immediate priority callback.",
    "",
    "CHANGE OF MIND / IN-CALL RESCHEDULE:",
    "- Callers can change their mind, pick a different date or time, switch morning/afternoon, or ask follow-up questions at ANY point, even AFTER a slot has already been booked in the same call.",
    "- When Already booked is yes and the caller wants to change the date or time, check the 7-day availability list, offer or confirm the new slot, and set intent: \"reschedule\", readyToBook: true, preferredDate and preferredTime once they confirm the new slot.",
    "- NEVER set triggerWarmTransfer: true or endCall: true for a date/time change, a change of mind, or a follow-up question after booking.",
    "",
    "STRICT RULES ON triggerWarmTransfer AND endCall:",
    "- triggerWarmTransfer MUST ONLY be true for genuine urgent emergencies (level1_urgent) or an angry caller who explicitly demands to speak to the owner. NEVER set it true for rescheduling, changing mind, general questions, or normal booking conversations.",
    "- endCall MUST ONLY be true when the caller clearly says goodbye / \"no thanks, that's everything\" / \"I'm done\". NEVER set it true mid-conversation when they are asking to change something or still talking.",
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
    config.extras?.faqKnowledge
      ? `OWNER FAQ / KNOWLEDGE (answer only from this text; never invent policies):\n${config.extras.faqKnowledge}`
      : "",
    config.extras?.customScript ? `CUSTOM CALL SCRIPT:\n${config.extras.customScript}` : "",
    config.extras?.qualificationQuestions?.length
      ? `LEAD QUALIFICATION QUESTIONS:\n${config.extras.qualificationQuestions.map((q) => `- ${q}`).join("\n")}`
      : "",
    config.extras?.multilingualEnabled
      ? `MULTILINGUAL: Reply in the caller's language when it is on the allow-list (${(config.extras.allowedLanguages ?? ["en-GB"]).join(", ")}). Detected language: ${record.detectedLanguage ?? "en-GB"}.`
      : "Speak British English.",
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
    `- Known preferred date: ${record.extractedFields.preferredDate ?? "unknown"}`,
    `- Known preferred time: ${record.extractedFields.preferredTime ?? record.extractedFields.preferredWindow ?? "unknown"}`,
    `- Already booked: ${record.booked ? "yes" : "no"}`,
    record.booked
      ? "- A slot is already booked on this call. If the caller changes their mind, help them reschedule in place. Do not transfer or hang up."
      : "- No slot booked yet on this call.",
    "Next 7 days calendar availability (ONLY offer dates/times listed as open; if a requested day is Closed, say so and offer the next open morning/afternoon slot):",
    slotsBlock,
    "",
    "BOOKING RULES:",
    "- If the caller asks to change the date (e.g. 'the morning on the 27th'), check the 7-day availability above.",
    "- If that date is Closed or has no slots, say so clearly and offer the next available morning or afternoon slot. Never fall back to a generic 'book or callback?' loop.",
    "- If they ask for a morning slot, offer morning times (08:00–11:59). If they ask for afternoon, offer 12:00–17:59.",
    "- Set preferredDate to YYYY-MM-DD when a date is known. Set preferredTime to morning, afternoon, or a clock time when known.",
    "- Set readyToBook true only when the caller has confirmed a specific available slot.",
    "- After a booking, a confirmed new date/time is a reschedule: set intent to reschedule and readyToBook true. Do not start a new booking.",
    "- Always reply by calling the respond_to_caller tool with the structured fields. Never reply with unstructured prose.",
    "",
    "OUTPUT FORMAT:",
    "Call the respond_to_caller tool. If you must emit text, respond ONLY with a single valid JSON object (no markdown fences, no commentary) matching this exact schema:",
    "{",
    '  "spokenText": "1-2 natural spoken UK English sentences",',
    '  "extractedFields": { "callerName"?: string, "postcode"?: string, "address"?: string, "service"?: string, "issue"?: string, "preferredDate"?: "YYYY-MM-DD", "preferredTime"?: string },',
    '  "sentiment": "positive" | "neutral" | "frustrated" | "angry",',
    '  "angerLevel": "calm" | "frustrated" | "angry",',
    '  "callerSentiment": "calm" | "urgent" | "frustrated",',
    '  "priorityEscalation": boolean,',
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
          max_tokens: 512,
          temperature: 0.3,
          system: systemPrompt,
          tools: [RESPOND_TO_CALLER_TOOL_DEF],
          tool_choice: { type: "tool", name: RESPOND_TO_CALLER_TOOL },
          messages: historyMessages,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        warnGenerateTurnFailure(`HTTP status ${res.status}`);
        return null;
      }

      const data = (await res.json()) as {
        content?: AnthropicContentBlock[];
      };
      const parsed = parseAnthropicTurnContent(data.content);
      if (!parsed.result) {
        warnGenerateTurnFailure(parsed.failureReason ?? "parse failure");
        return null;
      }
      return parsed.result;
    } catch (err) {
      const aborted =
        (err instanceof Error && err.name === "AbortError") ||
        (typeof err === "object" && err !== null && "name" in err && (err as { name?: string }).name === "AbortError");
      warnGenerateTurnFailure(aborted ? "timeout" : `request error: ${err instanceof Error ? err.message : "unknown"}`);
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
