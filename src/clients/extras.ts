import type { ClientExtras, CompanyConfig, ResolvedConfig, SupportedLanguageCode } from "../types/index.js";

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
