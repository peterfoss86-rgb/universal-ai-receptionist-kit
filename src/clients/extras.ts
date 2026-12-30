import type { ClientExtras, CompanyConfig, ResolvedConfig, SupportedLanguageCode } from "../types/index.js";
import { normaliseUkPhoneToE164 } from "./phone.js";

export const DEFAULT_RECORDING_CONSENT =
  "This call is recorded so we can confirm your booking and improve our service. If you would rather not be recorded, please say so and we will continue without a recording.";

export const DEFAULT_AFTER_HOURS_MESSAGE =
  "Thanks for calling. We are closed just now, but I can still take a message, book the next available slot, or arrange a callback.";

export const DEFAULT_REVIEW_MESSAGE =
  "{{companyName}}: Thanks for choosing us. If you have a moment, a short review would really help: {{reviewUrl}}";

export const ALL_LANGUAGE_CODES: SupportedLanguageCode[] = [
  "en-GB",
  "cy-GB",
  "pl-PL",
  "ro-RO",
  "es-ES",
  "pa-IN",
  "ur-IN",
  "fr-FR",
];

export function clientExtras(config: CompanyConfig | ResolvedConfig): ClientExtras {
  return config.extras ?? {};
}

export function recordingEnabled(config: CompanyConfig | ResolvedConfig): boolean {
  return clientExtras(config).recordingEnabled === true;
}

export interface ConversationPatience {
  silencePromptMs: number;
  silenceSecondPromptMs: number;
  silenceHangupMs: number;
  speechTimeoutMs: number;
  interruptSensitivity: "low" | "medium" | "high";
  interruptible: "speech";
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Per-client call patience. Defaults favour not cutting callers off. */
export function conversationPatience(config: CompanyConfig | ResolvedConfig): ConversationPatience {
  const extras = clientExtras(config);
  const sensitivity = extras.interruptSensitivity;
  return {
    silencePromptMs: clamp(extras.silencePromptMs, 10000, 4000, 20000),
    silenceSecondPromptMs: clamp(extras.silenceSecondPromptMs, 8000, 4000, 15000),
    silenceHangupMs: clamp(extras.silenceHangupMs, 30000, 20000, 60000),
    speechTimeoutMs: clamp(extras.speechTimeoutMs, 5000, 600, 5000),
    interruptSensitivity:
      sensitivity === "medium" || sensitivity === "high" || sensitivity === "low" ? sensitivity : "low",
    interruptible: "speech",
  };
}

/** Explicit ring-first off or callMode ai_first skips the legacy owner overflow ring. */
export function skipOwnerOverflowRing(config: CompanyConfig | ResolvedConfig): boolean {
  const extras = clientExtras(config);
  return extras.ringFirstEnabled === false || extras.callMode === "ai_first";
}

export function liveCalendarWritesEnabled(
  config: CompanyConfig | ResolvedConfig,
  calendarConnected: boolean
): boolean {
  if (!calendarConnected) return false;
  return clientExtras(config).liveCalendarWrites !== false;
}

export function recordingRetentionDays(config: CompanyConfig | ResolvedConfig): number {
  const days = clientExtras(config).recordingRetentionDays;
  return typeof days === "number" && days > 0 ? days : config.retention.audioDays || 90;
}

export function missedCallTextBackEnabled(config: CompanyConfig | ResolvedConfig): boolean {
  return clientExtras(config).missedCallTextBackEnabled !== false;
}

export function parseLanguageList(raw: unknown): SupportedLanguageCode[] {
  const text = Array.isArray(raw) ? raw.map((v) => String(v)).join(",") : String(raw ?? "");
  const allowed = new Set(ALL_LANGUAGE_CODES);
  const parsed = text
    .split(/[,|\s]+/)
    .map((part) => part.trim())
    .filter((part): part is SupportedLanguageCode => allowed.has(part as SupportedLanguageCode));
  return parsed.length > 0 ? Array.from(new Set(["en-GB", ...parsed])) : ["en-GB"];
}

export function parseHolidayDates(raw: unknown): string[] {
  const text = Array.isArray(raw) ? raw.map((v) => String(v)).join("\n") : String(raw ?? "");
  return Array.from(
    new Set(
      text
        .split(/[\n,]+/)
        .map((part) => part.trim())
        .filter((part) => /^20\d{2}-\d{2}-\d{2}$/.test(part))
    )
  );
}

export function asBool(raw: unknown, fallback = false): boolean {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "boolean") return raw;
  const value = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

export function asTrimmed(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : raw == null ? "" : String(raw).trim();
}

/** True when the caller objects to the call being recorded. */
export function callerDeclinedRecording(utterance: string): boolean {
  const text = utterance.toLowerCase().replace(/[\u2019']/g, "");
  if (!/record/.test(text)) return false;
  return (
    /\b(dont|do not|rather not|would rather not|prefer not|dont want|do not want|not comfortable|stop|please stop|no)\b[^.?!]{0,40}\brecord/.test(
      text
    ) ||
    /\brecord\w*\b[^.?!]{0,20}\b(off|stopped)\b/.test(text) ||
    /\bwithout (a |being )?record/.test(text) ||
    /\bnot (to )?be recorded\b/.test(text)
  );
}

/** Local calendar date (YYYY-MM-DD) in the business timezone. */
export function localDateYmd(config: CompanyConfig | ResolvedConfig, now = new Date()): string {
  const tz = (config as ResolvedConfig).timezone || "Europe/London";
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export function isHolidayDate(config: CompanyConfig | ResolvedConfig, now = new Date()): boolean {
  const dates = clientExtras(config).holidayDates ?? [];
  if (dates.length === 0) return false;
  return dates.includes(localDateYmd(config, now));
}

/**
 * Per-client transfer target: transfer number, then on-call number, else the owner mobile.
 * Returns undefined when transfers are switched off for this client.
 */
export function transferTargetNumber(config: CompanyConfig | ResolvedConfig): string | undefined {
  const extras = clientExtras(config);
  if (extras.transferEnabled === false) return undefined;
  const candidate = extras.transferNumber?.trim() || extras.onCallNumber?.trim();
  const normalised = candidate ? normaliseUkPhoneToE164(candidate) : null;
  return normalised ?? config.ownerMobile;
}

export const DEFAULT_RING_FIRST_SECONDS = 20;

/** Number to ring first when "ring the business first" is on, else undefined. */
export function ringFirstTarget(
  config: CompanyConfig | ResolvedConfig
): { number: string; seconds: number } | undefined {
  const extras = clientExtras(config);
  if (extras.ringFirstEnabled !== true) return undefined;
  const number =
    normaliseUkPhoneToE164(extras.ringFirstNumber) ??
    normaliseUkPhoneToE164(extras.transferNumber) ??
    config.ownerMobile;
  if (!number) return undefined;
  const seconds =
    typeof extras.ringFirstSeconds === "number" && extras.ringFirstSeconds >= 5
      ? Math.min(60, extras.ringFirstSeconds)
      : DEFAULT_RING_FIRST_SECONDS;
  return { number, seconds };
}

/** Ringtone callers hear while a Dial rings out. Per-client, default UK. */
export function ringToneFor(config: CompanyConfig | ResolvedConfig): string {
  const value = clientExtras(config).ringTone?.trim().toLowerCase();
  return value && /^[a-z]{2}(-old)?$/.test(value) ? value : "uk";
}
