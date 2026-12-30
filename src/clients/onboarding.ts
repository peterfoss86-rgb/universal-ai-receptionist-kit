import crypto from "node:crypto";
import type {
  BusinessHoursWindow,
  ClientProfile,
  CompanyConfig,
  ProductTier,
  ServiceOffering,
  WizardProgress,
} from "../types/index.js";
import { hydrateCompanyConfig, parseOpeningHours, parseServices, resolvePreset } from "./hydrate.js";
import { friendlyUkPhoneError, normaliseUkPhoneToE164 } from "./phone.js";
import { defaultPreset, findPreset, TRADE_PRESETS } from "./presets.js";
import { tryParseOpeningHours } from "./hours.js";
import { buildForwardingGuide, emptyForwardingGuide, type ForwardingGuide } from "../dashboard/goLive.js";

export const PLACEHOLDER_OWNER_MOBILE = "07700900000";
export const DEFAULT_RING_FIRST_SECONDS = 20;
export const DEFAULT_INVITE_HOURS = 7 * 24;

export interface MissingField {
  field: string;
  question: string;
}

export interface OnboardingInput {
  clientId?: unknown;
  companyName?: unknown;
  industry?: unknown;
  preset?: unknown;
  ownerName?: unknown;
  ownerPhone?: unknown;
  ownerMobile?: unknown;
  transferNumber?: unknown;
  ownerEmail?: unknown;
  openingHours?: unknown;
  greeting?: unknown;
  services?: unknown;
  ringFirstSeconds?: unknown;
  ringFirstEnabled?: unknown;
  twilioNumber?: unknown;
  productTier?: unknown;
}

export interface OnboardingCompletePayload {
  forwarding: ForwardingGuide;
  setupLinkUrl: string;
  testCall: {
    number: string;
    displayNumber: string;
    instructions: string;
  };
}

function asTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

export function clientIsLive(client: Pick<ClientProfile, "onboardingStatus"> | undefined): boolean {
  if (!client) return false;
  return client.onboardingStatus !== "draft";
}

export function greetingIncludesCompanyName(greeting: string, companyName: string): boolean {
  const text = greeting.trim().toLowerCase();
  const name = companyName.trim().toLowerCase();
  if (!text || !name) return false;
  return text.includes("{{companyname}}") || text.includes(name);
}

export function defaultGreetingFor(companyName: string, presetId?: string): string {
  const preset = findPreset(presetId) ?? defaultPreset();
  return preset.greeting.replace(/\{\{companyName\}\}/g, companyName || "the business");
}

export function parseRingFirstSeconds(raw: unknown, fallback = DEFAULT_RING_FIRST_SECONDS): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(60, Math.max(5, n));
}

export function mergeWizardProgress(
  existing: WizardProgress | undefined,
  input: OnboardingInput
): WizardProgress {
  const next: WizardProgress = { ...(existing ?? {}) };
  const companyName = asTrimmed(input.companyName);
  if (companyName) next.companyName = companyName;
  const preset = asTrimmed(input.preset) || asTrimmed(input.industry);
  if (preset) next.preset = preset;
  const ownerName = asTrimmed(input.ownerName);
  if (ownerName) next.ownerName = ownerName;
  const ownerMobile = asTrimmed(input.ownerMobile ?? input.ownerPhone);
  if (ownerMobile) next.ownerMobile = ownerMobile;
  const transferNumber = asTrimmed(input.transferNumber);
  if (transferNumber) next.transferNumber = transferNumber;
  if (input.ownerEmail !== undefined) next.ownerEmail = asTrimmed(input.ownerEmail);
  if (input.openingHours !== undefined && input.openingHours !== "") {
    next.openingHours = input.openingHours as WizardProgress["openingHours"];
  }
  const greeting = asTrimmed(input.greeting);
  if (greeting) next.greeting = greeting;
  if (Array.isArray(input.services)) {
    next.services = input.services as WizardProgress["services"];
  }
  if (input.ringFirstSeconds !== undefined && input.ringFirstSeconds !== "") {
    next.ringFirstSeconds = parseRingFirstSeconds(input.ringFirstSeconds, next.ringFirstSeconds ?? DEFAULT_RING_FIRST_SECONDS);
  }
  if (input.ringFirstEnabled !== undefined && input.ringFirstEnabled !== "") {
    const raw = String(input.ringFirstEnabled).trim().toLowerCase();
    next.ringFirstEnabled = input.ringFirstEnabled === true || raw === "true" || raw === "1" || raw === "yes" || raw === "on";
    if (input.ringFirstEnabled === false || raw === "false" || raw === "0" || raw === "no" || raw === "off") {
      next.ringFirstEnabled = false;
    }
  }
  if (input.twilioNumber !== undefined) next.twilioNumber = asTrimmed(input.twilioNumber);
  const tier = asTrimmed(input.productTier);
  if (tier) next.productTier = tier as ProductTier;
  return next;
}

