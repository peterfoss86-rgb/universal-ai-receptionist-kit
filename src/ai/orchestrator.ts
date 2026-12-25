import { detectSpamOrSalesCall, runSafetyTriage } from "../triage/safetyTriage.js";
import { checkPostcodeServiceArea, normaliseUkPostcode } from "../routing/postcodeRouter.js";
import {
  createDefaultClaudeClient,
  type ClaudeConversationClient,
} from "./claudeClient.js";
import type { CalendarAdapter } from "../integrations/calendar.js";
import type { FsmAdapter } from "../integrations/fsm.js";
import type { SmsService } from "../integrations/sms.js";
import type { ReceptionistStore } from "../dashboard/store.js";
import type {
  AngerLevel,
  AskedField,
  CallOperatingMode,
  CallRecord,
  ResolvedConfig,
  ServiceOffering,
} from "../types/index.js";

export interface TurnOutcome {
  spokenText: string;
  endCall: boolean;
  triggerWarmTransfer?: boolean;
  handoffData?: Record<string, unknown>;
  latencyMs: number;
}

export interface CallSession {
  callSid: string;
  callerPhone: string;
  operatingMode: CallOperatingMode;
  startedAtMs: number;
  returningCaller?: CallRecord;
  record: CallRecord;
  lastInterrupted: boolean;
  safetyBlocked: boolean;
  warmTransferRequested: boolean;
  outOfHoursQuiet: boolean;
  lastAskedField: AskedField;
  postcodeAttempts: number;
  postcodeSmsFallbackSent: boolean;
}

const NON_NAME_WORDS = new Set([
  "fine",
  "okay",
  "ok",
  "yes",
  "no",
  "yeah",
  "yep",
  "nope",
  "nah",
  "sure",
  "thanks",
  "thank",
  "please",
  "test",
  "testing",
  "hello",
  "hi",
  "hey",
  "good",
  "great",
  "alright",
  "right",
  "calling",
  "looking",
  "having",
  "booking",
  "trying",
  "asking",
  "boiler",
  "heating",
  "pipe",
  "leak",
  "leaking",
  "emergency",
  "urgent",
  "broken",
  "cold",
  "hot",
  "water",
  "gas",
  "sorry",
  "nothing",
  "none",
  "cancel",
  "stop",
  "wait",
  "hold",
  "mate",
  "cheers",
  "bye",
  "goodbye",
  "today",
  "tomorrow",
  "now",
  "later",
  "morning",
  "afternoon",
  "evening",
  "here",
  "there",
  "that",
  "this",
  "what",
  "why",
  "how",
  "who",
  "where",
  "when",
  "just",
  "really",
  "very",
  "actually",
  "not",
  "working",
  "problem",
  "issue",
  "help",
  "service",
  "quote",
  "price",
  "cost",
  "postcode",
  "address",
  "ridiculous",
  "furious",
  "livid",
  "angry",
  "frustrated",
  "annoyed",
  "upset",
  "freezing",
  "useless",
  "terrible",
  "awful",
  "horrible",
  "unacceptable",
  "disgusting",
  "bad",
  "worse",
  "worst",
  "crazy",
  "mad",
  "insane",
  "impossible",
  "still",
  "already",
  "about",
  "from",
  "with",
  "for",
  "the",
  "my",
  "in",
  "on",
  "at",
  // Closing / filler phrases must never be captured as a caller's name
  // (live call: "I'm done" was captured as the name "I'm Done").
  "done",
  "finished",
  "complete",
  "completed",
  "all",
]);

const NATO_PHONETIC_TO_CHAR: Record<string, string> = {
  alpha: "A",
  alfa: "A",
  bravo: "B",
  charlie: "C",
  delta: "D",
  echo: "E",
  foxtrot: "F",
  golf: "G",
  hotel: "H",
  india: "I",
  juliet: "J",
  juliett: "J",
  kilo: "K",
  lima: "L",
  mike: "M",
  november: "N",
  oscar: "O",
  papa: "P",
  quebec: "Q",
  romeo: "R",
  sierra: "S",
  tango: "T",
  uniform: "U",
  victor: "V",
  whiskey: "W",
  whisky: "W",
  xray: "X",
  yankee: "Y",
  zulu: "Z",
};

