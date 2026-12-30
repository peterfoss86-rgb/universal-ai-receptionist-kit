import path from "node:path";
import { loadIndustryPack, parseCompanyConfig, resolveConfig } from "../config/loader.js";
import type {
  BusinessHoursWindow,
  CompanyConfig,
  ProductTier,
  ResolvedConfig,
  ServiceOffering,
} from "../types/index.js";
import { normaliseUkPhoneToE164 } from "./phone.js";
import { defaultPreset, findPreset, type TradePreset } from "./presets.js";
import {
  asBool,
  parseHolidayDates,
  parseLanguageList,
} from "./extras.js";
import type { ClientExtras } from "../types/index.js";
import { parseStaffDiaries } from "./staffDiaries.js";
import { tryParseOpeningHours } from "./hours.js";

export interface SimpleServiceInput {
  name?: unknown;
  price?: unknown;
  priceNote?: unknown;
  duration?: unknown;
  durationMinutes?: unknown;
  fixedPriceGbp?: unknown;
  id?: unknown;
}

export interface SimpleClientInput {
  companyName?: unknown;
  industry?: unknown;
  preset?: unknown;
  ownerName?: unknown;
  ownerPhone?: unknown;
  ownerMobile?: unknown;
  serviceArea?: unknown;
  postcodes?: unknown;
  openingHours?: unknown;
  greeting?: unknown;
  services?: unknown;
  twilioNumber?: unknown;
  productTier?: unknown;
  calendarProvider?: unknown;
  extras?: unknown;
  whatsappEnabled?: unknown;
  whatsappSender?: unknown;
  recordingEnabled?: unknown;
  recordingConsentLine?: unknown;
  recordingRetentionDays?: unknown;
  multilingualEnabled?: unknown;
  allowedLanguages?: unknown;
  faqKnowledge?: unknown;
  afterHoursModeEnabled?: unknown;
  afterHoursMessage?: unknown;
  holidayDates?: unknown;
  stripePaymentLinkUrl?: unknown;
  missedCallTextBackEnabled?: unknown;
  reviewRequestMessage?: unknown;
  reviewUrl?: unknown;
  jobWebhookEnabled?: unknown;
  jobWebhookUrl?: unknown;
  jobSoftware?: unknown;
  customScript?: unknown;
  qualificationQuestions?: unknown;
  transferEnabled?: unknown;
  transferNumber?: unknown;
  onCallNumber?: unknown;
  voicemailEnabled?: unknown;
  reminderHoursBefore?: unknown;
  staffDiaries?: unknown;
  ownerEmail?: unknown;
  ringFirstEnabled?: unknown;
  callMode?: unknown;
  liveCalendarWrites?: unknown;
  ringFirstNumber?: unknown;
  ringFirstSeconds?: unknown;
  ringTone?: unknown;
  humanHandoverEnabled?: unknown;
  handoverNumbers?: unknown;
  handoverTimeoutSeconds?: unknown;
  afterHoursHandover?: unknown;
  silencePromptMs?: unknown;
  silenceSecondPromptMs?: unknown;
  silenceHangupMs?: unknown;
  speechTimeoutMs?: unknown;
  interruptSensitivity?: unknown;
}

export class ClientValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "ClientValidationError";
  }
}

function asTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "service";
}

export function extractOutwardCodes(raw: unknown): string[] {
  const text = Array.isArray(raw) ? raw.map((v) => String(v)).join(" ") : asTrimmed(raw);
  if (!text) return [];
  const matches = text.toUpperCase().match(/\b[A-Z]{1,2}\d[A-Z\d]?\b/g) ?? [];
  return Array.from(new Set(matches));
}