export function collectMissingFields(progress: WizardProgress): MissingField[] {
  const missing: MissingField[] = [];
  const companyName = asTrimmed(progress.companyName);
  if (!companyName) {
    missing.push({ field: "companyName", question: "What is the business name?" });
  }
  if (!asTrimmed(progress.preset)) {
    missing.push({
      field: "preset",
      question: "What type of business is it? For example a salon, garage, clinic, restaurant, or local shop.",
    });
  } else if (!findPreset(progress.preset)) {
    missing.push({
      field: "preset",
      question: "That business type is not recognised. Please choose a type such as a salon, garage, clinic, restaurant, or local shop.",
    });
  }
  if (progress.openingHours !== undefined && progress.openingHours !== "") {
    const parsedHours = tryParseOpeningHours(progress.openingHours);
    if (!parsedHours.ok) {
      missing.push({
        field: "openingHours",
        question: "Those opening hours could not be read. Try something like Mon-Fri 08:00-18:00, Sat 09:00-13:00.",
      });
    }
  }
  const ownerProblem = friendlyUkPhoneError(progress.ownerMobile, "owner's mobile number");
  if (ownerProblem) {
    missing.push({
      field: "ownerMobile",
      question: ownerProblem.includes("does not look right")
        ? ownerProblem
        : "What is the owner's UK mobile number? For example 07700 900123.",
    });
  }
  if (asTrimmed(progress.transferNumber)) {
    const transferProblem = friendlyUkPhoneError(progress.transferNumber, "transfer number");
    if (transferProblem) {
      missing.push({ field: "transferNumber", question: transferProblem });
    }
  }
  const greeting = asTrimmed(progress.greeting) || (companyName ? defaultGreetingFor(companyName, progress.preset) : "");
  if (companyName && greeting && !greetingIncludesCompanyName(greeting, companyName)) {
    missing.push({
      field: "greeting",
      question: `Please include the company name "${companyName}" in the greeting.`,
    });
  }
  return missing;
}

export function progressFromClient(client: ClientProfile): WizardProgress {
  const extras = client.config.extras ?? {};
  return {
    companyName: client.wizardProgress?.companyName || client.config.companyName,
    preset: client.wizardProgress?.preset,
    ownerName: client.wizardProgress?.ownerName || client.config.ownerName,
    ownerMobile:
      client.wizardProgress?.ownerMobile ||
      (client.config.ownerMobile === "+447700900000" || client.config.ownerMobile === PLACEHOLDER_OWNER_MOBILE
        ? ""
        : client.config.ownerMobile),
    transferNumber: client.wizardProgress?.transferNumber || extras.transferNumber,
    ownerEmail: client.wizardProgress?.ownerEmail || extras.ownerEmail,
    openingHours: client.wizardProgress?.openingHours || client.config.businessHours,
    greeting: client.wizardProgress?.greeting || client.config.greetingTemplate,
    services: client.wizardProgress?.services || client.config.services,
    ringFirstSeconds:
      client.wizardProgress?.ringFirstSeconds ?? extras.ringFirstSeconds ?? DEFAULT_RING_FIRST_SECONDS,
    ringFirstEnabled: client.wizardProgress?.ringFirstEnabled ?? extras.ringFirstEnabled,
    twilioNumber: client.wizardProgress?.twilioNumber || client.twilioNumber,
    productTier: client.wizardProgress?.productTier || client.productTier,
    ...client.wizardProgress,
  };
}

export function hydrateDraftConfig(params: {
  progress: WizardProgress;
  template: CompanyConfig;
  existing?: CompanyConfig;
  sharedTwilioNumber: string;
}): CompanyConfig {
  const preset =
    findPreset(params.progress.preset) ??
    findPreset(params.existing?.industryPack) ??
    defaultPreset();
  const companyName = asTrimmed(params.progress.companyName) || "New client";
  const ownerMobile =
    normaliseUkPhoneToE164(params.progress.ownerMobile) ??
    params.existing?.ownerMobile ??
    PLACEHOLDER_OWNER_MOBILE;
  const greeting =
    asTrimmed(params.progress.greeting) || defaultGreetingFor(companyName, preset.id);
  const transfer =
    normaliseUkPhoneToE164(params.progress.transferNumber) ??
    normaliseUkPhoneToE164(params.progress.ownerMobile) ??
    params.existing?.extras?.transferNumber;
  const ringFirstSeconds = parseRingFirstSeconds(
    params.progress.ringFirstSeconds,
    params.existing?.extras?.ringFirstSeconds ?? DEFAULT_RING_FIRST_SECONDS
  );

  return hydrateCompanyConfig({
    input: {
      companyName,
      preset: preset.id,
      industry: preset.id,
      ownerName: asTrimmed(params.progress.ownerName) || params.existing?.ownerName || "the owner",
      ownerPhone: ownerMobile,
      ownerMobile,
      openingHours:
        params.progress.openingHours !== undefined && tryParseOpeningHours(params.progress.openingHours).ok
          ? params.progress.openingHours
          : params.existing?.businessHours ?? preset.openingHours,
      greeting,
      services: params.progress.services ?? params.existing?.services ?? preset.services,
      transferNumber: transfer,
      transferEnabled: true,
      ownerEmail: params.progress.ownerEmail,
      ...(params.progress.ringFirstEnabled !== undefined
        ? { ringFirstEnabled: params.progress.ringFirstEnabled }
        : {}),
      ringFirstSeconds,
      ringFirstNumber: transfer,
    },
    template: params.template,
    existing: params.existing,
    sharedTwilioNumber: params.sharedTwilioNumber,
  });
}

