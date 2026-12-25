export type SafetySeverity = "level0_life_safety" | "level1_urgent" | "level2_routine" | "pci_blocked" | "diy_refused";

export type CallCategory =
  | "Safety Redirect"
  | "Urgent"
  | "Booked"
  | "Callback Needed"
  | "Out of Area"
  | "Spam"
  | "spam_blocked"
  | "Failover SMS";

export type CallOperatingMode =
  | "overflow"
  | "out_of_hours"
  | "direct_ai_override"
  | "failover_only";

export type PostcodeZone = "core" | "extended" | "out_of_area" | "invalid" | "not_required";

export type AngerLevel = "calm" | "frustrated" | "angry";

/** Owner-facing caller mood used for dashboard badges and ROI/priority alerts. */
export type CallerSentiment = "calm" | "urgent" | "frustrated";

export type AskedField = "postcode" | "callerName" | "address" | "service" | "slot" | null;

export interface UploadedPhotoRecord {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  note?: string;
  dataUrlPreview?: string;
}

export interface SafetyRule {
  id: string;
  name: string;
  severity: SafetySeverity;
  /** Case-insensitive regex patterns (any match triggers rule unless excluded) */
  patterns: string[];
  /** Optional secondary patterns required for symptom/escalation variant */
  escalationPatterns?: string[];
  /** Optional region-specific patterns (e.g. Northern Ireland) */
  regionalOverrides?: Array<{
    region: string;
    patterns: string[];
    emergencyNumber: string;
    script: string;
  }>;
  emergencyNumber?: string;
  escalationNumber?: string;
  /** Exact deterministic script spoken immediately to the caller */
  script: string;
  /** Optional script when escalationPatterns also match (e.g. CO symptoms -> 999) */
  escalationScript?: string;
  /** If true, blocks all booking/quoting for this call */
  blockBooking: boolean;
  /** Alert label logged for the business owner */
  alertTag: string;
}

export interface IntakeField {
  key: string;
  label: string;
  required: boolean;
  promptHint: string;
}

export interface ServiceOffering {
  id: string;
  name: string;
  durationMinutes: number;
  fixedPriceGbp?: number;
  priceNote?: string;
  urgentEligible?: boolean;
}

export interface IndustryPack {
  packId: string;
  name: string;
  description: string;
  defaultRoleTitle: string;
  defaultTeamMemberTitle: string;
  /** Whether postcode routing is expected by default for this industry */
  postcodeRequiredByDefault: boolean;
  /** Extra pronunciation hints for Twilio ConversationRelay / ElevenLabs */
  pronunciationHints: string[];
  /** Default intake fields collected on routine calls */
  intakeFields: IntakeField[];
  /** Industry-specific deterministic safety & compliance rules (run BEFORE LLM) */
  safetyRules: SafetyRule[];
  /** Urgent escalation keywords that classify as Level 1 Urgent */
  urgentKeywords: string[];
  /** Optional photo/document upload prompt used in caller SMS */
  photoUploadPrompt?: string;
  /** System prompt instructions appended for the LLM */
  llmDomainInstructions: string;
}

export interface BusinessHoursWindow {
  /** 0 = Sunday ... 6 = Saturday */
  days: number[];
  start: string; // "08:00"
  end: string;   // "18:00"
}

export interface PostcodeRoutingConfig {
  enabled: boolean;
  /** UK outward codes e.g. ["TQ1", "TQ2", "EX1"] or prefix ranges */
  coreOutwardCodes: string[];
  extendedZones: Array<{
    outwardCodes: string[];
    surchargeGbp: number;
    allowedDays?: string[]; // e.g. ["Tuesday", "Thursday"]
    disclosure: string;
  }>;
  outOfAreaMessage: string;
}

export interface SmsTemplatesConfig {
  bookingConfirmed: string;
  photoUploadInvite: string;
  callbackPromised: string;
  failoverMissedCall: string;
  ownerJobCardHeader: string;
}

export interface SpendCapConfig {
  monthlyLimitGbp: number;
  warningThresholdRatio: number; // default 0.8
  estimatedCostPerMinuteGbp: number; // e.g. 0.08
  estimatedCostPerSmsGbp: number; // e.g. 0.04
}

