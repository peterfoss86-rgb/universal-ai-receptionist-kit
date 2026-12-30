import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { CompanyConfig, IndustryPack, ResolvedConfig } from "../types/index.js";

const SafetyRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  severity: z.enum(["level0_life_safety", "level1_urgent", "level2_routine", "pci_blocked", "diy_refused"]),
  patterns: z.array(z.string().min(1)).min(1),
  escalationPatterns: z.array(z.string()).optional(),
  regionalOverrides: z
    .array(
      z.object({
        region: z.string(),
        patterns: z.array(z.string()),
        emergencyNumber: z.string(),
        script: z.string(),
      })
    )
    .optional(),
  emergencyNumber: z.string().optional(),
  escalationNumber: z.string().optional(),
  script: z.string().min(1),
  escalationScript: z.string().optional(),
  blockBooking: z.boolean(),
  alertTag: z.string().min(1),
});

const IndustryPackSchema = z.object({
  packId: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  defaultRoleTitle: z.string(),
  defaultTeamMemberTitle: z.string(),
  postcodeRequiredByDefault: z.boolean(),
  pronunciationHints: z.array(z.string()),
  intakeFields: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      required: z.boolean(),
      promptHint: z.string(),
    })
  ),
  safetyRules: z.array(SafetyRuleSchema),
  urgentKeywords: z.array(z.string()),
  photoUploadPrompt: z.string().optional(),
  llmDomainInstructions: z.string(),
});

const CompanyConfigSchema = z.object({
  companyName: z.string().min(1),
  industryPack: z.string().min(1),
  ownerName: z.string().min(1),
  ownerMobile: z.string().min(5),
  onCallRota: z.array(z.string()).optional(),
  twilioNumber: z.string().min(5),
  publicBaseUrl: z.string().url(),
  websiteSpoken: z.string().optional(),
  voice: z.object({
    ttsProvider: z.enum(["ElevenLabs", "Google", "Amazon"]),
    voiceId: z.string().min(1),
    elevenLabsVoiceId: z.string().min(1).optional(),
    language: z.string().min(2),
    transcriptionProvider: z.enum(["Deepgram", "Google"]),
    speechModel: z.string().min(1),
    pronunciationHints: z.array(z.string()),
  }),
  greetingTemplate: z.string().min(1),
  timezone: z.string().default("Europe/London"),
  businessHours: z.object({
    days: z.array(z.number().int().min(0).max(6)),
    start: z.string().regex(/^\d{2}:\d{2}$/),
    end: z.string().regex(/^\d{2}:\d{2}$/),
    windows: z
      .array(
        z.object({
          day: z.number().int().min(0).max(6),
          start: z.string().regex(/^\d{2}:\d{2}$/),
          end: z.string().regex(/^\d{2}:\d{2}$/),
          closed: z.boolean().optional(),
        })
      )
      .optional(),
  }),
  overflowRingSeconds: z.number().int().min(5).max(45).default(15),
  emergencyCalloutFeeGbp: z.number().nonnegative().optional(),
  emergencyCalloutDisclosure: z.string().optional(),
  currency: z.literal("GBP"),
  services: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      durationMinutes: z.number().int().positive(),
      fixedPriceGbp: z.number().nonnegative().optional(),
      priceNote: z.string().optional(),
      urgentEligible: z.boolean().optional(),
    })
  ),
  extraIntakeFields: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        required: z.boolean(),
        promptHint: z.string(),
      })
    )
    .optional(),
  extraSafetyRules: z.array(SafetyRuleSchema).optional(),
  postcodeRouting: z.object({
    enabled: z.boolean(),
    coreOutwardCodes: z.array(z.string()),
    extendedZones: z.array(
      z.object({
        outwardCodes: z.array(z.string()),
        surchargeGbp: z.number().nonnegative(),
        allowedDays: z.array(z.string()).optional(),
        disclosure: z.string(),
      })
    ),
    outOfAreaMessage: z.string(),
  }),
  calendar: z.object({
    provider: z.enum(["google", "outlook", "mock"]),
    calendarId: z.string(),
    travelBufferMinutes: z.number().int().nonnegative(),
    maxJobsPerDay: z.number().int().positive(),
    defaultSlotMinutes: z.number().int().positive(),
  }),
  fsm: z.object({
    provider: z.enum(["servicem8", "jobber", "tradify", "powerednow", "webhook", "none"]),
    webhookUrl: z.string().optional(),
    emailToEnquiryAddress: z.string().optional(),
  }),
  extras: z
    .object({
      whatsappEnabled: z.boolean().optional(),
      whatsappSender: z.string().optional(),
      recordingEnabled: z.boolean().optional(),
      recordingConsentLine: z.string().optional(),
      recordingRetentionDays: z.number().int().positive().optional(),
      multilingualEnabled: z.boolean().optional(),
      allowedLanguages: z
        .array(z.enum(["en-GB", "cy-GB", "pl-PL", "ro-RO", "es-ES", "pa-IN", "ur-IN", "fr-FR"]))
        .optional(),
      faqKnowledge: z.string().optional(),
      afterHoursModeEnabled: z.boolean().optional(),
      afterHoursMessage: z.string().optional(),
      holidayDates: z.array(z.string()).optional(),
      stripePaymentLinkUrl: z.string().optional(),
      missedCallTextBackEnabled: z.boolean().optional(),
      reviewRequestMessage: z.string().optional(),
      jobWebhookEnabled: z.boolean().optional(),
      jobWebhookUrl: z.string().optional(),
      customScript: z.string().optional(),
      qualificationQuestions: z.array(z.string()).optional(),
      transferEnabled: z.boolean().optional(),
      transferNumber: z.string().optional(),
      onCallNumber: z.string().optional(),
      voicemailEnabled: z.boolean().optional(),
      reminderHoursBefore: z.number().int().positive().optional(),
      reviewUrl: z.string().optional(),
      staffDiaries: z
        .array(
          z.object({
            name: z.string(),
            calendarId: z.string().optional(),
            transferNumber: z.string().optional(),
          })
        )
        .optional(),
      ownerEmail: z.string().optional(),
      ringFirstEnabled: z.boolean().optional(),
      callMode: z.enum(["ai_first", "overflow"]).optional(),
      liveCalendarWrites: z.boolean().optional(),
      ringFirstNumber: z.string().optional(),
      ringFirstSeconds: z.number().int().min(5).max(60).optional(),
      ringTone: z.string().optional(),
      humanHandoverEnabled: z.boolean().optional(),
      handoverNumbers: z.array(z.string()).optional(),
      handoverTimeoutSeconds: z.number().int().min(5).max(60).optional(),
      afterHoursHandover: z.enum(["on_call", "message"]).optional(),
      silencePromptMs: z.number().int().min(4000).max(20000).optional(),
      silenceSecondPromptMs: z.number().int().min(4000).max(15000).optional(),
      silenceHangupMs: z.number().int().min(20000).max(60000).optional(),
      speechTimeoutMs: z.number().int().min(600).max(5000).optional(),
      interruptSensitivity: z.enum(["low", "medium", "high"]).optional(),
    })
    .optional(),
  smsTemplates: z.object({
    bookingConfirmed: z.string(),
    photoUploadInvite: z.string(),
    callbackPromised: z.string(),
    failoverMissedCall: z.string(),
    ownerJobCardHeader: z.string(),
  }),
  smsRepeatGuardMinutes: z.number().int().nonnegative().default(120),
  retention: z.object({
    audioDays: z.number().int().positive().default(90),
    transcriptDays: z.number().int().positive().default(90),
    jobLogDays: z.number().int().positive().default(365),
  }),
  spendCap: z.object({
    monthlyLimitGbp: z.number().positive(),
    warningThresholdRatio: z.number().min(0.1).max(0.99).default(0.8),
    estimatedCostPerMinuteGbp: z.number().positive().default(0.08),
    estimatedCostPerSmsGbp: z.number().positive().default(0.04),
  }),
  vipNumbers: z.array(z.string()).optional(),
  overrideAuthorisedNumbers: z.array(z.string()).optional(),
});

