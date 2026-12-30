import type { CallRecord, CompanyConfig, ResolvedConfig } from "../types/index.js";
import { clientExtras } from "../clients/extras.js";
import { normaliseUkPhoneToE164 } from "../clients/phone.js";
import { callerAskedToSpeakToOwner } from "./orchestrator.js";

export type HandoverReason = "caller_request" | "frustrated" | "not_understood" | "emergency";

export const HANDOVER_LINE = "No problem, I'll put you through to someone now.";
export const HANDOVER_EMERGENCY_LINE =
  "I'm sorry you're dealing with that. I'll put you through to someone now. If anyone is in immediate danger, please hang up and call 999.";
export const HANDOVER_RETURN_LINE =
  "Sorry, nobody is available to take your call right now, but someone will call you back shortly. Can I take your name and the best number to reach you?";

const PERSON_REQUEST =
  /\b(?:speak|talk)\s+(?:to|with)\s+(?:a\s+|an\s+|the\s+)?(?:real\s+|actual\s+|live\s+)?(?:person|human|someone|somebody|manager|owner|member of staff|staff|advisor|adviser|operator|receptionist)\b|\b(?:real|actual|live)\s+person\b|\b(?:a\s+)?human(?:\s+being)?\s+please\b|\bput\s+me\s+through\b|\btransfer\s+me\b|\b(?:is\s+there|can\s+i\s+(?:speak|talk)\s+to)\s+(?:a\s+)?(?:manager|human|person|someone)\b|\bmanager\s+please\b/i;

const EMERGENCY =
  /\b(?:smell(?:ing)?\s+(?:of\s+)?gas|gas\s+(?:smell|leak|escape)|smell\s+gas|flood(?:ing|ed)?|burst\s+pipe|water\s+(?:is\s+)?pouring|carbon\s+monoxide)\b/i;
const NO_HEAT = /\b(?:no\s+(?:heating|heat|hot\s+water)|heating\s+(?:is\s+)?(?:not\s+working|broken|off)|boiler\s+(?:is\s+)?(?:broken|not\s+working|dead))\b/i;
const VULNERABLE =
  /\b(?:baby|babies|newborn|infant|toddler|elderly|pensioner|disabled|vulnerable|pregnant|dementia|oxygen|poorly|unwell|ill|sick|care\s+home)\b/i;

export function callerAskedForPerson(utterance: string): boolean {
  return PERSON_REQUEST.test(utterance) || callerAskedToSpeakToOwner(utterance);
}

export function isHandoverEmergency(utterance: string, priorContext = ""): boolean {
  if (EMERGENCY.test(utterance)) return true;
  if (NO_HEAT.test(utterance) && (VULNERABLE.test(utterance) || VULNERABLE.test(priorContext))) return true;
  return false;
}

export function aiDidNotUnderstand(spokenText: string): boolean {
  return /didn't (?:quite )?catch that|did not catch that|could you say that again|didn't understand/i.test(spokenText);
}

export function humanHandoverEnabled(config: CompanyConfig | ResolvedConfig): boolean {
  const extras = clientExtras(config);
  return extras.humanHandoverEnabled !== false && extras.transferEnabled !== false;
}

/** Ordered list of human numbers to try. Out of hours puts the on-call number first. */
export function handoverNumberList(
  config: CompanyConfig | ResolvedConfig,
  opts: { outOfHours?: boolean } = {}
): string[] {
  const extras = clientExtras(config);
  const raw: Array<string | undefined> = [];
  if (opts.outOfHours && extras.onCallNumber) raw.push(extras.onCallNumber);
  for (const n of extras.handoverNumbers ?? []) raw.push(n);
  raw.push(extras.transferNumber, extras.onCallNumber, config.ownerMobile);
  const out: string[] = [];
  for (const candidate of raw) {
    const n = candidate ? normaliseUkPhoneToE164(candidate) : null;
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

export function handoverTimeoutSeconds(config: CompanyConfig | ResolvedConfig): number {
  const n = clientExtras(config).handoverTimeoutSeconds;
  return typeof n === "number" && n >= 5 ? Math.min(60, n) : 20;
}

export function buildHandoverSummary(record: CallRecord): string {
  const name = record.callerName?.trim() || "an unknown caller";
  const issue =
    record.extractedFields?.issue?.trim() ||
    record.serviceRequested?.trim() ||
    record.transcript
      .filter((t) => t.speaker === "caller")
      .slice(-2)
      .map((t) => t.text)
      .join(" ")
      .slice(0, 160) ||
    "no details given yet";
  const postcode = record.postcode ? ` Postcode ${record.postcode.split("").join(" ")}.` : "";
  return `Call from ${name}. Issue: ${issue}.${postcode}`;
}

/** Caller turn that carries no usable meaning (noise, mumbling, filler sounds only). */
export function isUnintelligibleUtterance(utterance: string): boolean {
  const text = utterance.toLowerCase().replace(/[^a-z\s']/g, " ").trim();
  if (!text) return true;
  const words = text.split(/\s+/);
  return words.every((w) => /^(?:u+h+|u+m+|h+m+|m+h+m*|e+r+m*|a+h+|o+h|huh|mm+|erm|eh)$/.test(w));
}