export function newInviteToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function newSetupToken(): string {
  return crypto.randomBytes(12).toString("hex");
}

export function inviteExpiryIso(now: Date, hours = DEFAULT_INVITE_HOURS): string {
  return new Date(now.getTime() + hours * 3_600_000).toISOString();
}

export function inviteIsActive(
  invite: { expiresAt: string; revokedAt?: string },
  now = new Date()
): boolean {
  if (invite.revokedAt) return false;
  return Date.parse(invite.expiresAt) > now.getTime();
}

export function publicSelfSetupClient(client: ClientProfile): Record<string, unknown> {
  const progress = progressFromClient(client);
  return {
    id: client.id,
    companyName: progress.companyName || "",
    preset: progress.preset || "",
    ownerName: progress.ownerName || "",
    ownerMobile: progress.ownerMobile || "",
    transferNumber: progress.transferNumber || "",
    ownerEmail: progress.ownerEmail || "",
    openingHours: progress.openingHours || defaultPreset().openingHours,
    greeting: progress.greeting || "",
    services: progress.services || [],
    ringFirstSeconds: progress.ringFirstSeconds ?? DEFAULT_RING_FIRST_SECONDS,
    ringFirstEnabled: progress.ringFirstEnabled ?? client.config.extras?.ringFirstEnabled ?? null,
    reviewStatus: client.reviewStatus ?? null,
    onboardingStatus: client.onboardingStatus ?? "draft",
    calendarProvider: client.config.calendar.provider,
  };
}

export function forwardingForClient(params: {
  client: ClientProfile;
  demoNumber: string;
  activeDemoClientId?: string | null;
  seconds?: number;
}): ForwardingGuide {
  const seconds =
    params.seconds ??
    params.client.config.extras?.ringFirstSeconds ??
    params.client.wizardProgress?.ringFirstSeconds ??
    DEFAULT_RING_FIRST_SECONDS;
  if (params.client.twilioNumber) {
    return { ...buildForwardingGuide(params.client.twilioNumber, seconds), needsOwnNumber: false };
  }
  if (params.activeDemoClientId && params.client.id === params.activeDemoClientId) {
    return { ...buildForwardingGuide(params.demoNumber, seconds), needsOwnNumber: false };
  }
  return emptyForwardingGuide(seconds);
}

export function buildOnboardingCompletePayload(params: {
  client: ClientProfile;
  origin: string;
  demoNumber: string;
  demoDisplay: string;
  activeDemoClientId?: string | null;
}): OnboardingCompletePayload & { needsOwnNumber: boolean } {
  const forwarding = forwardingForClient({
    client: params.client,
    demoNumber: params.demoNumber,
    activeDemoClientId: params.activeDemoClientId,
  });
  const number = forwarding.twilioNumber || params.demoNumber;
  const token = params.client.goLive?.setupToken || "";
  const setupLinkUrl = token ? `${params.origin.replace(/\/+$/, "")}/setup/${token}` : "";
  const testNumber = clientIsLive(params.client) && !forwarding.needsOwnNumber
    ? number
    : params.demoNumber;
  const display = clientIsLive(params.client) && !forwarding.needsOwnNumber
    ? forwarding.displayNumber || number
    : params.demoDisplay;
  const instructions = forwarding.needsOwnNumber
    ? `This client needs its own UK Twilio number before forwarding codes can be shown. Meanwhile, tap Test Live on Demo Number, then call ${params.demoDisplay} to hear ${params.client.config.companyName}.`
    : clientIsLive(params.client)
      ? `Call ${display} to check the receptionist answers as ${params.client.config.companyName}.`
      : `This client is not live yet. Tap Test Live on Demo Number, then call ${params.demoDisplay} to hear ${params.client.config.companyName}. After you tap Go live, forwarded calls can use ${number}.`;
  return {
    forwarding,
    needsOwnNumber: forwarding.needsOwnNumber === true,
    setupLinkUrl,
    testCall: {
      number: testNumber,
      displayNumber: display,
      instructions,
    },
  };
}

export function presetChoices() {
  return TRADE_PRESETS.map((preset) => ({
    id: preset.id,
    label: preset.label,
    industryPack: preset.industryPack,
    openingHours: preset.openingHours,
    greeting: preset.greeting,
    services: preset.services,
  }));
}

export function hoursFromProgress(
  raw: WizardProgress["openingHours"],
  fallback: BusinessHoursWindow
): BusinessHoursWindow {
  return parseOpeningHours(raw, fallback);
}

export function servicesFromProgress(
  raw: WizardProgress["services"],
  fallback: ServiceOffering[]
): ServiceOffering[] {
  return parseServices(raw, fallback);
}

export function resolveOnboardingPreset(progress: WizardProgress) {
  return resolvePreset({ preset: progress.preset, industry: progress.preset });
}