function parseClock(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/\./g, "");
  const ampm = cleaned.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/);
  if (ampm) {
    let hour = Number(ampm[1]);
    const minute = Number(ampm[2] ?? "0");
    if (ampm[3] === "pm" && hour < 12) hour += 12;
    if (ampm[3] === "am" && hour === 12) hour = 0;
    if (hour > 23 || minute > 59) return null;
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }
  const twentyFour = cleaned.match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!twentyFour) return null;
  const hour = Number(twentyFour[1]);
  const minute = Number(twentyFour[2] ?? "0");
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const DAY_INDEX: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

function expandDayRange(start: number, end: number): number[] {
  const days: number[] = [];
  let cursor = start;
  for (let i = 0; i < 7; i++) {
    days.push(cursor);
    if (cursor === end) break;
    cursor = (cursor + 1) % 7;
  }
  return days;
}

export function parseOpeningHours(raw: unknown, fallback: BusinessHoursWindow): BusinessHoursWindow {
  const parsed = tryParseOpeningHours(raw);
  if (parsed.ok) return parsed.hours;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { days?: unknown; start?: unknown; end?: unknown };
    const days = Array.isArray(obj.days)
      ? obj.days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      : fallback.days;
    const start = parseClock(asTrimmed(obj.start)) ?? fallback.start;
    const end = parseClock(asTrimmed(obj.end)) ?? fallback.end;
    return { days: days.length > 0 ? days : fallback.days, start, end };
  }
  return fallback;
}

function parsePrice(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, raw);
  const original = asTrimmed(raw);
  if (!original) return undefined;
  const fromMatch = original.match(/from\s*£?\s*(\d+(?:\.\d+)?)/i);
  if (fromMatch) return Math.max(0, Number(fromMatch[1]));
  const text = original.replace(/[£,]/g, "");
  if (!text) return undefined;
  const num = Number(text);
  return Number.isFinite(num) ? Math.max(0, num) : undefined;
}

function parsePriceNote(row: SimpleServiceInput): string | undefined {
  const explicit = asTrimmed(row.priceNote);
  if (explicit) return explicit;
  const priceText = asTrimmed(row.price);
  if (!priceText) return undefined;
  if (parsePrice(priceText) !== undefined && /^£?\s*\d+(?:\.\d+)?$/.test(priceText.replace(/,/g, ""))) {
    return undefined;
  }
  return priceText;
}

function parseDuration(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  const text = asTrimmed(raw);
  const match = text.match(/(\d+)/);
  if (match) {
    const num = Number(match[1]);
    if (num > 0) return num;
  }
  return fallback;
}

export function parseServices(raw: unknown, fallback: ServiceOffering[]): ServiceOffering[] {
  if (!Array.isArray(raw) || raw.length === 0) return fallback.map((s) => ({ ...s }));

  const usedIds = new Set<string>();
  const services: ServiceOffering[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as SimpleServiceInput;
    const name = asTrimmed(row.name);
    if (!name) continue;
    let id = asTrimmed(row.id) || slugify(name);
    if (usedIds.has(id)) id = `${id}-${services.length + 1}`;
    usedIds.add(id);
    const price = parsePrice(row.price ?? row.fixedPriceGbp);
    const priceNote = parsePriceNote(row);
    services.push({
      id,
      name,
      durationMinutes: parseDuration(row.duration ?? row.durationMinutes, 60),
      ...(price !== undefined ? { fixedPriceGbp: price } : {}),
      ...(priceNote ? { priceNote } : {}),
    });
  }
  return services.length > 0 ? services : fallback.map((s) => ({ ...s }));
}

function spokenWebsite(companyName: string): string {
  return `${companyName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} dot co dot UK`;
}

function defaultSmsTemplates(): CompanyConfig["smsTemplates"] {
  return {
    bookingConfirmed:
      "{{companyName}}: Confirmed for {{slot}} at {{address}} ({{service}}). Reply to this text if you need to reschedule.",
    photoUploadInvite: "{{companyName}}: {{photoPrompt}} {{uploadUrl}}",
    callbackPromised:
      "{{companyName}}: Thanks {{callerName}}, we have your details and {{ownerName}} will call you back shortly.",
    failoverMissedCall:
      "Sorry we missed your call at {{companyName}}. Reply with your postcode and a brief note on what you need, and {{ownerName}} will get straight back to you.",
    ownerJobCardHeader: "[{{urgency}}] {{service}} — {{companyName}}",
  };
}