export interface CompanyConfig {
  companyName: string;
  /** Selected industry pack ID in config/packs/<packId>.json */
  industryPack: string;
  ownerName: string;
  /** E.164 phone number of owner/on-call mobile for overflow & warm transfer */
  ownerMobile: string;
  /** Optional fallback on-call rota numbers */
  onCallRota?: string[];
  /** Company's Twilio UK number (E.164) */
  twilioNumber: string;
  /** Public base URL for webhooks & photo upload links */
  publicBaseUrl: string;
  /** Website spoken as e.g. "torbay heating dot co dot UK" */
  websiteSpoken?: string;
  /** ElevenLabs / Twilio ConversationRelay voice config */
  voice: {
    ttsProvider: "ElevenLabs" | "Google" | "Amazon";
    voiceId: string;
    elevenLabsVoiceId?: string;
    language: string; // e.g. "en-GB"
    transcriptionProvider: "Deepgram" | "Google";
    speechModel: string; // e.g. "nova-3-general"
    pronunciationHints: string[];
  };
  /** Upfront UK GDPR + AI + recording disclosure (<6s) */
  greetingTemplate: string;
  timezone: string; // "Europe/London"
  businessHours: BusinessHoursWindow;
  overflowRingSeconds: number; // e.g. 15
  emergencyCalloutFeeGbp?: number;
  emergencyCalloutDisclosure?: string;
  currency: "GBP";
  services: ServiceOffering[];
  /** Optional overrides/additions to pack intake fields */
  extraIntakeFields?: IntakeField[];
  /** Optional extra company-specific safety rules */
  extraSafetyRules?: SafetyRule[];
  postcodeRouting: PostcodeRoutingConfig;
  calendar: {
    provider: "google" | "outlook" | "mock";
    calendarId: string;
    travelBufferMinutes: number;
    maxJobsPerDay: number;
    defaultSlotMinutes: number;
  };
  fsm: {
    provider: "servicem8" | "jobber" | "tradify" | "webhook" | "none";
    webhookUrl?: string;
    emailToEnquiryAddress?: string;
  };
  smsTemplates: SmsTemplatesConfig;
  smsRepeatGuardMinutes: number; // default 120 (2 hours)
  retention: {
    audioDays: number; // default 90
    transcriptDays: number; // default 90
    jobLogDays: number; // default 365
  };
  spendCap: SpendCapConfig;
  /** VIP caller numbers eligible for cold transfer */
  vipNumbers?: string[];
  /** Authorised mobile numbers allowed to send SMS override commands */
  overrideAuthorisedNumbers?: string[];
}

export interface ResolvedConfig extends CompanyConfig {
  pack: IndustryPack;
  mergedPronunciationHints: string[];
  mergedIntakeFields: IntakeField[];
  mergedSafetyRules: SafetyRule[];
}

export interface SafetyTriageResult {
  triggered: boolean;
  ruleId?: string;
  ruleName?: string;
  severity: SafetySeverity;
  emergencyNumber?: string;
  spokenResponse?: string;
  blockBooking: boolean;
  alertTag?: string;
  urgentTriggered?: boolean;
}

export interface PostcodeCheckResult {
  rawInput: string;
  normalisedPostcode: string | null;
  outwardCode: string | null;
  phoneticReadback: string | null;
  zone: PostcodeZone;
  surchargeGbp: number;
  allowedDays?: string[];
  message: string;
}

export interface TranscriptTurn {
  speaker: "caller" | "ai" | "system";
  text: string;
  timestamp: string;
  latencyMs?: number;
  interrupted?: boolean;
}

export interface BookingRecord {
  bookingId: string;
  provider: "google" | "outlook" | "mock";
  callerName: string;
  callerPhone: string;
  serviceName: string;
  postcode?: string;
  address?: string;
  startIso: string;
  endIso: string;
  notes?: string;
  status: "confirmed" | "rescheduled" | "cancelled";
}

export type ProductTier = "text_back" | "ai_receptionist";

export interface ClientProfile {
  id: string;
  /** Dedicated UK Twilio number in E.164, if this client has gone live on their own line */
  twilioNumber?: string;
  /** text_back = missed-call SMS kit; ai_receptionist = full live voice receptionist */
  productTier: ProductTier;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  config: CompanyConfig;
  /** E.164 numbers that should never start a booking flow for this client. */
  spamBlocklist?: string[];
  /** When false, skip blocklist and sales/robocall filtering. Defaults to true. */
  spamGuardEnabled?: boolean;
  /** Monthly receptionist fee used in the ROI card. Defaults to £149. */
  monthlyFeeGbp?: number;
  /** Fallback average job value when services have no prices. Defaults to £180. */
  averageJobValueGbp?: number;
}

export interface ClientRegistryState {
  clients: ClientProfile[];
  activeDemoClientId: string | null;
}

export interface CallRecord {
  callSid: string;
  callerPhone: string;
  callerName?: string;
  clientId?: string;
  companyName?: string;
  startedAt: string;
  endedAt?: string;
  durationSeconds: number;
  category: CallCategory;
  safetyAlerts: string[];
  postcode?: string;
  postcodeZone?: PostcodeZone;
  serviceRequested?: string;
  extractedFields: Record<string, string>;
  booked: boolean;
  bookingId?: string;
  unbookedReason?: string;
  recordingUrl?: string;
  transcript: TranscriptTurn[];
  smsSentIds: string[];
  fsmSynced: boolean;
  estimatedCostGbp: number;
  audioPurged?: boolean;
  transcriptPurged?: boolean;
  angerLevel?: AngerLevel;
  sentiment?: string;
  deescalationTriggered?: boolean;
  callerSentiment?: CallerSentiment;
  priorityEscalation?: boolean;
  ownerSummarySms?: string;
  ownerAlertDryRun?: boolean;
  spamBlocked?: boolean;
  uploadedPhotos?: UploadedPhotoRecord[];
  warmTransferStatus?: "initiated" | "accepted" | "declined" | "failed" | "dry_run";
}

export interface SmsLogEntry {
  id: string;
  to: string;
  from: string;
  body: string;
  purpose: "caller_confirmation" | "caller_photo_link" | "caller_callback" | "owner_job_card" | "owner_alert" | "failover_missed_call" | "override_reply";
  sentAt: string;
  dryRun: boolean;
  suppressedByRepeatGuard?: boolean;
}

export interface SpendStatus {
  monthKey: string;
  totalGbp: number;
  monthlyLimitGbp: number;
  ratio: number;
  warningTriggered: boolean;
  capReached: boolean;
}
