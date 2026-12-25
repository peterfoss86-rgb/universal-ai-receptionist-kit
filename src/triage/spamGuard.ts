import { normaliseUkPhoneToE164, phonesMatch } from "../clients/phone.js";
import type { CallRecord, ClientProfile } from "../types/index.js";
import { detectSpamOrSalesCall } from "./safetyTriage.js";

export const DEFAULT_SPAM_GUARD_ENABLED = true;
export const DEFAULT_MONTHLY_FEE_GBP = 149;
export const DEFAULT_AVERAGE_JOB_VALUE_GBP = 180;

export function isSpamGuardEnabled(
  client?: Pick<ClientProfile, "spamGuardEnabled"> | null
): boolean {
  return client?.spamGuardEnabled !== false;
}

export function isSpamCategory(category: string | undefined): boolean {
  return category === "Spam" || category === "spam_blocked";
}

export function isSpamCall(record: Pick<CallRecord, "category" | "spamBlocked">): boolean {
  return Boolean(record.spamBlocked) || isSpamCategory(record.category);
}

export function normaliseSpamBlocklist(raw: unknown): string[] {
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\s,;]+/)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const normalised = normaliseUkPhoneToE164(value);
    if (!normalised || seen.has(normalised)) continue;
    seen.add(normalised);
    out.push(normalised);
  }
  return out;
}

export function isCallerBlocklisted(
  callerPhone: unknown,
  blocklist: string[] | undefined
): boolean {
  if (!blocklist || blocklist.length === 0) return false;
  return blocklist.some((blocked) => phonesMatch(callerPhone, blocked));
}

export function shouldBlockCaller(params: {
  client?: Pick<ClientProfile, "spamGuardEnabled" | "spamBlocklist"> | null;
  callerPhone: unknown;
  utterance?: string;
}): { blocked: boolean; reason?: string; source?: "blocklist" | "transcript" } {
  if (!isSpamGuardEnabled(params.client)) {
    return { blocked: false };
  }
  if (isCallerBlocklisted(params.callerPhone, params.client?.spamBlocklist)) {
    return {
      blocked: true,
      reason: "Number is on this client's spam blocklist",
      source: "blocklist",
    };
  }
  if (params.utterance) {
    const sales = detectSpamOrSalesCall(params.utterance);
    if (sales.isSpam) {
      return { blocked: true, reason: sales.reason, source: "transcript" };
    }
  }
  return { blocked: false };
}

export function clientMonthlyFeeGbp(
  client?: Pick<ClientProfile, "monthlyFeeGbp"> | null
): number {
  const fee = client?.monthlyFeeGbp;
  if (typeof fee === "number" && Number.isFinite(fee) && fee >= 0) return fee;
  return DEFAULT_MONTHLY_FEE_GBP;
}

export function clientAverageJobValueGbp(
  client?: Pick<ClientProfile, "averageJobValueGbp" | "config"> | null
): number {
  const configured = client?.averageJobValueGbp;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.round(configured);
  }
  const priced = (client?.config.services ?? [])
    .map((s) => s.fixedPriceGbp)
    .filter((p): p is number => typeof p === "number" && p > 0);
  if (priced.length > 0) {
    return Math.round(priced.reduce((sum, p) => sum + p, 0) / priced.length);
  }
  return DEFAULT_AVERAGE_JOB_VALUE_GBP;
}