export function resolvePreset(input: SimpleClientInput): TradePreset {
  return findPreset(input.preset) ?? findPreset(input.industry) ?? defaultPreset();
}

export function hydrateCompanyConfig(params: {
  input: SimpleClientInput;
  template: CompanyConfig;
  existing?: CompanyConfig;
  sharedTwilioNumber: string;
}): CompanyConfig {
  const { input, template, existing } = params;
  const preset =
    findPreset(input.preset) ??
    findPreset(input.industry) ??
    findPreset(existing?.industryPack) ??
    defaultPreset();
  const base = existing ?? template;

  const companyName = asTrimmed(input.companyName) || existing?.companyName || "";
  if (!companyName) {
    throw new ClientValidationError("Please enter the business name.");
  }

  const ownerName = asTrimmed(input.ownerName) || existing?.ownerName || "the owner";
  const ownerPhoneRaw = input.ownerPhone ?? input.ownerMobile ?? existing?.ownerMobile;
  const ownerMobile = normaliseUkPhoneToE164(ownerPhoneRaw);
  if (!ownerMobile) {
    throw new ClientValidationError("Please enter a valid UK mobile number for the owner, such as 07700 900123.");
  }

  let twilioNumber = params.sharedTwilioNumber;
  if (input.twilioNumber !== undefined) {
    const rawTwilio = asTrimmed(input.twilioNumber);
    if (!rawTwilio) {
      twilioNumber = params.sharedTwilioNumber;
    } else {
      const normalised = normaliseUkPhoneToE164(rawTwilio);
      if (!normalised) {
        throw new ClientValidationError("Please enter a valid UK Twilio number, such as 07427 135413.");
      }
      twilioNumber = normalised;
    }
  } else if (existing?.twilioNumber) {
    twilioNumber = existing.twilioNumber;
  }

  const postcodes = extractOutwardCodes(input.postcodes ?? input.serviceArea);
  const existingCodes = existing?.postcodeRouting.coreOutwardCodes ?? [];
  const coreOutwardCodes = postcodes.length > 0 ? postcodes : existingCodes;
  const postcodeEnabled =
    postcodes.length > 0 ||
    (existing ? existing.postcodeRouting.enabled : preset.postcodeRequired && coreOutwardCodes.length > 0);

  const greeting =
    asTrimmed(input.greeting) ||
    existing?.greetingTemplate ||
    preset.greeting;

  const hours = parseOpeningHours(
    input.openingHours,
    existing?.businessHours ?? preset.openingHours
  );

  const services = parseServices(input.services, existing?.services ?? preset.services);
  const industryPack =
    findPreset(input.industry)?.industryPack ||
    findPreset(input.preset)?.industryPack ||
    existing?.industryPack ||
    preset.industryPack;

  const areaLabel = asTrimmed(input.serviceArea) || coreOutwardCodes.join(", ") || "your area";

  const hydrated: CompanyConfig = {
    ...base,
    companyName,
    industryPack,
    ownerName,
    ownerMobile,
    twilioNumber,
    publicBaseUrl: template.publicBaseUrl,
    websiteSpoken: existing?.websiteSpoken || spokenWebsite(companyName),
    voice: {
      ...template.voice,
      ...(existing?.voice ?? {}),
      pronunciationHints: Array.from(
        new Set([companyName, ownerName, ...(existing?.voice.pronunciationHints ?? template.voice.pronunciationHints)])
      ),
    },
    greetingTemplate: greeting,
    timezone: "Europe/London",
    businessHours: hours,
    overflowRingSeconds: existing?.overflowRingSeconds ?? template.overflowRingSeconds ?? 15,
    emergencyCalloutFeeGbp: existing?.emergencyCalloutFeeGbp ?? preset.emergencyCalloutFeeGbp,
    emergencyCalloutDisclosure: existing?.emergencyCalloutDisclosure ?? preset.emergencyCalloutDisclosure,
    currency: "GBP",
    services,
    postcodeRouting: {
      enabled: Boolean(postcodeEnabled),
      coreOutwardCodes,
      extendedZones: existing?.postcodeRouting.extendedZones ?? [],
      outOfAreaMessage:
        existing?.postcodeRouting.outOfAreaMessage ||
        `I'm sorry, we don't cover ${areaLabel} from that postcode at the moment. I can take your details in case we expand nearby.`,
    },
    calendar: {
      ...(existing?.calendar ?? {
        provider: "mock" as const,
        calendarId: "primary",
        travelBufferMinutes: 15,
        maxJobsPerDay: 8,
        defaultSlotMinutes: 30,
      }),
      provider: parseCalendarProvider(input.calendarProvider, existing?.calendar.provider ?? "mock"),
    },
    fsm: {
      ...(existing?.fsm ?? { provider: "none" as const }),
      provider: parseJobSoftware(input.jobSoftware, existing?.fsm.provider ?? "none"),
      webhookUrl: asTrimmed(input.jobWebhookUrl) || existing?.fsm.webhookUrl,
    },
    extras: hydrateExtras(input, existing?.extras),
    smsTemplates: existing?.smsTemplates ?? template.smsTemplates ?? defaultSmsTemplates(),
    smsRepeatGuardMinutes: existing?.smsRepeatGuardMinutes ?? template.smsRepeatGuardMinutes ?? 120,
    retention: existing?.retention ?? template.retention,
    spendCap: existing?.spendCap ?? template.spendCap,
    vipNumbers: existing?.vipNumbers,
    overrideAuthorisedNumbers: [ownerMobile],
  };

  try {
    return parseCompanyConfig(hydrated);
  } catch {
    throw new ClientValidationError(
      "Those details could not be saved. Please check the business name, owner mobile, opening hours, and services."
    );
  }
}