const SPOKEN_DIGIT_TO_CHAR: Record<string, string> = {
  zero: "0",
  oh: "0",
  nought: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

/**
 * Normalises spoken UK postcodes before handing them to the postcode router:
 *  - NATO phonetic words: "Tango Quebec one four Alpha Echo" -> "T Q 1 4 A E"
 *  - spoken digits: "one" -> "1", "zero"/"oh" -> "0"
 *  - "B for Bravo" / "D as in Delta" style clarifications -> the letter
 *  - spaced letters: "T Q 1 4 A E" -> "TQ1 4AE" (resolved by the router)
 */
export function normaliseSpokenUkPostcode(rawInput: string): string {
  let text = rawInput
    .toLowerCase()
    .replace(/[\u2019']/g, "'")
    .replace(/\bx[\s-]?ray\b/g, "xray")
    .replace(/[,.;:!?/\-]+/g, " ");

  // "B for Bravo", "D as in Delta", "T like Tango" -> keep the phonetic word only
  text = text.replace(
    /\b[a-z]\s+(?:for|as\s+in|like|is\s+for)\s+([a-z]+)\b/g,
    (m, word: string) => (NATO_PHONETIC_TO_CHAR[word] ? " " + word + " " : m)
  );

  const tokens = text.split(/\s+/).filter(Boolean).map((tok) => {
    if (NATO_PHONETIC_TO_CHAR[tok]) return NATO_PHONETIC_TO_CHAR[tok];
    if (SPOKEN_DIGIT_TO_CHAR[tok]) return SPOKEN_DIGIT_TO_CHAR[tok];
    return tok;
  });
  return tokens.join(" ");
}

/** Extracts a normalised UK postcode ("TQ1 4AE") from spoken / phonetic / spaced input. */
export function extractSpokenUkPostcode(rawInput: string): string | null {
  return normaliseUkPostcode(rawInput) ?? normaliseUkPostcode(normaliseSpokenUkPostcode(rawInput));
}

function normaliseClosingText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2019']/g, "'")
    .replace(/[^a-z0-9'\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const CLOSING_FILLER_WORDS = new Set([
  "no", "nope", "nah", "thank", "thanks", "thankyou", "you", "nothing", "else",
  "that's", "thats", "that", "is", "it's", "its", "all", "fine", "i'm", "im", "i",
  "am", "done", "now", "good", "bye", "goodbye", "cheers", "ok", "okay", "lovely",
  "great", "perfect", "brilliant", "cool", "right", "then", "for", "today", "much",
  "very", "well", "so", "just", "it", "ta", "mate", "finished", "and",
]);

const CLOSING_SIGNAL_WORDS = new Set([
  "no", "nope", "nah", "thank", "thanks", "thankyou", "nothing", "all", "fine",
  "done", "good", "bye", "goodbye", "cheers", "finished", "ta",
]);

/**
 * True when, after a booking, the caller's utterance is purely a closing /
 * negative phrase such as "No. Thank you." or "No. That's fine. I'm done now. I'm done."
 */
export function isPostBookingClosingPhrase(utterance: string): boolean {
  const n = normaliseClosingText(utterance);
  if (!n) return false;
  const words = n.split(" ");
  if (!words.every((w) => CLOSING_FILLER_WORDS.has(w))) return false;
  return words.some((w) => CLOSING_SIGNAL_WORDS.has(w));
}

/** True for a short affirmative reply such as "Yes." / "Yeah" / "Yes please". */
export function isShortAffirmative(utterance: string): boolean {
  const n = normaliseClosingText(utterance);
  return /^(?:yes|yeah|yep|yea|yes please|yeah please|sure|please|go on|i do|there is)(?: please)?$/.test(n);
}

/** True when the caller explicitly corrects their name, e.g. "actually my name is ...". */
export function isExplicitNameCorrection(utterance: string): boolean {
  return (
    /\bactually\b[^.?!]*\b(?:my\s+name\s+is|name's|it's|its|i'm|im|i\s+am|call\s+me|this\s+is)\b/i.test(utterance) ||
    /\b(?:sorry|correction|no)[,\s]+(?:my\s+name\s+is|name's)\b/i.test(utterance) ||
    /\bmy\s+name\s+is\s+(?:actually|really)\b/i.test(utterance)
  );
}

function formatNameCandidate(raw: string): string | undefined {
  const words = raw
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0 || words.length > 3) return undefined;

  for (const w of words) {
    if (!/^[A-Za-z][A-Za-z'\-]{1,24}$/.test(w)) return undefined;
    if (NON_NAME_WORDS.has(w.toLowerCase())) return undefined;
  }

  return words
    .map((w) =>
      w
        .split(/(['\-])/)
        .map((part) =>
          part === "'" || part === "-"
            ? part
            : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
        )
        .join("")
    )
    .join(" ");
}

function detectRuleBasedAnger(text: string): AngerLevel {
  if (
    /\b(?:ridiculous|furious|livid|useless|terrible|disgusting|unacceptable|fed\s+up|sick\s+of|bloody|fucking|pissed\s+off|speak\s+to\s+(?:a\s+real\s+person|the\s+manager|the\s+owner)|kept\s+repeating|waste\s+of\s+time)\b/i.test(
      text
    )
  ) {
    return "angry";
  }
  if (
    /\b(?:frustrated|annoyed|freezing|waiting\s+(?:all\s+day|for\s+hours|ages)|oh\s+my\s+god|come\s+on|already\s+told\s+you)\b/i.test(
      text
    )
  ) {
    return "frustrated";
  }
  return "calm";
}

export class ConversationOrchestrator {
  private readonly config: ResolvedConfig;
  private readonly calendar: CalendarAdapter;
  private readonly fsm: FsmAdapter;
  private readonly sms: SmsService;
  private readonly store: ReceptionistStore;
  private readonly claudeClient?: ClaudeConversationClient;

  constructor(deps: {
    config: ResolvedConfig;
    calendar: CalendarAdapter;
    fsm: FsmAdapter;
    sms: SmsService;
    store: ReceptionistStore;
    claudeClient?: ClaudeConversationClient;
  }) {
    this.config = deps.config;
    this.calendar = deps.calendar;
    this.fsm = deps.fsm;
    this.sms = deps.sms;
    this.store = deps.store;
    this.claudeClient = deps.claudeClient ?? createDefaultClaudeClient();
  }

  createSession(params: {
    callSid: string;
    callerPhone: string;
    operatingMode: CallOperatingMode;
    nowMs?: number;
  }): CallSession {
    const nowMs = params.nowMs ?? Date.now();
    const returningCaller = this.store.findRecentCallerHistory(params.callerPhone);

    const record: CallRecord = {
      callSid: params.callSid,
      callerPhone: params.callerPhone,
      callerName: returningCaller?.callerName,
      startedAt: new Date(nowMs).toISOString(),
      durationSeconds: 0,
      category: "Callback Needed",
      safetyAlerts: [],
      postcode: returningCaller?.postcode,
      postcodeZone: returningCaller?.postcodeZone,
      extractedFields: {},
      booked: false,
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
      angerLevel: "calm",
    };

    this.store.upsertCall(record);

    return {
      callSid: params.callSid,
      callerPhone: params.callerPhone,
      operatingMode: params.operatingMode,
      startedAtMs: nowMs,
      returningCaller,
      record,
      lastInterrupted: false,
      safetyBlocked: false,
      warmTransferRequested: false,
      outOfHoursQuiet: params.operatingMode === "out_of_hours",
      lastAskedField: null,
      postcodeAttempts: 0,
      postcodeSmsFallbackSent: false,
    };
  }

  buildReturningGreeting(session: CallSession): string | null {
    if (!session.returningCaller?.callerName) return null;
    const prevService = session.returningCaller.serviceRequested;
    const prevPostcode = session.returningCaller.postcode;
    if (prevService && prevPostcode) {
      return `Hi ${session.returningCaller.callerName}, good to hear from you again—are you calling back about the ${prevService} at ${prevPostcode}?`;
    }
    return `Hi ${session.returningCaller.callerName}, good to hear from you again—how can I help today?`;
  }

  private matchService(text: string): ServiceOffering | undefined {
    const lower = text.toLowerCase();
    for (const svc of this.config.services) {
      if (lower.includes(svc.name.toLowerCase()) || lower.includes(svc.id.replace(/-/g, " "))) {
        return svc;
      }
    }
    // Common UK trade & business synonyms
    if (/\bcp\s*12\b|landlord\s+(?:gas|safety)/i.test(text)) {
      return this.config.services.find((s) => s.id === "cp12");
    }
    if (/\bboiler\s+service\b|annual\s+service/i.test(text)) {
      return this.config.services.find((s) => s.id === "boiler-service");
    }
    if (
      /\b(?:breakdown|no\s+heating|no\s+hot\s+water|fault\s+code|not\s+working|switching\s+on\s+and\s+off|cycling\s+on\s+and\s+off|playing\s+up|rads?\s+(?:are\s+)?(?:stone\s+)?cold|radiators?\s+(?:are\s+)?(?:stone\s+)?cold)\b/i.test(
        text
      )
    ) {
      return this.config.services.find((s) => s.id === "boiler-breakdown");
    }
    if (/\bburst\s+pipe\b|leak|stopcock/i.test(text)) {
      return this.config.services.find((s) => s.id === "burst-pipe");
    }
    if (/\bend\s+of\s+tenancy\b/i.test(text)) {
      return this.config.services.find((s) => s.id === "end-of-tenancy");
    }
    if (/\bdeep\s+clean\b/i.test(text)) {
      return this.config.services.find((s) => s.id === "deep-clean");
    }
    if (/\bweekly\b|\bregular\s+clean\b/i.test(text)) {
      return this.config.services.find((s) => s.id === "regular-clean");
    }
    return undefined;
  }

  /**
   * Never overwrite an already-captured caller name unless the caller explicitly
   * corrects it ("actually my name is ...") or we had just asked for their name.
   */
  private canUpdateCallerName(session: CallSession, utterance: string): boolean {
    if (!session.record.callerName) return true;
    if (isExplicitNameCorrection(utterance)) return true;
    return session.lastAskedField === "callerName" && !session.record.bookingId;
  }

  extractName(text: string, lastAskedField: AskedField = null): string | undefined {
    // 1. Explicit intro phrases ("my name is ...", "this is ...", "it's ...", "i'm ...", "call me ...")
    const explicitRegex =
      /\b(?:my\s+name\s+is|name's|names|this\s+is|it's|its|i'm|im|i\s+am|call\s+me)\s+([A-Za-z][A-Za-z'\-]+(?:\s+[A-Za-z][A-Za-z'\-]+){0,2})\b/gi;
    for (const explicitMatch of text.matchAll(explicitRegex)) {
      const words = explicitMatch[1].trim().split(/\s+/);
      // Trim trailing prepositions/stop words (e.g. "I'm Peter Foss in TQ1" -> "Peter Foss")
      while (words.length > 0 && NON_NAME_WORDS.has(words[words.length - 1].toLowerCase())) {
        words.pop();
      }
      const formatted = formatNameCandidate(words.join(" "));
      if (formatted) return formatted;
    }

    // 2. Bare-name capture when we specifically just asked for the caller's name
    if (lastAskedField === "callerName") {
      // Strip leading exclamations/fillers & trailing politeness/punctuation
      let cleaned = text
        .replace(/[!?,.;:]+/g, " ")
        .replace(
          /^\s*(?:oh\s+my\s+god|oh\s+god|for\s+god'?s\s+sake|jesus|christ|bloody\s+hell|um+|uh+|er+|erm+|well|actually|yeah|yes|hi|hello|hey|right|so|sure|okay|ok|it'?s|i'?m|i\s+am|my\s+name\s+is|name\s+is|this\s+is|call\s+me)\b\s*/gi,
          ""
        )
        // Run twice in case caller said e.g. "Oh my god, yeah, Peter Foss"
        .replace(
          /^\s*(?:oh\s+my\s+god|oh\s+god|um+|uh+|er+|erm+|well|actually|yeah|yes|hi|hello|hey|right|so|sure|okay|ok|it'?s|i'?m|i\s+am|my\s+name\s+is|name\s+is|this\s+is|call\s+me)\b\s*/gi,
          ""
        )
        .replace(/\s+(?:speaking|here|please|thanks|thank\s+you|mate)\s*$/i, "")
        .trim();

      // Reject anything containing digits (likely a postcode or phone number)
      if (!/\d/.test(cleaned)) {
        const formatted = formatNameCandidate(cleaned);
        if (formatted) return formatted;
      }
    }

    return undefined;
  }

  private extractAddress(text: string): string | undefined {
    const match = text.match(
      /\b(\d{1,4}[A-Za-z]?\s+[A-Za-z]+(?:\s+[A-Za-z]+){0,3}\s+(?:Road|Rd|Street|St|Avenue|Ave|Lane|Ln|Close|Cl|Drive|Dr|Way|Crescent|Terrace|Place|Gardens|Grove))\b/i
    );
    return match ? match[1].trim() : undefined;
  }

  private extractRequestedDateYmd(text: string): string | undefined {
    const isoMatch = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
    if (isoMatch) return isoMatch[1];
    if (/\btomorrow\b/i.test(text)) {
      return new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    }
    return undefined;
  }

  private inferNextAskedField(session: CallSession): AskedField {
    if (this.config.postcodeRouting.enabled && !session.record.postcode) {
      return "postcode";
    }
    if (!session.record.callerName) {
      return "callerName";
    }
    if (!session.record.booked) {
      return "slot";
    }
    return null;
  }

  private async executeBooking(
    session: CallSession,
    opts: { matchedService?: ServiceOffering; requestedDateYmd?: string }
  ): Promise<{ booked: boolean; label?: string; serviceName?: string; priceText?: string }> {
    const service = opts.matchedService ?? this.config.services[0];
    const serviceName = session.record.serviceRequested ?? service?.name ?? "Appointment";
    const duration = service?.durationMinutes ?? this.config.calendar.defaultSlotMinutes;
    const targetDate =
      opts.requestedDateYmd ??
      new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

    const slots = await this.calendar.listAvailableSlots(targetDate, duration);
    if (slots.length === 0) return { booked: false };

    const chosen = slots[0];
    const booked = await this.calendar.bookSlot({
      callerName: session.record.callerName ?? "Caller",
      callerPhone: session.callerPhone,
      serviceName,
      postcode: session.record.postcode,
      address: session.record.extractedFields.address,
      startIso: chosen.startIso,
      durationMinutes: duration,
      notes: session.record.extractedFields.issue ?? session.record.extractedFields.details,
    });

    if (!booked.ok) return { booked: false };

    session.record.booked = true;
    session.record.bookingId = booked.booking.bookingId;
    session.record.serviceRequested = serviceName;
    session.record.category = "Booked";

    const confirmSms = await this.sms.sendBookingConfirmation({
      callerPhone: session.callerPhone,
      slot: chosen.label,
      address:
        [session.record.extractedFields.address, session.record.postcode]
          .filter(Boolean)
          .join(", ") || "your address",
      service: serviceName,
    });
    session.record.smsSentIds.push(confirmSms.id);

    const photoSms = await this.sms.sendPhotoUploadInvite({
      callerPhone: session.callerPhone,
      callSid: session.callSid,
    });
    session.record.smsSentIds.push(photoSms.id);

    const priceText =
      service?.fixedPriceGbp !== undefined
        ? service.fixedPriceGbp === 0
          ? ` (${service.priceNote ?? "free quote"})`
          : ` at £${service.fixedPriceGbp}`
        : "";

    return { booked: true, label: chosen.label, serviceName, priceText };
  }

  async handleCallerTurn(session: CallSession, utterance: string): Promise<TurnOutcome> {
    const t0 = performance.now();
    const nowIso = new Date().toISOString();

    session.record.transcript.push({
      speaker: "caller",
      text: utterance,
      timestamp: nowIso,
      interrupted: session.lastInterrupted || undefined,
    });
    session.lastInterrupted = false;

    const priorContext = session.record.transcript
      .filter((t) => t.speaker === "caller")
      .map((t) => t.text)
      .join(" ");

    // 1. DETERMINISTIC SAFETY TRIAGE — ALWAYS RUNS FIRST (ZERO LLM BYPASS)
    const triage = runSafetyTriage(utterance, this.config, priorContext);

    if (triage.triggered) {
      if (triage.alertTag && !session.record.safetyAlerts.includes(triage.alertTag)) {
        session.record.safetyAlerts.push(triage.alertTag);
      }

      if (triage.blockBooking) {
        session.safetyBlocked = true;
        session.record.category = "Safety Redirect";
        session.record.unbookedReason = triage.ruleName ?? "Safety emergency redirect";
      }

      const spokenText = triage.spokenResponse ?? "Please call 999 if anyone is in immediate danger.";
      const latencyMs = Math.round(performance.now() - t0);
      session.record.transcript.push({
        speaker: "ai",
        text: spokenText,
        timestamp: new Date().toISOString(),
        latencyMs,
      });
      this.store.upsertCall(session.record);

      if (triage.blockBooking) {
        await this.sms.sendOwnerJobCard(session.record);
      }

      return {
        spokenText,
        endCall: triage.blockBooking,
        handoffData: triage.blockBooking
          ? { reason: "safety_redirect", ruleId: triage.ruleId, emergencyNumber: triage.emergencyNumber }
          : undefined,
        latencyMs,
      };
    }

    // 2. SPAM / ROBOCALL / COLD-SALES FILTER
    const spamCheck = detectSpamOrSalesCall(utterance);
    if (spamCheck.isSpam) {
      session.record.category = "Spam";
      session.record.unbookedReason = spamCheck.reason;
      const spokenText = `Thanks for calling ${this.config.companyName}, but we're not looking for marketing or sales offers at the moment. Have a good day.`;
      const latencyMs = Math.round(performance.now() - t0);
      session.record.transcript.push({
        speaker: "ai",
        text: spokenText,
        timestamp: new Date().toISOString(),
        latencyMs,
      });
      this.store.upsertCall(session.record);
      return {
        spokenText,
        endCall: true,
        handoffData: { reason: "spam_rejected" },
        latencyMs,
      };
    }

    // 2b. POST-BOOKING CLOSING / "ANYTHING ELSE?" HANDLING
    // Once a booking exists, a closing phrase ends the call warmly instead of
    // looping back to the booking prompt, and "yes" asks what else they need.
    if (session.record.bookingId) {
      let spokenText: string | undefined;
      let endCall = false;
      if (isPostBookingClosingPhrase(utterance)) {
        spokenText =
          "Lovely, thanks for calling " +
          this.config.companyName +
          ". We've got your booking confirmed by text — have a great day!";
        endCall = true;
      } else if (isShortAffirmative(utterance)) {
        spokenText = "Of course — what else can I help you with today?";
        session.lastAskedField = null;
      }
      if (spokenText) {
        const latencyMs = Math.round(performance.now() - t0);
        session.record.transcript.push({
          speaker: "ai",
          text: spokenText,
          timestamp: new Date().toISOString(),
          latencyMs,
        });
        this.store.upsertCall(session.record);
        return { spokenText, endCall, latencyMs };
      }
    }

    // 3. EXTRACT STRUCTURED FIELDS (NAME, ADDRESS, SERVICE)
    const maybeName = this.extractName(utterance, session.lastAskedField);
    if (maybeName && this.canUpdateCallerName(session, utterance)) {
      session.record.callerName = maybeName;
      session.record.extractedFields.callerName = maybeName;
    }

    const maybeAddress = this.extractAddress(utterance);
    if (maybeAddress) {
      session.record.extractedFields.address = maybeAddress;
    }

    const matchedService = this.matchService(utterance);
    if (matchedService) {
      session.record.serviceRequested = matchedService.name;
      session.record.extractedFields.service = matchedService.name;
    }

    if (!session.record.extractedFields.issue && utterance.length > 10 && session.lastAskedField !== "callerName" && session.lastAskedField !== "postcode") {
      session.record.extractedFields.issue = utterance;
      session.record.extractedFields.details = utterance;
    }

    // Track anger/frustration signal in deterministic mode too
    const ruleAnger = detectRuleBasedAnger(utterance);
    if (ruleAnger === "angry" || (ruleAnger === "frustrated" && session.record.angerLevel !== "angry")) {
      session.record.angerLevel = ruleAnger;
      session.record.sentiment = ruleAnger;
      session.record.deescalationTriggered = true;
    }

    // 4. POSTCODE VALIDATION & SERVICE-AREA ROUTING (WHEN ENABLED)
    const looksLikePostcodeAttempt =
      this.config.postcodeRouting.enabled &&
      (session.lastAskedField === "postcode" ||
        /postcode|post code|tango|quebec|alpha|bravo|charlie|delta|echo|foxtrot|golf|hotel|india|juliet|kilo|lima|mike|november|oscar|papa|romeo|sierra|uniform|victor|whiskey|yankee|zulu/i.test(utterance) ||
        /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i.test(utterance) ||
        /\b[A-Z]\s+[A-Z]\s+\d/i.test(utterance));

    let justCapturedCorePostcode: string | undefined;

    if (looksLikePostcodeAttempt && !session.record.postcode) {
      const pcResult = checkPostcodeServiceArea(
        normaliseUkPostcode(utterance) ? utterance : normaliseSpokenUkPostcode(utterance),
        this.config.postcodeRouting
      );
      session.record.postcodeZone = pcResult.zone;
      if (pcResult.normalisedPostcode) {
        session.record.postcode = pcResult.normalisedPostcode;
        session.record.extractedFields.postcode = pcResult.normalisedPostcode;
        session.postcodeAttempts = 0;
        if (pcResult.zone === "core") {
          justCapturedCorePostcode = pcResult.normalisedPostcode;
        }
      }

      if (pcResult.zone === "out_of_area") {
        session.record.category = "Out of Area";
        session.record.unbookedReason = `Out of service area (${pcResult.normalisedPostcode})`;
        const latencyMs = Math.round(performance.now() - t0);
        session.record.transcript.push({
          speaker: "ai",
          text: pcResult.message,
          timestamp: new Date().toISOString(),
          latencyMs,
        });
        this.store.upsertCall(session.record);
        return {
          spokenText: pcResult.message,
          endCall: true,
          handoffData: { reason: "out_of_area", postcode: pcResult.normalisedPostcode },
          latencyMs,
        };
      }

      if (pcResult.zone === "invalid" && !this.claudeClient?.isConfigured()) {
        session.postcodeAttempts += 1;
        let spokenText: string;
        if (session.postcodeAttempts >= 2 && !session.postcodeSmsFallbackSent) {
          session.postcodeSmsFallbackSent = true;
          const uploadUrl = `${this.config.publicBaseUrl}/upload/${encodeURIComponent(session.callSid)}?mode=postcode`;
          const fallbackSms = await this.sms.sendSms({
            to: session.callerPhone,
            body: `${this.config.companyName}: Tap here to enter your postcode or address quickly: ${uploadUrl}`,
            purpose: "caller_photo_link",
          });
          session.record.smsSentIds.push(fallbackSms.id);
          spokenText = session.record.callerName
            ? `Sorry, the line's making that postcode tricky to catch — I've just texted you a quick link where you can tap in your postcode. Would you like me to arrange our next available slot for you?`
            : `Sorry, the line's making that postcode tricky to catch — I've just texted you a quick link where you can tap in your postcode. In the meantime, could I take your name please?`;
          session.lastAskedField = session.record.callerName ? "slot" : "callerName";
        } else {
          spokenText =
            "Sorry, I didn't quite catch that postcode — could you spell the letters and numbers slowly for me?";
          session.lastAskedField = "postcode";
        }

        const latencyMs = Math.round(performance.now() - t0);
        session.record.transcript.push({
          speaker: "ai",
          text: spokenText,
          timestamp: new Date().toISOString(),
          latencyMs,
        });
        this.store.upsertCall(session.record);
        return { spokenText, endCall: false, latencyMs };
      }

      // If extended zone, disclose surcharge clearly before booking
      if (pcResult.zone === "extended" && !this.claudeClient?.isConfigured()) {
        session.lastAskedField = session.record.callerName ? "slot" : "callerName";
        const latencyMs = Math.round(performance.now() - t0);
        session.record.transcript.push({
          speaker: "ai",
          text: pcResult.message,
          timestamp: new Date().toISOString(),
          latencyMs,
        });
        this.store.upsertCall(session.record);
        return { spokenText: pcResult.message, endCall: false, latencyMs };
      }
    }

    // 5. ANTHROPIC CLAUDE UK CONVERSATION BRAIN (WHEN CONFIGURED)
    if (this.claudeClient?.isConfigured()) {
      const tomorrowYmd = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const availableSlots = await this.calendar
        .listAvailableSlots(tomorrowYmd, this.config.calendar.defaultSlotMinutes)
        .catch(() => []);

      const claudeResult = await this.claudeClient.generateTurn({
        config: this.config,
        utterance,
        record: session.record,
        lastAskedField: session.lastAskedField,
        returningCaller: session.returningCaller,
        availableSlots,
      });

      if (claudeResult) {
        // Merge validated extracted fields from Claude
        if (claudeResult.extractedFields.callerName) {
          const safeName = formatNameCandidate(claudeResult.extractedFields.callerName);
          if (safeName && this.canUpdateCallerName(session, utterance)) {
            session.record.callerName = safeName;
            session.record.extractedFields.callerName = safeName;
          }
        }
        if (claudeResult.extractedFields.address) {
          session.record.extractedFields.address = claudeResult.extractedFields.address;
        }
        if (claudeResult.extractedFields.service) {
          const matched = this.matchService(claudeResult.extractedFields.service);
          session.record.serviceRequested = matched?.name ?? claudeResult.extractedFields.service;
          session.record.extractedFields.service = session.record.serviceRequested;
        }
        if (claudeResult.extractedFields.issue) {
          session.record.extractedFields.issue = claudeResult.extractedFields.issue;
          session.record.extractedFields.details = claudeResult.extractedFields.issue;
        }
        if (claudeResult.extractedFields.postcode && !session.record.postcode && this.config.postcodeRouting.enabled) {
          const pcCheck = checkPostcodeServiceArea(
            claudeResult.extractedFields.postcode,
            this.config.postcodeRouting
          );
          if (pcCheck.normalisedPostcode) {
            session.record.postcode = pcCheck.normalisedPostcode;
            session.record.postcodeZone = pcCheck.zone;
            session.record.extractedFields.postcode = pcCheck.normalisedPostcode;
            if (pcCheck.zone === "out_of_area") {
              session.record.category = "Out of Area";
              session.record.unbookedReason = `Out of service area (${pcCheck.normalisedPostcode})`;
              const latencyMs = Math.round(performance.now() - t0);
              session.record.transcript.push({
                speaker: "ai",
                text: pcCheck.message,
                timestamp: new Date().toISOString(),
                latencyMs,
              });
              this.store.upsertCall(session.record);
              return {
                spokenText: pcCheck.message,
                endCall: true,
                handoffData: { reason: "out_of_area", postcode: pcCheck.normalisedPostcode },
                latencyMs,
              };
            }
          }
        }

        // Sentiment & angry-caller tracking
        session.record.sentiment = claudeResult.sentiment;
        if (
          claudeResult.angerLevel === "angry" ||
          (claudeResult.angerLevel === "frustrated" && session.record.angerLevel !== "angry")
        ) {
          session.record.angerLevel = claudeResult.angerLevel;
          session.record.deescalationTriggered = true;
        }

        // Execute real booking if Claude signals readyToBook and postcode rule satisfied
        const hasPostcodeIfRequired =
          !this.config.postcodeRouting.enabled || Boolean(session.record.postcode);
        if (claudeResult.readyToBook && hasPostcodeIfRequired && !session.record.booked) {
          await this.executeBooking(session, {
            matchedService: matchedService ?? this.matchService(session.record.serviceRequested ?? ""),
            requestedDateYmd:
              claudeResult.extractedFields.preferredDate ?? this.extractRequestedDateYmd(utterance),
          });
        }

        const shouldWarmTransfer =
          (claudeResult.triggerWarmTransfer || triage.severity === "level1_urgent") &&
          !session.warmTransferRequested;
        if (shouldWarmTransfer) {
          session.record.category = "Urgent";
          session.warmTransferRequested = true;
        }

        session.lastAskedField =
          claudeResult.nextAskedField !== undefined
            ? claudeResult.nextAskedField
            : this.inferNextAskedField(session);

        const latencyMs = Math.round(performance.now() - t0);
        session.record.transcript.push({
          speaker: "ai",
          text: claudeResult.spokenText,
          timestamp: new Date().toISOString(),
          latencyMs,
        });
        this.store.upsertCall(session.record);

        return {
          spokenText: claudeResult.spokenText,
          endCall: claudeResult.endCall,
          triggerWarmTransfer: shouldWarmTransfer || undefined,
          handoffData: shouldWarmTransfer
            ? {
                reason:
                  session.record.angerLevel === "angry"
                    ? "angry_caller_escalation"
                    : "level1_urgent",
                callerName: session.record.callerName,
                postcode: session.record.postcode,
                summary:
                  session.record.extractedFields.issue ??
                  session.record.serviceRequested ??
                  "Urgent enquiry",
              }
            : claudeResult.endCall
              ? { reason: claudeResult.intent }
              : undefined,
          latencyMs,
        };
      }
      // If Claude returns null (timeout/error), fall straight through to the rule-based engine!
    }

    // 6. LEVEL 1 URGENT ESCALATION & WARM TRANSFER (RULE-BASED FALLBACK)
    if (triage.severity === "level1_urgent" && !session.warmTransferRequested) {
      session.record.category = "Urgent";
      session.warmTransferRequested = true;
      const feeDisclosure =
        this.config.emergencyCalloutDisclosure ??
        (this.config.emergencyCalloutFeeGbp
          ? `Our urgent call-out fee is £${this.config.emergencyCalloutFeeGbp}. Would you like me to put you straight through to ${this.config.ownerName}?`
          : `Let me put you on a brief hold while I get ${this.config.ownerName} on the line.`);

      const stopcockTip =
        this.config.industryPack === "hvac-uk" && /burst\s+pipe|leak|water/i.test(utterance)
          ? "If it is safe to reach, please turn off your internal stopcock right away. "
          : "";

      const spokenText = `${stopcockTip}${feeDisclosure}`;
      const latencyMs = Math.round(performance.now() - t0);
      session.record.transcript.push({
        speaker: "ai",
        text: spokenText,
        timestamp: new Date().toISOString(),
        latencyMs,
      });
      this.store.upsertCall(session.record);
      return {
        spokenText,
        endCall: false,
        triggerWarmTransfer: true,
        handoffData: {
          reason: "level1_urgent",
          callerName: session.record.callerName,
          postcode: session.record.postcode,
          summary: session.record.extractedFields.issue ?? "Urgent enquiry",
        },
        latencyMs,
      };
    }

    // 7. ANGRY CALLER DE-ESCALATION (RULE-BASED FALLBACK)
    if (ruleAnger === "angry" && !session.warmTransferRequested) {
      session.record.category = "Urgent";
      session.warmTransferRequested = true;
      const spokenText = `I'm really sorry you're dealing with that — let's get this sorted for you right away. I'm trying ${this.config.ownerName} now for a priority live transfer, or if they can't pick up I'll make sure they call you back straight away.`;
      const latencyMs = Math.round(performance.now() - t0);
      session.record.transcript.push({
        speaker: "ai",
        text: spokenText,
        timestamp: new Date().toISOString(),
        latencyMs,
      });
      this.store.upsertCall(session.record);
      return {
        spokenText,
        endCall: false,
        triggerWarmTransfer: true,
        handoffData: {
          reason: "angry_caller_escalation",
          callerName: session.record.callerName,
          postcode: session.record.postcode,
          summary: session.record.extractedFields.issue ?? "Frustrated caller requesting priority help",
        },
        latencyMs,
      };
    }

    // 8. RESCHEDULE REQUEST FOR RETURNING CALLER
    if (/\breschedule\b|\bmove\s+my\s+(?:booking|appointment)\b/i.test(utterance)) {
      const existingBookings = await this.calendar.getBookingsForCaller(session.callerPhone);
      if (existingBookings.length > 0) {
        const latest = existingBookings[existingBookings.length - 1];
        const targetDate =
          this.extractRequestedDateYmd(utterance) ??
          new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
        const slots = await this.calendar.listAvailableSlots(
          targetDate,
          this.config.calendar.defaultSlotMinutes
        );
        if (slots.length > 0) {
          const rescheduled = await this.calendar.rescheduleBooking(
            latest.bookingId,
            slots[0].startIso,
            this.config.calendar.defaultSlotMinutes
          );
          if (rescheduled.ok) {
            session.record.booked = true;
            session.record.bookingId = rescheduled.booking.bookingId;
            session.record.category = "Booked";
            session.lastAskedField = null;
            const spokenText = `No problem, I've rescheduled your ${rescheduled.booking.serviceName} to ${slots[0].label}. I'll text you the updated confirmation now.`;
            const latencyMs = Math.round(performance.now() - t0);
            session.record.transcript.push({
              speaker: "ai",
              text: spokenText,
              timestamp: new Date().toISOString(),
              latencyMs,
            });
            this.store.upsertCall(session.record);
            return { spokenText, endCall: false, latencyMs };
          }
        }
      }
    }

    // 9. BOOKING CONFIRMATION FLOW (WHEN CALLER ASKS TO BOOK OR CONFIRMS SLOT)
    const wantsBooking = /\b(?:book|slot|appointment|tomorrow|schedule|yes\s+please|go\s+ahead|confirm)\b/i.test(
      utterance
    );
    const hasPostcodeIfRequired =
      !this.config.postcodeRouting.enabled || Boolean(session.record.postcode);

    if (wantsBooking && hasPostcodeIfRequired) {
      const bookRes = await this.executeBooking(session, {
        matchedService,
        requestedDateYmd: this.extractRequestedDateYmd(utterance),
      });

      if (bookRes.booked && bookRes.label) {
        session.lastAskedField = null;
        const spokenText = `That's all booked in for ${bookRes.serviceName}${bookRes.priceText ?? ""} on ${bookRes.label}. I've sent you a confirmation text with a quick photo-upload link. Is there anything else I can help with?`;
        const latencyMs = Math.round(performance.now() - t0);
        session.record.transcript.push({
          speaker: "ai",
          text: spokenText,
          timestamp: new Date().toISOString(),
          latencyMs,
        });
        this.store.upsertCall(session.record);
        return { spokenText, endCall: false, latencyMs };
      }
    }

    // 10. PRICE ENQUIRY (ONLY CONFIGURED GBP PRICES — NEVER INVENT PRICES)
    if (/\b(?:how\s+much|price|cost|quote|charge|rate)\b/i.test(utterance)) {
      const priceLines = this.config.services
        .filter((s) => s.fixedPriceGbp !== undefined)
        .map((s) =>
          s.fixedPriceGbp === 0
            ? `${s.name} is a ${s.priceNote ?? "free quote"}`
            : `${s.name} is £${s.fixedPriceGbp}`
        );
      const spokenText =
        priceLines.length > 0
          ? `Our fixed prices are: ${priceLines.slice(0, 3).join(", ")}. For anything else, ${this.config.ownerName} will confirm the exact cost once we have your details. Would you like to book a slot?`
          : `${this.config.ownerName} confirms exact pricing after reviewing the job details. Would you like me to book a quote visit or take your details for a callback?`;
      session.lastAskedField = "slot";
      const latencyMs = Math.round(performance.now() - t0);
      session.record.transcript.push({
        speaker: "ai",
        text: spokenText,
        timestamp: new Date().toISOString(),
        latencyMs,
      });
      this.store.upsertCall(session.record);
      return { spokenText, endCall: false, latencyMs };
    }

    // 11. GUIDED INTAKE NEXT QUESTION (DRIVEN BY ACTIVE INDUSTRY PACK)
    let nextPrompt: string;
    if (this.config.postcodeRouting.enabled && !session.record.postcode) {
      session.lastAskedField = "postcode";
      nextPrompt = "I'd be happy to help with that. Could I take your postcode first so I can check our coverage?";
    } else if (!session.record.callerName) {
      const alreadyAskedName = session.lastAskedField === "callerName";
      session.lastAskedField = "callerName";
      if (justCapturedCorePostcode) {
        nextPrompt = `Got it, ${justCapturedCorePostcode} — right in our core area. Could I take your name please?`;
      } else if (alreadyAskedName) {
        nextPrompt = "Sorry, I didn't catch your name there — who am I speaking with?";
      } else {
        nextPrompt = "Thanks for that. Could I take your name please?";
      }
    } else if (session.record.bookingId) {
      session.lastAskedField = null;
      nextPrompt = "Of course — what else can I help you with today?";
    } else {
      session.lastAskedField = "slot";
      nextPrompt = `Thanks ${session.record.callerName}. Would you like me to book our next available slot for you, or have ${this.config.ownerName} call you back?`;
    }

    const latencyMs = Math.round(performance.now() - t0);
    session.record.transcript.push({
      speaker: "ai",
      text: nextPrompt,
      timestamp: new Date().toISOString(),
      latencyMs,
    });
    this.store.upsertCall(session.record);
    return { spokenText: nextPrompt, endCall: false, latencyMs };
  }

  /**
   * Finalises call on hangup: records duration & estimated GBP cost, syncs FSM/webhook,
   * and sends owner job card (unless Spam, Out of Area, or Out-of-Hours routine quiet mode).
   */
  async finaliseCall(session: CallSession, endedAtMs = Date.now()): Promise<CallRecord> {
    const durationSeconds = Math.max(1, Math.round((endedAtMs - session.startedAtMs) / 1000));
    const minutes = durationSeconds / 60;
    const callCostGbp = Number((minutes * this.config.spendCap.estimatedCostPerMinuteGbp).toFixed(4));

    session.record.endedAt = new Date(endedAtMs).toISOString();
    session.record.durationSeconds = durationSeconds;
    session.record.estimatedCostGbp = callCostGbp;

    this.store.recordSpendGbp(callCostGbp, new Date(endedAtMs));

    const skipOwnerNotify =
      session.record.category === "Spam" ||
      session.record.category === "Out of Area" ||
      (session.outOfHoursQuiet && session.record.category !== "Urgent" && session.record.category !== "Safety Redirect");

    if (session.record.category !== "Spam" && session.record.category !== "Out of Area") {
      const fsmRes = await this.fsm.syncCallJobCard(session.record);
      session.record.fsmSynced = fsmRes.ok;
    }

    if (!skipOwnerNotify) {
      const cardSms = await this.sms.sendOwnerJobCard(session.record, endedAtMs);
      session.record.smsSentIds.push(cardSms.id);
    }

    this.store.upsertCall(session.record);
    return session.record;
  }
}
