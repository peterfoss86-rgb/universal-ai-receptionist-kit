import { detectSpamOrSalesCall, runSafetyTriage } from "../triage/safetyTriage.js";
import {
  detectCallerSentiment,
  detectRuleBasedAnger,
  mergeCallerSentiment,
} from "../triage/callerSentiment.js";
import { isSpamCall, shouldBlockCaller } from "../triage/spamGuard.js";
import { buildOwnerSummarySms } from "../dashboard/ownerSummary.js";
import { checkPostcodeServiceArea, normaliseUkPostcode } from "../routing/postcodeRouter.js";
import { looksLikePostcodeFragment, parsePostcodeAttempt, speakUkPostcode } from "../routing/postcodeSpeech.js";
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
  SupportedLanguageCode,
} from "../types/index.js";
import { clientExtras, callerDeclinedRecording, recordingEnabled } from "../clients/extras.js";
import { answerFromFaq } from "./faq.js";
import { mannersReply, normaliseUkSlang, offTopicReply, stripEndearments, unknownBusinessFactReply } from "./manners.js";
import { detectCallerLanguage } from "./language.js";
import { dispatchJobWebhook } from "../integrations/jobWebhook.js";
import { matchStaffDiary } from "../clients/staffDiaries.js";

export interface TurnOutcome {
  spokenText: string;
  endCall: boolean;
  triggerWarmTransfer?: boolean;
  handoffData?: Record<string, unknown>;
  latencyMs: number;
  languageSwitch?: SupportedLanguageCode;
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
  callbackConfirmed: boolean;
  /** Consecutive turns the AI could not understand the caller. */
  notUnderstoodCount?: number;
  handoverAttempted?: boolean;
  /** Name has been read back and confirmed by the caller. */
  nameConfirmed?: boolean;
  /** Valid postcode waiting for the caller to confirm the spoken read-back. */
  pendingPostcode?: string;
  unclearAttempts?: number;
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

const MONTH_NAME_TO_NUMBER: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sept: 9,
  sep: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

const WEEKDAY_NAME_TO_NUMBER: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const MONTH_NAME_PATTERN =
  "january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec";

export interface TimeOfDayPreference {
  period?: "morning" | "afternoon";
  hour?: number;
}

export interface BookingAttemptResult {
  booked: boolean;
  label?: string;
  serviceName?: string;
  priceText?: string;
  requestedDateUnavailable?: boolean;
  requestedDateYmd?: string;
  nextAvailableLabel?: string;
  nextAvailableDateYmd?: string;
  nextAvailableStartIso?: string;
}

export interface RescheduleAttemptResult {
  rescheduled: boolean;
  needsChoice?: boolean;
  label?: string;
  serviceName?: string;
  requestedDateUnavailable?: boolean;
  requestedDateYmd?: string;
  nextAvailableLabel?: string;
  nextAvailableDateYmd?: string;
  nextAvailableStartIso?: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function ymdFromUtcDate(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

export function utcDateFromYmd(ymd: string): Date {
  const [year, month, day] = ymd.split("-").map(Number);
  return new Date(Date.UTC(year, (month ?? 1) - 1, day ?? 1));
}

export function addDaysYmd(ymd: string, days: number): string {
  const date = utcDateFromYmd(ymd);
  date.setUTCDate(date.getUTCDate() + days);
  return ymdFromUtcDate(date);
}

function isValidYmd(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function resolveMonthDay(now: Date, month: number, day: number): string | undefined {
  const year = now.getUTCFullYear();
  if (!isValidYmd(year, month, day) && !isValidYmd(year + 1, month, day)) return undefined;
  const candidateYear = isValidYmd(year, month, day) ? year : year + 1;
  const candidate = `${candidateYear}-${pad2(month)}-${pad2(day)}`;
  if (candidate >= ymdFromUtcDate(now)) return candidate;
  const nextYear = candidateYear + 1;
  if (!isValidYmd(nextYear, month, day)) return undefined;
  return `${nextYear}-${pad2(month)}-${pad2(day)}`;
}

function resolveDayOfMonth(now: Date, day: number): string | undefined {
  if (day < 1 || day > 31) return undefined;
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  if (day >= now.getUTCDate() && isValidYmd(year, month, day)) {
    return `${year}-${pad2(month)}-${pad2(day)}`;
  }
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  if (isValidYmd(nextYear, nextMonth, day)) {
    return `${nextYear}-${pad2(nextMonth)}-${pad2(day)}`;
  }
  return undefined;
}

function resolveWeekday(now: Date, weekday: number): string {
  const today = ymdFromUtcDate(now);
  const current = utcDateFromYmd(today).getUTCDay();
  const delta = (weekday - current + 7) % 7;
  return addDaysYmd(today, delta === 0 ? 0 : delta);
}

/**
 * Parses ISO dates, "tomorrow", ordinal day-of-month ("the 27th"),
 * month+day ("December 27"), and weekday names into YYYY-MM-DD.
 */
export function extractRequestedDateYmd(text: string, now = new Date()): string | undefined {
  const isoMatch = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (isoMatch) return isoMatch[1];

  if (/\btomorrow\b/i.test(text)) {
    return addDaysYmd(ymdFromUtcDate(now), 1);
  }

  const monthFirst = text.match(
    new RegExp(`\\b(${MONTH_NAME_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, "i")
  );
  if (monthFirst) {
    const month = MONTH_NAME_TO_NUMBER[monthFirst[1].toLowerCase()];
    const day = Number(monthFirst[2]);
    if (month) return resolveMonthDay(now, month, day);
  }

  const dayFirst = text.match(
    new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_NAME_PATTERN})\\b`, "i")
  );
  if (dayFirst) {
    const day = Number(dayFirst[1]);
    const month = MONTH_NAME_TO_NUMBER[dayFirst[2].toLowerCase()];
    if (month) return resolveMonthDay(now, month, day);
  }

  const ordinal = text.match(/\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/i);
  if (ordinal) {
    return resolveDayOfMonth(now, Number(ordinal[1]));
  }

  const weekdayMatch = text.match(
    /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i
  );
  if (weekdayMatch) {
    const weekday = WEEKDAY_NAME_TO_NUMBER[weekdayMatch[1].toLowerCase()];
    if (weekday !== undefined) return resolveWeekday(now, weekday);
  }

  return undefined;
}

/** Parses morning/afternoon or an explicit hour such as "9 o'clock" / "10am". */
export function extractTimeOfDayPreference(text: string): TimeOfDayPreference | undefined {
  const pmMatch = text.match(/\b(\d{1,2})\s*(?:pm|p\.m\.)\b/i);
  if (pmMatch) {
    const raw = Number(pmMatch[1]);
    const hour = raw === 12 ? 12 : raw + 12;
    return { hour, period: hour >= 12 ? "afternoon" : "morning" };
  }

  const amMatch = text.match(/\b(\d{1,2})\s*(?:am|a\.m\.)\b/i);
  if (amMatch) {
    const raw = Number(amMatch[1]);
    const hour = raw === 12 ? 0 : raw;
    return { hour, period: "morning" };
  }

  const oclockMatch = text.match(/\b(\d{1,2})\s*o'?clock\b/i);
  if (oclockMatch) {
    const raw = Number(oclockMatch[1]);
    const hour = raw >= 1 && raw <= 7 ? raw + 12 : raw;
    return { hour, period: hour >= 12 && hour < 18 ? "afternoon" : "morning" };
  }

  const clockMatch = text.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (clockMatch) {
    const hour = Number(clockMatch[1]);
    return { hour, period: hour >= 12 && hour < 18 ? "afternoon" : "morning" };
  }

  if (/\bmorning\b/i.test(text)) return { period: "morning" };
  if (/\bafternoon\b/i.test(text)) return { period: "afternoon" };
  return undefined;
}

const OWNER_TRANSFER_REQUEST =
  /\b(?:speak\s+to|talk\s+to|put\s+me\s+through\s+to|transfer\s+me|dave|owner|manager|human|person)\b/i;

/** True when the caller explicitly asks to be put through to the owner or a human. */
export function callerAskedToSpeakToOwner(utterance: string): boolean {
  return OWNER_TRANSFER_REQUEST.test(utterance);
}

/** True for a clear goodbye / closing phrase that may end the call. */
export function isGoodbyeOrClosingPhrase(utterance: string): boolean {
  if (isPostBookingClosingPhrase(utterance)) return true;
  const n = normaliseClosingText(utterance);
  if (!n) return false;
  return /\b(?:bye|goodbye|that'?s everything|thats everything|i'?m done|im done|i am done|no thanks)\b/.test(
    n
  );
}

export function isInCallChangeOfMind(utterance: string): boolean {
  return /\b(?:change\s+of\s+(?:my\s+)?mind|another\s+time|different\s+(?:time|day|date|slot)|reschedule|move\s+it|move\s+(?:my\s+)?(?:booking|appointment)|change\s+(?:it|the\s+(?:time|date|booking|appointment|slot))|switch\s+(?:it|to)|instead)\b/i.test(
    utterance
  );
}

function wantsBookingHint(utterance: string): boolean {
  return /\b(?:book|slot|appointment|tomorrow|schedule|yes\s+please|go\s+ahead|confirm)\b/i.test(utterance);
}

export function isExplicitCallbackRequest(utterance: string): boolean {
  return /\b(?:call\s*(?:me\s*)?back|callback|have\s+\w+\s+call)\b/i.test(utterance);
}

export function formatAvailabilityDayLabel(ymd: string): string {
  const date = utcDateFromYmd(ymd);
  const weekday = date.toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
  const day = date.getUTCDate();
  const month = date.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" });
  return `${weekday} ${day} ${month} (${ymd})`;
}

export function formatSpokenDay(ymd: string): string {
  const date = utcDateFromYmd(ymd);
  const weekday = date.toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
  const day = date.getUTCDate();
  const suffix =
    day % 10 === 1 && day !== 11 ? "st" : day % 10 === 2 && day !== 12 ? "nd" : day % 10 === 3 && day !== 13 ? "rd" : "th";
  return `${weekday} the ${day}${suffix}`;
}

export function formatSpokenHour(startIso: string): string {
  const hour = Number(startIso.slice(11, 13));
  if (hour === 0) return "12am";
  if (hour === 12) return "12pm";
  if (hour > 12) return `${hour - 12}pm`;
  return `${hour}am`;
}

function slotHour(startIso: string): number {
  return Number(startIso.slice(11, 13));
}

export function pickMatchingSlot<T extends { startIso: string }>(
  slots: T[],
  preference?: TimeOfDayPreference
): T | undefined {
  if (slots.length === 0) return undefined;
  if (!preference) return slots[0];

  if (preference.hour !== undefined) {
    const exact = slots.find((slot) => slotHour(slot.startIso) === preference.hour);
    if (exact) return exact;
  }
  if (preference.period === "morning") {
    const morning = slots.find((slot) => {
      const hour = slotHour(slot.startIso);
      return hour >= 8 && hour <= 11;
    });
    if (morning) return morning;
  }
  if (preference.period === "afternoon") {
    const afternoon = slots.find((slot) => {
      const hour = slotHour(slot.startIso);
      return hour >= 12 && hour <= 17;
    });
    if (afternoon) return afternoon;
  }
  return slots[0];
}

export async function buildSevenDayAvailability(
  calendar: CalendarAdapter,
  durationMinutes: number,
  now = new Date()
): Promise<{ summary: string; slots: Array<{ startIso: string; label: string }> }> {
  const today = ymdFromUtcDate(now);
  const lines: string[] = [];
  const slots: Array<{ startIso: string; label: string }> = [];

  for (let offset = 1; offset <= 7; offset += 1) {
    const ymd = addDaysYmd(today, offset);
    const daySlots = await calendar.listAvailableSlots(ymd, durationMinutes).catch(() => []);
    const dayLabel = formatAvailabilityDayLabel(ymd);
    if (daySlots.length === 0) {
      lines.push(`${dayLabel}: Closed / no standard slots`);
      continue;
    }
    const times = daySlots.map((slot) => slot.startIso.slice(11, 16)).join(", ");
    lines.push(`${dayLabel}: ${times}`);
    for (const slot of daySlots) {
      slots.push({
        startIso: slot.startIso,
        label: `${dayLabel} ${slot.startIso.slice(11, 16)}`,
      });
    }
  }

  return { summary: lines.join("\n"), slots };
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
    if (looksLikePostcodeFragment(w)) return undefined;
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

export class ConversationOrchestrator {
  private readonly config: ResolvedConfig;
  private readonly calendar: CalendarAdapter;
  private readonly fsm: FsmAdapter;
  private readonly sms: SmsService;
  private readonly store: ReceptionistStore;
  private readonly claudeClient?: ClaudeConversationClient;
  private readonly onRecordingDeclined?: (callSid: string) => Promise<void>;

  constructor(deps: {
    config: ResolvedConfig;
    calendar: CalendarAdapter;
    fsm: FsmAdapter;
    sms: SmsService;
    store: ReceptionistStore;
    claudeClient?: ClaudeConversationClient;
    onRecordingDeclined?: (callSid: string) => Promise<void>;
  }) {
    this.config = deps.config;
    this.calendar = deps.calendar;
    this.fsm = deps.fsm;
    this.sms = deps.sms;
    this.store = deps.store;
    this.claudeClient = deps.claudeClient ?? createDefaultClaudeClient();
    this.onRecordingDeclined = deps.onRecordingDeclined;
  }

  createSession(params: {
    callSid: string;
    callerPhone: string;
    operatingMode: CallOperatingMode;
    nowMs?: number;
    clientId?: string;
    companyName?: string;
  }): CallSession {
    const nowMs = params.nowMs ?? Date.now();
    const returningCaller = this.store.findRecentCallerHistory(
      params.callerPhone,
      params.clientId
    );
    const resumed = this.store.getCall(params.callSid);
    if (resumed && (resumed.handoverState === "returned" || resumed.handoverState === "dialing")) {
      // Caller came back to the AI after a human handover was not answered: keep their details.
      return {
        callSid: params.callSid,
        callerPhone: params.callerPhone,
        operatingMode: params.operatingMode,
        startedAtMs: nowMs,
        returningCaller,
        record: resumed,
        lastInterrupted: false,
        safetyBlocked: false,
        warmTransferRequested: true,
        outOfHoursQuiet: params.operatingMode === "out_of_hours",
        lastAskedField: null,
        postcodeAttempts: 0,
        postcodeSmsFallbackSent: false,
        callbackConfirmed: false,
        handoverAttempted: true,
      };
    }

    const record: CallRecord = {
      callSid: params.callSid,
      callerPhone: params.callerPhone,
      callerName: returningCaller?.callerName,
      clientId: params.clientId,
      companyName: params.companyName ?? this.config.companyName,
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
      callerSentiment: "calm",
      priorityEscalation: false,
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
      callbackConfirmed: false,
    };
  }

  /** Text the caller after a silent call ends, unless texts are suppressed. */
  async sendSilenceFollowUp(session: CallSession): Promise<void> {
    const sent = await this.sms.sendSms({
      to: session.callerPhone,
      body: `${this.config.companyName}: Sorry we couldn't hear you on your call. Reply to this text or call us back and we'll be happy to help.`,
      purpose: "caller_callback",
    });
    session.record.smsSentIds = [...(session.record.smsSentIds ?? []), sent.id];
    this.store.upsertCall(session.record);
  }

  persistSessionRecord(session: CallSession): void {
    this.store.upsertCall(session.record);
  }

  /** Queue the caller for a priority callback after a handover nobody answered. */
  async queueHandoverCallback(session: CallSession): Promise<void> {
    const record = session.record;
    this.store.upsertCallback({
      id: `cb_${session.callSid}`,
      clientId: record.clientId ?? "default",
      callSid: session.callSid,
      callerPhone: session.callerPhone,
      callerName: record.callerName,
      reason: `Priority callback: nobody answered the transfer (${record.handoverReason ?? "handover"})`,
      status: "queued",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const summary = record.handoverSummary ? ` ${record.handoverSummary}` : "";
    const sent = await this.sms.sendSms({
      to: this.config.ownerMobile,
      body: `[PRIORITY CALLBACK] Nobody answered the transfer for ${session.callerPhone}.${summary} Please ring them back shortly.`,
      purpose: "owner_alert",
    });
    record.smsSentIds = [...(record.smsSentIds ?? []), sent.id];
    record.priorityEscalation = true;
    this.store.upsertCall(record);
  }

  private applyCallerSentiment(
    session: CallSession,
    utterance: string,
    extra: {
      claudeCallerSentiment?: string;
      claudeAngerLevel?: AngerLevel;
      claudeSentiment?: string;
      claudePriorityEscalation?: boolean;
      urgentTriggered?: boolean;
    } = {}
  ): void {
    const detected = detectCallerSentiment({
      utterance,
      ...extra,
    });
    session.record.callerSentiment = mergeCallerSentiment(
      session.record.callerSentiment,
      detected.callerSentiment
    );
    if (
      detected.angerLevel === "angry" ||
      (detected.angerLevel === "frustrated" && session.record.angerLevel !== "angry")
    ) {
      session.record.angerLevel = detected.angerLevel;
      session.record.sentiment = detected.angerLevel;
      session.record.deescalationTriggered = true;
    }
    if (detected.priorityEscalation) {
      session.record.priorityEscalation = true;
    }
  }

  buildReturningGreeting(session: CallSession): string | null {
    if (!session.returningCaller?.callerName) return null;
    // Welcome greeting already opened with the company name. Do not speak a second opening.
    return null;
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
    if (!session.nameConfirmed && session.lastAskedField === "callerName") {
      return /\b(?:no|nope|wrong)\b/i.test(utterance);
    }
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
    return extractRequestedDateYmd(text);
  }

  private rememberSchedulingPreference(session: CallSession, utterance: string): void {
    const requestedDate = extractRequestedDateYmd(utterance);
    if (requestedDate) {
      session.record.extractedFields.preferredDate = requestedDate;
    }
    const preference = extractTimeOfDayPreference(utterance);
    if (preference?.period) {
      session.record.extractedFields.preferredWindow = preference.period;
    }
    if (preference?.hour !== undefined) {
      session.record.extractedFields.preferredHour = String(preference.hour);
    }
    if (preference?.period || preference?.hour !== undefined) {
      session.record.extractedFields.preferredTime =
        preference.hour !== undefined
          ? `${String(preference.hour).padStart(2, "0")}:00`
          : preference.period ?? session.record.extractedFields.preferredTime;
    }
  }

  private currentTimePreference(session: CallSession, utterance: string): TimeOfDayPreference | undefined {
    const fromUtterance = extractTimeOfDayPreference(utterance);
    if (fromUtterance) return fromUtterance;
    const storedHour = session.record.extractedFields.preferredHour;
    const storedWindow = session.record.extractedFields.preferredWindow;
    if (storedHour && /^\d{1,2}$/.test(storedHour)) {
      const hour = Number(storedHour);
      return {
        hour,
        period: storedWindow === "afternoon" || hour >= 12 ? "afternoon" : "morning",
      };
    }
    if (storedWindow === "morning" || storedWindow === "afternoon") {
      return { period: storedWindow };
    }
    return undefined;
  }

  private lastAiSpokenText(session: CallSession): string | undefined {
    for (let i = session.record.transcript.length - 1; i >= 0; i -= 1) {
      if (session.record.transcript[i].speaker === "ai") {
        return session.record.transcript[i].text;
      }
    }
    return undefined;
  }

  private avoidRepeatingPrompt(session: CallSession, spokenText: string, alternative: string): string {
    const last = this.lastAiSpokenText(session);
    if (last && last === spokenText) return alternative;
    return spokenText;
  }

  private unavailableDateSpokenText(
    session: CallSession,
    bookRes: BookingAttemptResult,
    preference?: TimeOfDayPreference
  ): string {
    const requested = bookRes.requestedDateYmd
      ? formatSpokenDay(bookRes.requestedDateYmd)
      : "that day";
    const nextDay = bookRes.nextAvailableDateYmd
      ? formatSpokenDay(bookRes.nextAvailableDateYmd)
      : undefined;
    const nextHour = bookRes.nextAvailableStartIso
      ? formatSpokenHour(bookRes.nextAvailableStartIso)
      : undefined;
    const windowWord = preference?.period === "afternoon" ? "afternoon" : "morning";
    const offer =
      nextDay && nextHour
        ? `the next ${windowWord} slot is ${nextDay} at ${nextHour}`
        : nextDay
          ? `the next available day is ${nextDay}`
          : `${this.config.ownerName} can call you back`;
    return this.avoidRepeatingPrompt(
      session,
      `We're closed on ${requested}, ${offer} — shall I book that for you?`,
      `That date still has no slots. ${offer.charAt(0).toUpperCase()}${offer.slice(1)} — would you like me to book it, or have ${this.config.ownerName} call you back?`
    );
  }

  private async findNextAvailableSlot(
    fromYmd: string,
    durationMinutes: number,
    preference?: TimeOfDayPreference,
    daysAhead = 7
  ): Promise<{ dateYmd: string; slot: { startIso: string; label: string } } | undefined> {
    for (let offset = 0; offset < daysAhead; offset += 1) {
      const ymd = addDaysYmd(fromYmd, offset);
      const slots = await this.calendar.listAvailableSlots(ymd, durationMinutes);
      const chosen = pickMatchingSlot(slots, preference);
      if (chosen) return { dateYmd: ymd, slot: chosen };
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
    opts: {
      matchedService?: ServiceOffering;
      requestedDateYmd?: string;
      timePreference?: TimeOfDayPreference;
    }
  ): Promise<BookingAttemptResult> {
    const service = opts.matchedService ?? this.config.services[0];
    const serviceName = session.record.serviceRequested ?? service?.name ?? "Appointment";
    const duration = service?.durationMinutes ?? this.config.calendar.defaultSlotMinutes;
    const tomorrowYmd = addDaysYmd(ymdFromUtcDate(new Date()), 1);
    const explicitDate = opts.requestedDateYmd;
    const targetDate = explicitDate ?? tomorrowYmd;
    const preference = opts.timePreference;

    const slots = await this.calendar.listAvailableSlots(targetDate, duration, session.record.staffName);
    if (slots.length === 0) {
      if (explicitDate) {
        const next = await this.findNextAvailableSlot(addDaysYmd(explicitDate, 1), duration, preference, 7);
        return {
          booked: false,
          requestedDateUnavailable: true,
          requestedDateYmd: explicitDate,
          nextAvailableLabel: next
            ? `${formatSpokenDay(next.dateYmd)} at ${formatSpokenHour(next.slot.startIso)}`
            : undefined,
          nextAvailableDateYmd: next?.dateYmd,
          nextAvailableStartIso: next?.slot.startIso,
        };
      }

      const next = await this.findNextAvailableSlot(tomorrowYmd, duration, preference, 7);
      if (!next) return { booked: false };
      return this.commitBooking(session, {
        serviceName,
        duration,
        chosen: next.slot,
        service,
      });
    }

    const chosen = pickMatchingSlot(slots, preference) ?? slots[0];
    return this.commitBooking(session, {
      serviceName,
      duration,
      chosen,
      service,
    });
  }

  private async commitBooking(
    session: CallSession,
    opts: {
      serviceName: string;
      duration: number;
      chosen: { startIso: string; label: string };
      service?: ServiceOffering;
    }
  ): Promise<BookingAttemptResult> {
    const { serviceName, duration, chosen, service } = opts;
    const booked = await this.calendar.bookSlot({
      callerName: session.record.callerName ?? "Caller",
      callerPhone: session.callerPhone,
      serviceName,
      postcode: session.record.postcode,
      address: session.record.extractedFields.address,
      startIso: chosen.startIso,
      durationMinutes: duration,
      notes: session.record.extractedFields.issue ?? session.record.extractedFields.details,
      staffName: session.record.staffName,
    });

    if (!booked.ok) return { booked: false };

    session.record.booked = true;
    session.record.bookingId = booked.booking.bookingId;
    session.record.bookingStartIso = booked.booking.startIso;
    session.record.bookingEndIso = booked.booking.endIso;
    session.record.serviceRequested = serviceName;
    session.record.staffName = booked.booking.staffName ?? session.record.staffName;
    session.record.category = "Booked";
    this.store.upsertBooking({ ...booked.booking, clientId: session.record.clientId });
    await dispatchJobWebhook({
      config: this.config,
      record: session.record,
      event: "booking",
      dryRun: process.env.DRY_RUN !== "false",
      onDryRun: (summary, payload) =>
        this.store.logIntegration({ clientId: session.record.clientId, kind: "webhook", summary, payload }),
    }).catch(() => undefined);
    const paymentUrl = clientExtras(this.config).stripePaymentLinkUrl;
    if (paymentUrl) {
      const paySms = await this.sms.sendSms({
        to: session.callerPhone,
        body: `${this.config.companyName}: If you would like to pay a deposit, use this secure link: ${paymentUrl}`,
        purpose: "payment_link",
      });
      session.record.smsSentIds.push(paySms.id);
    }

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

  /**
   * Moves an existing in-call booking to a new date/time. Never transfers or hangs up.
   */
  private async executeReschedule(
    session: CallSession,
    opts: { requestedDateYmd?: string; preferredTime?: string }
  ): Promise<RescheduleAttemptResult> {
    const bookingId = session.record.bookingId;
    if (!bookingId) return { rescheduled: false };

    const service =
      this.matchService(session.record.serviceRequested ?? "") ?? this.config.services[0];
    const duration = service?.durationMinutes ?? this.config.calendar.defaultSlotMinutes;
    const serviceName = session.record.serviceRequested ?? service?.name ?? "Appointment";
    const preference =
      extractTimeOfDayPreference(opts.preferredTime ?? "") ??
      this.currentTimePreference(session, opts.preferredTime ?? "");
    const requestedDateYmd = opts.requestedDateYmd;

    if (!requestedDateYmd && !preference) {
      return { rescheduled: false, needsChoice: true };
    }

    const targetDate =
      requestedDateYmd ??
      session.record.extractedFields.preferredDate ??
      addDaysYmd(ymdFromUtcDate(new Date()), 1);

    const slots = await this.calendar.listAvailableSlots(targetDate, duration, session.record.staffName);
    if (slots.length === 0) {
      const next = await this.findNextAvailableSlot(addDaysYmd(targetDate, 1), duration, preference, 7);
      return {
        rescheduled: false,
        requestedDateUnavailable: true,
        requestedDateYmd: targetDate,
        nextAvailableLabel: next
          ? `${formatSpokenDay(next.dateYmd)} at ${formatSpokenHour(next.slot.startIso)}`
          : undefined,
        nextAvailableDateYmd: next?.dateYmd,
        nextAvailableStartIso: next?.slot.startIso,
      };
    }

    const chosen = pickMatchingSlot(slots, preference) ?? slots[0];
    const moved = await this.calendar.rescheduleBooking(bookingId, chosen.startIso, duration);
    if (!moved.ok) return { rescheduled: false };

    session.record.booked = true;
    session.record.bookingId = moved.booking.bookingId;
    session.record.bookingStartIso = moved.booking.startIso;
    session.record.bookingEndIso = moved.booking.endIso;
    session.record.category = "Booked";
    this.store.upsertBooking({ ...moved.booking, clientId: session.record.clientId });
    await dispatchJobWebhook({
      config: this.config,
      record: session.record,
      event: "reschedule",
      dryRun: process.env.DRY_RUN !== "false",
      onDryRun: (summary, payload) =>
        this.store.logIntegration({ clientId: session.record.clientId, kind: "webhook", summary, payload }),
    }).catch(() => undefined);
    session.record.extractedFields.preferredDate = targetDate;
    if (opts.preferredTime) {
      session.record.extractedFields.preferredTime = opts.preferredTime;
    }

    const confirmSms = await this.sms.sendBookingRescheduleConfirmation({
      callerPhone: session.callerPhone,
      slot: chosen.label,
      address:
        [session.record.extractedFields.address, session.record.postcode]
          .filter(Boolean)
          .join(", ") || "your address",
      service: serviceName,
    });
    session.record.smsSentIds.push(confirmSms.id);

    return {
      rescheduled: true,
      label: chosen.label,
      serviceName: moved.booking.serviceName || serviceName,
    };
  }

  private unavailableRescheduleSpokenText(
    session: CallSession,
    res: RescheduleAttemptResult,
    preference?: TimeOfDayPreference
  ): string {
    const requested = res.requestedDateYmd ? formatSpokenDay(res.requestedDateYmd) : "that day";
    const nextDay = res.nextAvailableDateYmd ? formatSpokenDay(res.nextAvailableDateYmd) : undefined;
    const nextHour = res.nextAvailableStartIso ? formatSpokenHour(res.nextAvailableStartIso) : undefined;
    const windowWord = preference?.period === "afternoon" ? "afternoon" : "morning";
    const offer =
      nextDay && nextHour
        ? `the next ${windowWord} slot is ${nextDay} at ${nextHour}`
        : nextDay
          ? `the next available day is ${nextDay}`
          : `${this.config.ownerName} can call you back`;
    return this.avoidRepeatingPrompt(
      session,
      `We're closed on ${requested}, so I can't move it there. ${offer.charAt(0).toUpperCase()}${offer.slice(1)} — shall I move your booking to that?`,
      `That date still has no slots. ${offer.charAt(0).toUpperCase()}${offer.slice(1)} — would you like me to move it?`
    );
  }

  async handleCallerTurn(session: CallSession, utterance: string): Promise<TurnOutcome> {
    const outcome = await this.handleCallerTurnInner(session, utterance);
    // Professional language guard: never use terms of endearment or overly casual address.
    const cleaned = stripEndearments(outcome.spokenText);
    if (cleaned !== outcome.spokenText) {
      outcome.spokenText = cleaned;
      const last = session.record.transcript[session.record.transcript.length - 1];
      if (last && last.speaker === "ai") {
        last.text = cleaned;
        this.store.upsertCall(session.record);
      }
    }
    return outcome;
  }

  private async handleCallerTurnInner(session: CallSession, rawUtterance: string): Promise<TurnOutcome> {
    const t0 = performance.now();
    const utterance = normaliseUkSlang(rawUtterance);
    const nowIso = new Date().toISOString();

    session.record.transcript.push({
      speaker: "caller",
      text: rawUtterance,
      timestamp: nowIso,
      interrupted: session.lastInterrupted || undefined,
    });
    session.lastInterrupted = false;

    // Recording consent: if the caller objects, stop and discard the recording.
    if (
      recordingEnabled(this.config) &&
      !session.record.recordingDeclined &&
      callerDeclinedRecording(utterance)
    ) {
      session.record.recordingDeclined = true;
      session.record.recordingUrl = undefined;
      session.record.recordingSid = undefined;
      this.store.upsertCall(session.record);
      if (this.onRecordingDeclined) {
        await this.onRecordingDeclined(session.callSid).catch(() => undefined);
      }
      const spokenText =
        "No problem, I've stopped the recording and this call won't be kept as a recording. How can I help?";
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
        session.record.callerSentiment = "urgent";
        session.record.priorityEscalation = true;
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

    // 2. SPAM / ROBOCALL / COLD-SALES FILTER (per-client guard, default on)
    const client = session.record.clientId
      ? this.store.getClient(session.record.clientId)
      : this.store.getDefaultClient();
    const spamDecision = shouldBlockCaller({
      client,
      callerPhone: session.callerPhone,
      utterance,
    });
    if (spamDecision.blocked) {
      const fromBlocklist = spamDecision.source === "blocklist";
      session.record.category = fromBlocklist ? "spam_blocked" : "Spam";
      session.record.spamBlocked = true;
      session.record.unbookedReason = spamDecision.reason ?? detectSpamOrSalesCall(utterance).reason;
      const spokenText = fromBlocklist
        ? `Thanks for calling ${this.config.companyName}. We are not able to take this call. Goodbye.`
        : `Thanks for calling ${this.config.companyName}, but we're not looking for marketing or sales offers at the moment. Have a good day.`;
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
        handoffData: { reason: fromBlocklist ? "spam_blocked" : "spam_rejected" },
        latencyMs,
      };
    }

    const manners = mannersReply(rawUtterance, this.config.companyName) ?? (() => {
      const off = offTopicReply(rawUtterance);
      return off ? { spokenText: off, kind: "small_talk" as const } : undefined;
    })();
    if (manners) {
      const spokenText = manners.spokenText;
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

    const extras = clientExtras(this.config);
    if (extras.multilingualEnabled && !session.record.detectedLanguage) {
      session.record.detectedLanguage = detectCallerLanguage(
        utterance,
        extras.allowedLanguages ?? ["en-GB"]
      );
    }

    const faqAnswer =
      answerFromFaq(utterance, extras.faqKnowledge) ??
      unknownBusinessFactReply(utterance);
    if (faqAnswer && !/\b(?:book|slot|appointment|how much|price)\b/i.test(utterance)) {
      const spokenText = faqAnswer;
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
        latencyMs,
        languageSwitch:
          session.record.detectedLanguage && session.record.detectedLanguage !== "en-GB"
            ? session.record.detectedLanguage
            : undefined,
      };
    }

    // 2b. POST-BOOKING / POST-CALLBACK CLOSING / "ANYTHING ELSE?" HANDLING
    // Once a booking or callback exists, a closing phrase ends the call warmly
    // instead of looping back to the booking prompt, and "yes" asks what else they need.
    if (session.record.bookingId || session.callbackConfirmed) {
      let spokenText: string | undefined;
      let endCall = false;
      if (isPostBookingClosingPhrase(utterance)) {
        spokenText = session.record.bookingId
          ? "Lovely, thanks for calling " +
            this.config.companyName +
            ". We've got your booking confirmed by text — have a great day!"
          : "Lovely, thanks for calling " +
            this.config.companyName +
            ". " +
            this.config.ownerName +
            " will call you back shortly — have a great day!";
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
    const maybeName =
      this.extractName(utterance, session.lastAskedField) ??
      (!session.record.callerName &&
      !/\d/.test(utterance) &&
      utterance.trim().split(/\s+/).length >= 2 &&
      !looksLikePostcodeFragment(utterance)
        ? this.extractName(utterance, "callerName")
        : undefined);
    const answeringNameConfirm =
      Boolean(session.record.callerName) &&
      !session.nameConfirmed &&
      session.lastAskedField === "callerName";
    if (maybeName && this.canUpdateCallerName(session, utterance)) {
      session.record.callerName = maybeName;
      session.record.extractedFields.callerName = maybeName;
      session.nameConfirmed = /\b(?:my\s+name\s+is|name's|this\s+is|call\s+me)\b/i.test(utterance);
    }
    if (answeringNameConfirm && session.record.callerName && !session.nameConfirmed) {
      const denied = /\b(?:no|nope|wrong|not me)\b/i.test(utterance) && !isShortAffirmative(utterance);
      if (denied) {
        session.record.callerName = undefined;
        delete session.record.extractedFields.callerName;
      } else {
        session.nameConfirmed = true;
      }
    }
    if (session.record.callerName && looksLikePostcodeFragment(session.record.callerName)) {
      session.record.callerName = undefined;
      delete session.record.extractedFields.callerName;
      session.nameConfirmed = false;
    }

    if (maybeName && session.record.callerName && !session.nameConfirmed && !wantsBookingHint(utterance)) {
      session.lastAskedField = "callerName";
      const spokenText = `Thanks. Just to confirm, is your name ${session.record.callerName}?`;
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

    const maybeAddress = this.extractAddress(utterance);
    if (maybeAddress) {
      session.record.extractedFields.address = maybeAddress;
    }

    const matchedService = this.matchService(utterance);
    const matchedStaff = matchStaffDiary(utterance, this.config.extras?.staffDiaries);
    if (matchedStaff) {
      session.record.staffName = matchedStaff.name;
      session.record.extractedFields.staffName = matchedStaff.name;
    }
    if (matchedService) {
      session.record.serviceRequested = matchedService.name;
      session.record.extractedFields.service = matchedService.name;
    }

    if (!session.record.extractedFields.issue && utterance.length > 10 && session.lastAskedField !== "callerName" && session.lastAskedField !== "postcode") {
      session.record.extractedFields.issue = utterance;
      session.record.extractedFields.details = utterance;
    }

    this.rememberSchedulingPreference(session, utterance);

    // Track anger/frustration/urgency in deterministic mode too
    this.applyCallerSentiment(session, utterance, {
      urgentTriggered: triage.urgentTriggered,
    });
    const ruleAnger = detectRuleBasedAnger(utterance);

    // 4. POSTCODE VALIDATION & SERVICE-AREA ROUTING (WHEN ENABLED)
    const looksLikeBareNameReply =
      Boolean(session.record.callerName) &&
      !/\d/.test(utterance) &&
      Boolean(this.extractName(utterance, "callerName"));
    const looksLikePostcodeAttempt =
      this.config.postcodeRouting.enabled &&
      !looksLikeBareNameReply &&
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
          const spoken = speakUkPostcode(pcResult.normalisedPostcode);
          const postcodeOnly =
            session.lastAskedField === "postcode" ||
            utterance.trim().split(/\s+/).length <= 8;
          if (spoken && postcodeOnly) {
            const spokenText = session.record.callerName
              ? `Just to check, that's ${pcResult.normalisedPostcode}: ${spoken}. Is that right?`
              : `Just to check, that's ${pcResult.normalisedPostcode}: ${spoken}. Is that right? And could I take your name please?`;
            session.lastAskedField = session.record.callerName ? "slot" : "callerName";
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

      if (pcResult.zone === "invalid") {
        session.postcodeAttempts += 1;
        let spokenText: string;
        const attempt = parsePostcodeAttempt(utterance);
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
          spokenText = attempt.prompt.toLowerCase().includes("didn't")
            ? attempt.prompt
            : `Sorry, I didn't quite catch that postcode. ${attempt.prompt}`;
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
      const availability = await buildSevenDayAvailability(
        this.calendar,
        this.config.calendar.defaultSlotMinutes
      );

      const claudeResult = await this.claudeClient.generateTurn({
        config: this.config,
        utterance,
        record: session.record,
        lastAskedField: session.lastAskedField,
        returningCaller: session.returningCaller,
        availableSlots: availability.slots,
        availabilitySummary: availability.summary,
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
        if (claudeResult.extractedFields.preferredDate) {
          session.record.extractedFields.preferredDate = claudeResult.extractedFields.preferredDate;
        }
        if (claudeResult.extractedFields.preferredTime) {
          session.record.extractedFields.preferredTime = claudeResult.extractedFields.preferredTime;
          const claudeTimePref = extractTimeOfDayPreference(claudeResult.extractedFields.preferredTime);
          if (claudeTimePref?.period) {
            session.record.extractedFields.preferredWindow = claudeTimePref.period;
          }
          if (claudeTimePref?.hour !== undefined) {
            session.record.extractedFields.preferredHour = String(claudeTimePref.hour);
          }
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

        // Sentiment & angry-caller tracking (Claude structured output + UK cues)
        session.record.sentiment = claudeResult.sentiment;
        this.applyCallerSentiment(session, utterance, {
          claudeCallerSentiment: claudeResult.callerSentiment,
          claudeAngerLevel: claudeResult.angerLevel,
          claudeSentiment: claudeResult.sentiment,
          claudePriorityEscalation: claudeResult.priorityEscalation,
          urgentTriggered: triage.urgentTriggered || claudeResult.intent === "urgent_transfer",
        });

        // Execute real booking if Claude signals readyToBook and postcode rule satisfied
        const hasPostcodeIfRequired =
          !this.config.postcodeRouting.enabled || Boolean(session.record.postcode);
        let claudeSpokenText = claudeResult.spokenText;
        const requestedDateYmd =
          claudeResult.extractedFields.preferredDate ??
          this.extractRequestedDateYmd(utterance) ??
          session.record.extractedFields.preferredDate;
        const preferredTime =
          claudeResult.extractedFields.preferredTime ??
          session.record.extractedFields.preferredTime ??
          session.record.extractedFields.preferredWindow;
        const timePreference =
          extractTimeOfDayPreference(preferredTime ?? "") ??
          this.currentTimePreference(session, utterance);

        const wantsInCallReschedule =
          Boolean(session.record.booked) &&
          (claudeResult.intent === "reschedule" ||
            isInCallChangeOfMind(utterance) ||
            (claudeResult.readyToBook &&
              Boolean(
                claudeResult.extractedFields.preferredDate ||
                  claudeResult.extractedFields.preferredTime
              )));

        if (wantsInCallReschedule && hasPostcodeIfRequired) {
          const canMoveNow =
            claudeResult.readyToBook ||
            Boolean(this.extractRequestedDateYmd(utterance) && extractTimeOfDayPreference(utterance)) ||
            Boolean(
              claudeResult.extractedFields.preferredDate &&
                (claudeResult.extractedFields.preferredTime || extractTimeOfDayPreference(utterance))
            );
          if (canMoveNow) {
            const rescheduleRes = await this.executeReschedule(session, {
              requestedDateYmd,
              preferredTime:
                preferredTime ??
                (timePreference?.period ??
                  (timePreference?.hour !== undefined ? String(timePreference.hour) : undefined)),
            });
            if (rescheduleRes.rescheduled && rescheduleRes.label) {
              session.lastAskedField = null;
              claudeSpokenText = `No problem, I've moved your ${rescheduleRes.serviceName ?? "appointment"} to ${rescheduleRes.label}. I'll text you the updated confirmation now. Is there anything else I can help with?`;
            } else if (rescheduleRes.requestedDateUnavailable) {
              if (rescheduleRes.nextAvailableDateYmd) {
                session.record.extractedFields.offeredDateYmd = rescheduleRes.nextAvailableDateYmd;
              }
              session.lastAskedField = "slot";
              claudeSpokenText = this.unavailableRescheduleSpokenText(
                session,
                rescheduleRes,
                timePreference
              );
            } else if (rescheduleRes.needsChoice) {
              session.lastAskedField = "slot";
              claudeSpokenText =
                "Of course — which day and time would you prefer instead? I can check the next few days for you.";
            }
          } else {
            session.lastAskedField = "slot";
            claudeSpokenText =
              "Of course — which day and time would you prefer instead? I can check the next few days for you.";
          }
        } else if (claudeResult.readyToBook && hasPostcodeIfRequired && !session.record.booked && !session.record.callerName) {
          session.lastAskedField = "callerName";
          claudeSpokenText = "Before I book that in, could I take your name please?";
        } else if (
          claudeResult.readyToBook &&
          hasPostcodeIfRequired &&
          !session.record.booked &&
          session.record.callerName &&
          !session.nameConfirmed
        ) {
          session.lastAskedField = "callerName";
          claudeSpokenText = `Thanks. Just to confirm, is your name ${session.record.callerName}?`;
        } else if (claudeResult.readyToBook && hasPostcodeIfRequired && !session.record.booked) {
          const bookRes = await this.executeBooking(session, {
            matchedService: matchedService ?? this.matchService(session.record.serviceRequested ?? ""),
            requestedDateYmd,
            timePreference,
          });
          if (bookRes.booked && bookRes.label) {
            claudeSpokenText = `That's all booked in for ${bookRes.serviceName}${bookRes.priceText ?? ""} on ${bookRes.label}. Is there anything else I can help with?`;
          } else if (bookRes.requestedDateUnavailable) {
            if (bookRes.nextAvailableDateYmd) {
              session.record.extractedFields.offeredDateYmd = bookRes.nextAvailableDateYmd;
            }
            session.lastAskedField = "slot";
            claudeSpokenText = this.unavailableDateSpokenText(session, bookRes, timePreference);
          }
        }

        if (session.record.booked && !isGoodbyeOrClosingPhrase(utterance) && !/anything else/i.test(claudeSpokenText)) {
          claudeSpokenText = `${claudeSpokenText.replace(/\s+$/, "")} Is there anything else I can help with?`;
        }

        // Deterministic safety guard: never let Claude accidentally transfer or hang up
        // a normal booking, reschedule, or mid-call conversation.
        const allowWarmTransfer =
          triage.severity === "level1_urgent" ||
          claudeResult.angerLevel === "angry" ||
          callerAskedToSpeakToOwner(utterance);
        const guardedWarmTransfer = Boolean(claudeResult.triggerWarmTransfer) && allowWarmTransfer;

        const midCallChangeOrQuestion =
          !isGoodbyeOrClosingPhrase(utterance) &&
          (claudeResult.intent === "reschedule" ||
            claudeResult.intent === "book" ||
            claudeResult.intent === "price_enquiry" ||
            claudeResult.intent === "general" ||
            isInCallChangeOfMind(utterance) ||
            /\?/.test(utterance) ||
            Boolean(session.record.booked));
        const guardedEndCall = isGoodbyeOrClosingPhrase(utterance) && !midCallChangeOrQuestion;

        const shouldWarmTransfer =
          (guardedWarmTransfer || triage.severity === "level1_urgent") &&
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
          text: claudeSpokenText,
          timestamp: new Date().toISOString(),
          latencyMs,
        });
        this.store.upsertCall(session.record);

        return {
          spokenText: claudeSpokenText,
          endCall: guardedEndCall,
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
            : guardedEndCall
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

    // 8. IN-CALL / RETURNING-CALLER RESCHEDULE
    const utteranceRequestsReschedule =
      /\breschedule\b|\bmove\s+my\s+(?:booking|appointment)\b/i.test(utterance) ||
      isInCallChangeOfMind(utterance) ||
      (Boolean(session.record.booked) &&
        Boolean(this.extractRequestedDateYmd(utterance) || extractTimeOfDayPreference(utterance)));
    if (utteranceRequestsReschedule) {
      if (!session.record.bookingId) {
        const existingBookings = await this.calendar.getBookingsForCaller(session.callerPhone);
        if (existingBookings.length > 0) {
          session.record.bookingId = existingBookings[existingBookings.length - 1].bookingId;
          session.record.booked = true;
        }
      }

      if (session.record.bookingId) {
        const requestedDateYmd = this.extractRequestedDateYmd(utterance);
        const timePreference = extractTimeOfDayPreference(utterance);
        const preferredTime =
          timePreference?.period ??
          (timePreference?.hour !== undefined ? String(timePreference.hour) : undefined);

        if (requestedDateYmd || timePreference || isInCallChangeOfMind(utterance)) {
          if (!requestedDateYmd && !timePreference) {
            session.lastAskedField = "slot";
            const spokenText =
              "Of course — which day and time would you prefer instead? I can check the next few days for you.";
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

          const rescheduleRes = await this.executeReschedule(session, {
            requestedDateYmd,
            preferredTime,
          });
          if (rescheduleRes.rescheduled && rescheduleRes.label) {
            session.lastAskedField = null;
            const spokenText = `No problem, I've moved your ${rescheduleRes.serviceName ?? "appointment"} to ${rescheduleRes.label}. I'll text you the updated confirmation now. Is there anything else I can help with?`;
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
          if (rescheduleRes.requestedDateUnavailable) {
            if (rescheduleRes.nextAvailableDateYmd) {
              session.record.extractedFields.offeredDateYmd = rescheduleRes.nextAvailableDateYmd;
            }
            session.lastAskedField = "slot";
            const spokenText = this.unavailableRescheduleSpokenText(
              session,
              rescheduleRes,
              timePreference
            );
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
    const explicitCallback = isExplicitCallbackRequest(utterance);
    const requestedDateFromUtterance = this.extractRequestedDateYmd(utterance);
    const slotAffirmation =
      session.lastAskedField === "slot" &&
      !explicitCallback &&
      (/\b(?:yes|yeah|yep|sure|please|morning|afternoon)\b/i.test(utterance) ||
        /\b\d{1,2}(?:st|nd|rd|th)\b/i.test(utterance) ||
        Boolean(requestedDateFromUtterance));
    const wantsBooking =
      !explicitCallback &&
      (/\b(?:book|slot|appointment|tomorrow|schedule|yes\s+please|go\s+ahead|confirm)\b/i.test(utterance) ||
        slotAffirmation);
    const hasPostcodeIfRequired =
      !this.config.postcodeRouting.enabled || Boolean(session.record.postcode);

    if (explicitCallback && session.record.callerName) {
      session.record.category = "Callback Needed";
      session.callbackConfirmed = true;
      session.lastAskedField = null;
      this.store.upsertCallback({
        id: `cb_${session.callSid}`,
        clientId: session.record.clientId ?? "default",
        callSid: session.callSid,
        callerPhone: session.callerPhone,
        callerName: session.record.callerName,
        reason: session.record.extractedFields.issue ?? "Caller asked for a callback",
        status: "queued",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const callbackSms = await this.sms.sendSms({
        to: session.callerPhone,
        body: `${this.config.companyName}: Thanks ${session.record.callerName}, we have your details and ${this.config.ownerName} will call you back shortly.`,
        purpose: "caller_callback",
      });
      session.record.smsSentIds.push(callbackSms.id);
      const spokenText = this.avoidRepeatingPrompt(
        session,
        `No problem — ${this.config.ownerName} will call you back shortly. Is there anything else I can help with?`,
        `${this.config.ownerName} has your callback request. What else can I help you with today?`
      );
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

    if (wantsBooking && hasPostcodeIfRequired && !session.record.booked && !session.record.callerName) {
      session.lastAskedField = "callerName";
      const spokenText = "Before I book that in, could I take your name please?";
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

    if (
      wantsBooking &&
      hasPostcodeIfRequired &&
      !session.record.booked &&
      session.record.callerName &&
      !session.nameConfirmed
    ) {
      session.lastAskedField = "callerName";
      const spokenText = `Thanks. Just to confirm, is your name ${session.record.callerName}?`;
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

    if (wantsBooking && hasPostcodeIfRequired && !session.record.booked) {
      const timePreference = this.currentTimePreference(session, utterance);
      const shortYes = /^(?:yes|yeah|yep|yea|sure|please|yes please|yeah please)\.?$/i.test(utterance.trim());
      const requestedDateYmd =
        requestedDateFromUtterance ??
        (shortYes ? session.record.extractedFields.offeredDateYmd : undefined) ??
        session.record.extractedFields.preferredDate;
      const bookRes = await this.executeBooking(session, {
        matchedService,
        requestedDateYmd,
        timePreference,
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

      if (bookRes.requestedDateUnavailable) {
        if (bookRes.nextAvailableDateYmd) {
          session.record.extractedFields.offeredDateYmd = bookRes.nextAvailableDateYmd;
        }
        session.lastAskedField = "slot";
        const spokenText = this.unavailableDateSpokenText(session, bookRes, timePreference);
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
      const alreadyAskedPostcode = session.lastAskedField === "postcode";
      session.lastAskedField = "postcode";
      if (session.record.callerName && alreadyAskedPostcode) {
        nextPrompt = `Thanks ${session.record.callerName}. Could I take your postcode please so I can check our coverage?`;
      } else if (alreadyAskedPostcode) {
        nextPrompt = "Sorry, I still need your postcode to check coverage — could you say it slowly for me?";
      } else {
        nextPrompt = "I'd be happy to help with that. Could I take your postcode first so I can check our coverage?";
      }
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
    } else if (session.record.bookingId || session.callbackConfirmed) {
      session.lastAskedField = null;
      nextPrompt = "Of course — what else can I help you with today?";
    } else {
      session.lastAskedField = "slot";
      const fallbackPrompt = `Thanks ${session.record.callerName}. Would you like me to book our next available slot for you, or have ${this.config.ownerName} call you back?`;
      const availability = await buildSevenDayAvailability(
        this.calendar,
        this.config.calendar.defaultSlotMinutes
      );
      const nextOpen = availability.slots[0];
      const rephrased = nextOpen
        ? `I can book ${nextOpen.label} for you, ${session.record.callerName}. Shall I go ahead, or would you prefer ${this.config.ownerName} to call you back?`
        : `I don't have a standard slot free in the next few days, ${session.record.callerName}. Shall I have ${this.config.ownerName} call you back?`;
      nextPrompt = this.avoidRepeatingPrompt(session, fallbackPrompt, rephrased);
    }

    nextPrompt = this.avoidRepeatingPrompt(
      session,
      nextPrompt,
      session.record.callerName
        ? `Sorry ${session.record.callerName}, I didn't quite catch that — could you say that again in a different way?`
        : "Sorry, I didn't quite catch that — could you say that again in a different way?"
    );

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
    if (!session.record.endReason) {
      session.record.endReason = "call_finalised";
      session.record.endedBy = session.record.endedBy ?? "app";
      session.record.transcript.push({
        speaker: "system",
        text: `[call-end] ${session.record.endReason}`,
        timestamp: new Date(endedAtMs).toISOString(),
      });
    }

    this.store.recordSpendGbp(callCostGbp, new Date(endedAtMs));

    if (!isSpamCall(session.record)) {
      session.record.ownerSummarySms = buildOwnerSummarySms(session.record, this.config);
      session.record.callSummary =
        session.record.callSummary ??
        session.record.ownerSummarySms ??
        session.record.transcript
          .filter((turn) => turn.speaker !== "system")
          .slice(-4)
          .map((turn) => `${turn.speaker}: ${turn.text}`)
          .join(" ");
    }

    const skipOwnerNotify =
      isSpamCall(session.record) ||
      session.record.category === "Out of Area" ||
      (session.outOfHoursQuiet &&
        session.record.category !== "Urgent" &&
        session.record.category !== "Safety Redirect" &&
        !session.record.priorityEscalation);

    if (!isSpamCall(session.record) && session.record.category !== "Out of Area") {
      try {
        const fsmRes = await this.fsm.syncCallJobCard(session.record);
        session.record.fsmSynced = fsmRes.ok;
      } catch {
        session.record.fsmSynced = false;
      }
      await dispatchJobWebhook({
        config: this.config,
        record: session.record,
        event: "call_completed",
        dryRun: process.env.DRY_RUN !== "false",
        onDryRun: (summary, payload) =>
          this.store.logIntegration({ clientId: session.record.clientId, kind: "webhook", summary, payload }),
      }).catch(() => undefined);
    }

    if (!skipOwnerNotify) {
      const cardSms = await this.sms.sendOwnerJobCard(session.record, endedAtMs);
      session.record.smsSentIds.push(cardSms.id);
      session.record.ownerAlertDryRun = cardSms.dryRun;
    }

    this.store.upsertCall(session.record);
    return session.record;
  }
}