function parseRingFirstSeconds(raw: unknown, existing?: number): number {
  if (raw === undefined || raw === null || raw === "") return existing ?? 20;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return existing ?? 20;
  return Math.min(60, Math.max(5, n));
}

export const VALID_RING_TONES = [
  "at", "au", "be", "bg", "br", "ch", "cl", "cn", "cz", "de", "dk", "ee", "es", "fi", "fr",
  "gr", "hu", "il", "in", "it", "jp", "lt", "mx", "my", "nl", "no", "nz", "ph", "pl", "pt",
  "ru", "se", "sg", "th", "uk", "us", "us-old", "tw", "ve", "za",
];

function parseRingTone(raw: unknown, existing?: string): string {
  const value = asTrimmed(raw).toLowerCase();
  if (value && VALID_RING_TONES.includes(value)) return value;
  if (!value && raw !== undefined && raw !== null) return existing ?? "uk";
  return existing ?? "uk";
}

function parseNumberList(raw: unknown, existing?: string[]): string[] | undefined {
  if (raw === undefined || raw === null) return existing;
  const text = Array.isArray(raw) ? raw.map((v) => String(v)).join("\n") : String(raw);
  const out: string[] = [];
  for (const part of text.split(/[\n,;]+/)) {
    const n = normaliseUkPhoneToE164(part.trim());
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

function parseHandoverTimeout(raw: unknown, existing?: number): number {
  if (raw === undefined || raw === null || raw === "") return existing ?? 20;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return existing ?? 20;
  return Math.min(60, Math.max(5, n));
}

function parseOptionalInt(
  raw: unknown,
  existing: number | undefined,
  min: number,
  max: number
): number | undefined {
  if (raw === undefined || raw === null || raw === "") return existing;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return existing;
  return Math.min(max, Math.max(min, n));
}

function parseCalendarProvider(
  raw: unknown,
  fallback: CompanyConfig["calendar"]["provider"]
): CompanyConfig["calendar"]["provider"] {
  const value = asTrimmed(raw).toLowerCase();
  if (value === "google" || value === "outlook" || value === "mock") return value;
  return fallback;
}

function parseJobSoftware(
  raw: unknown,
  fallback: CompanyConfig["fsm"]["provider"]
): CompanyConfig["fsm"]["provider"] {
  const value = asTrimmed(raw).toLowerCase();
  if (
    value === "servicem8" ||
    value === "jobber" ||
    value === "tradify" ||
    value === "powerednow" ||
    value === "webhook" ||
    value === "none"
  ) {
    return value;
  }
  return fallback;
}

function hydrateExtras(input: SimpleClientInput, existing?: ClientExtras): ClientExtras {
  const questionsRaw = input.qualificationQuestions ?? existing?.qualificationQuestions;
  const questions = Array.isArray(questionsRaw)
    ? questionsRaw.map((q) => String(q).trim()).filter(Boolean)
    : asTrimmed(questionsRaw)
        .split(/\n+/)
        .map((q) => q.trim())
        .filter(Boolean);

  return {
    whatsappEnabled: asBool(input.whatsappEnabled, existing?.whatsappEnabled === true),
    whatsappSender: asTrimmed(input.whatsappSender) || existing?.whatsappSender,
    recordingEnabled: asBool(input.recordingEnabled, existing?.recordingEnabled === true),
    recordingConsentLine: asTrimmed(input.recordingConsentLine) || existing?.recordingConsentLine,
    recordingRetentionDays:
      Number(input.recordingRetentionDays ?? existing?.recordingRetentionDays ?? 90) || 90,
    multilingualEnabled: asBool(input.multilingualEnabled, existing?.multilingualEnabled === true),
    allowedLanguages: parseLanguageList(input.allowedLanguages ?? existing?.allowedLanguages),
    faqKnowledge: asTrimmed(input.faqKnowledge) || existing?.faqKnowledge,
    afterHoursModeEnabled: asBool(input.afterHoursModeEnabled, existing?.afterHoursModeEnabled === true),
    afterHoursMessage: asTrimmed(input.afterHoursMessage) || existing?.afterHoursMessage,
    holidayDates: parseHolidayDates(input.holidayDates ?? existing?.holidayDates),
    stripePaymentLinkUrl: asTrimmed(input.stripePaymentLinkUrl) || existing?.stripePaymentLinkUrl,
    missedCallTextBackEnabled: asBool(
      input.missedCallTextBackEnabled,
      existing?.missedCallTextBackEnabled !== false
    ),
    reviewRequestMessage: asTrimmed(input.reviewRequestMessage) || existing?.reviewRequestMessage,
    reviewUrl: asTrimmed(input.reviewUrl) || existing?.reviewUrl,
    jobWebhookEnabled: asBool(input.jobWebhookEnabled, existing?.jobWebhookEnabled === true),
    jobWebhookUrl: asTrimmed(input.jobWebhookUrl) || existing?.jobWebhookUrl,
    customScript: asTrimmed(input.customScript) || existing?.customScript,
    qualificationQuestions: questions,
    transferEnabled: asBool(input.transferEnabled, existing?.transferEnabled !== false),
    transferNumber: normaliseUkPhoneToE164(asTrimmed(input.transferNumber)) ?? existing?.transferNumber,
    onCallNumber:
      normaliseUkPhoneToE164(asTrimmed(input.onCallNumber)) ?? existing?.onCallNumber,
    voicemailEnabled: asBool(input.voicemailEnabled, existing?.voicemailEnabled === true),
    reminderHoursBefore: Number(input.reminderHoursBefore ?? existing?.reminderHoursBefore ?? 24) || 24,
    staffDiaries: parseStaffDiaries(input.staffDiaries, existing?.staffDiaries),
    ownerEmail: asTrimmed(input.ownerEmail) || existing?.ownerEmail,
    ringFirstEnabled:
      input.ringFirstEnabled !== undefined
        ? asBool(input.ringFirstEnabled, false)
        : existing?.ringFirstEnabled,
    callMode:
      asTrimmed(input.callMode).toLowerCase() === "ai_first"
        ? "ai_first"
        : asTrimmed(input.callMode).toLowerCase() === "overflow"
          ? "overflow"
          : existing?.callMode,
    liveCalendarWrites:
      input.liveCalendarWrites !== undefined
        ? asBool(input.liveCalendarWrites, true)
        : existing?.liveCalendarWrites,
    ringFirstNumber:
      normaliseUkPhoneToE164(asTrimmed(input.ringFirstNumber)) ??
      (input.ringFirstNumber !== undefined && !asTrimmed(input.ringFirstNumber)
        ? undefined
        : existing?.ringFirstNumber),
    ringFirstSeconds: parseRingFirstSeconds(input.ringFirstSeconds, existing?.ringFirstSeconds),
    ringTone: parseRingTone(input.ringTone, existing?.ringTone),
    humanHandoverEnabled: asBool(input.humanHandoverEnabled, existing?.humanHandoverEnabled !== false),
    handoverNumbers: parseNumberList(input.handoverNumbers, existing?.handoverNumbers),
    handoverTimeoutSeconds: parseHandoverTimeout(input.handoverTimeoutSeconds, existing?.handoverTimeoutSeconds),
    afterHoursHandover:
      asTrimmed(input.afterHoursHandover).toLowerCase() === "on_call"
        ? "on_call"
        : asTrimmed(input.afterHoursHandover).toLowerCase() === "message"
          ? "message"
          : existing?.afterHoursHandover ?? "message",
    silencePromptMs: parseOptionalInt(input.silencePromptMs, existing?.silencePromptMs, 4000, 15000),
    silenceSecondPromptMs: parseOptionalInt(input.silenceSecondPromptMs, existing?.silenceSecondPromptMs, 4000, 15000),
    silenceHangupMs: parseOptionalInt(input.silenceHangupMs, existing?.silenceHangupMs, 20000, 60000),
    speechTimeoutMs: parseOptionalInt(input.speechTimeoutMs, existing?.speechTimeoutMs, 600, 5000),
    interruptSensitivity:
      input.interruptSensitivity === "low" ||
      input.interruptSensitivity === "medium" ||
      input.interruptSensitivity === "high"
        ? input.interruptSensitivity
        : existing?.interruptSensitivity,
  };
}

export function resolveClientConfig(
  company: CompanyConfig,
  packsDir: string,
  publicBaseUrl: string
): ResolvedConfig {
  const pack = loadIndustryPack(company.industryPack, packsDir);
  const resolved = resolveConfig(company, pack);
  resolved.publicBaseUrl = publicBaseUrl.replace(/\/+$/, "");
  return resolved;
}

export function defaultPacksDir(): string {
  return path.resolve("config/packs");
}

export function parseProductTier(raw: unknown, fallback: ProductTier = "ai_receptionist"): ProductTier {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = String(raw).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (value === "text_back" || value === "missed_call_text_back" || value === "textback") {
    return "text_back";
  }
  if (value === "ai_receptionist" || value === "receptionist" || value === "ai") {
    return "ai_receptionist";
  }
  throw new ClientValidationError(
    "Please choose Missed-Call Text-Back Kit or Managed AI Receptionist."
  );
}

export function optionalDedicatedNumber(raw: unknown): string | undefined {
  const text = asTrimmed(raw);
  if (!text) return undefined;
  const normalised = normaliseUkPhoneToE164(text);
  if (!normalised) {
    throw new ClientValidationError("Please enter a valid UK Twilio number, such as 07427 135413.");
  }
  return normalised;
}