export function parseCompanyConfig(raw: unknown): CompanyConfig {
  return CompanyConfigSchema.parse(raw);
}

export function toCompanyConfig(resolved: ResolvedConfig): CompanyConfig {
  const {
    pack: _pack,
    mergedPronunciationHints: _hints,
    mergedIntakeFields: _intake,
    mergedSafetyRules: _rules,
    ...company
  } = resolved;
  return company;
}

export function loadIndustryPack(packId: string, packsDir: string): IndustryPack {
  const packPath = path.join(packsDir, `${packId}.json`);
  if (!fs.existsSync(packPath)) {
    throw new Error(`Industry pack not found: ${packPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(packPath, "utf8"));
  return IndustryPackSchema.parse(raw);
}

export function resolveConfig(
  companyConfig: CompanyConfig,
  pack: IndustryPack
): ResolvedConfig {
  const parsedCompany = CompanyConfigSchema.parse(companyConfig);
  const parsedPack = IndustryPackSchema.parse(pack);

  const mergedPronunciationHints = Array.from(
    new Set([
      parsedCompany.companyName,
      ...(parsedCompany.websiteSpoken ? [parsedCompany.websiteSpoken] : []),
      ...parsedPack.pronunciationHints,
      ...parsedCompany.voice.pronunciationHints,
    ])
  );

  const mergedIntakeFields = [
    ...parsedPack.intakeFields,
    ...(parsedCompany.extraIntakeFields ?? []),
  ];

  const mergedSafetyRules = [
    ...parsedPack.safetyRules,
    ...(parsedCompany.extraSafetyRules ?? []),
  ];

  return {
    ...parsedCompany,
    pack: parsedPack,
    mergedPronunciationHints,
    mergedIntakeFields,
    mergedSafetyRules,
  };
}

export function loadConfigFromDisk(
  configPath: string,
  packsDir?: string
): ResolvedConfig {
  const resolvedConfigPath = path.resolve(configPath);
  const rawCompany = JSON.parse(fs.readFileSync(resolvedConfigPath, "utf8"));
  const parsedCompany = CompanyConfigSchema.parse(rawCompany);
  const effectivePacksDir =
    packsDir ?? path.join(path.dirname(resolvedConfigPath), "packs");
  const pack = loadIndustryPack(parsedCompany.industryPack, effectivePacksDir);
  const resolved = resolveConfig(parsedCompany, pack);
  // Render injects RENDER_EXTERNAL_URL (https://<service>.onrender.com) on every web service.
  // PUBLIC_BASE_URL takes priority when set explicitly.
  const envBaseUrl = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || "").trim();
  if (envBaseUrl) {
    resolved.publicBaseUrl = envBaseUrl.replace(/\/+$/, "");
  }
  return resolved;
}

export function renderTemplate(
  template: string,
  vars: Record<string, string | number | undefined>
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const val = vars[key];
    return val === undefined ? "" : String(val);
  });
}
