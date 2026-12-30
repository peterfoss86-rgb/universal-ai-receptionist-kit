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

export interface BusinessHoursDayWindow {
  /** 0 = Sunday ... 6 = Saturday */
  day: number;
  start: string;
  end: string;
  closed?: boolean;
}

export interface BusinessHoursWindow {
  /** 0 = Sunday ... 6 = Saturday */
  days: number[];
  start: string; // "08:00"
  end: string;   // "18:00"
  /** Optional per-day hours. When set, runtime uses these instead of the single start/end. */
  windows?: BusinessHoursDayWindow[];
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
    provider: "servicem8" | "jobber" | "tradify" | "powerednow" | "webhook" | "none";
    webhookUrl?: string;
    emailToEnquiryAddress?: string;
  };
  /**
   * Optional per-client extras. Every integration stays off until the owner
   * turns it on in the dashboard. Secrets never live on this object.
   */
  extras?: ClientExtras;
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
  /** Remote Google / Outlook event id when a live calendar write succeeded. */
  externalEventId?: string;
  staffName?: string;
}

export type SupportedLanguageCode =
  | "en-GB"
  | "cy-GB"
  | "pl-PL"
  | "ro-RO"
  | "es-ES"
  | "pa-IN"
  | "ur-IN"
  | "fr-FR";

export interface ClientExtras {
  whatsappEnabled?: boolean;
  whatsappSender?: string;
  recordingEnabled?: boolean;
  recordingConsentLine?: string;
  recordingRetentionDays?: number;
  multilingualEnabled?: boolean;
  allowedLanguages?: SupportedLanguageCode[];
  faqKnowledge?: string;
  afterHoursModeEnabled?: boolean;
  afterHoursMessage?: string;
  holidayDates?: string[];
  stripePaymentLinkUrl?: string;
  missedCallTextBackEnabled?: boolean;
  reviewRequestMessage?: string;
  jobWebhookEnabled?: boolean;
  jobWebhookUrl?: string;
  customScript?: string;
  qualificationQuestions?: string[];
  transferEnabled?: boolean;
  transferNumber?: string;
  onCallNumber?: string;
  voicemailEnabled?: boolean;
  reminderHoursBefore?: number;
  reviewUrl?: string;
  staffDiaries?: Array<{ name: string; calendarId?: string; transferNumber?: string }>;
  ownerEmail?: string;
  /** Ring the business first: dial the owner/staff phone before the AI answers. Off by default. */
  ringFirstEnabled?: boolean;
  /**
   * Per-client call routing. `ai_first` skips the legacy owner overflow ring.
   * Unset keeps the current default overflow behaviour.
   */
  callMode?: "ai_first" | "overflow";
  /**
   * Write real Google/Outlook events when a calendar is OAuth-connected.
   * Defaults to true when connected, even if global DRY_RUN is on.
   */
  liveCalendarWrites?: boolean;
  /** Phone rung first (defaults to the transfer number, then the owner mobile). */
  ringFirstNumber?: string;
  /** Seconds to ring before the AI takes over (5-60, default 20). */
  ringFirstSeconds?: number;
  /** Ringtone callers hear while a <Dial> rings. Defaults to "uk". */
  ringTone?: string;
  /** Smart human handover (live transfer to a person). On unless switched off. */
  humanHandoverEnabled?: boolean;
  /** Human numbers tried in order (owner, staff, on-call). */
  handoverNumbers?: string[];
  /** Seconds to ring each human number (5-60, default 20). */
  handoverTimeoutSeconds?: number;
  /** Out of hours: transfer to the on-call number, or take a message. Default message. */
  afterHoursHandover?: "on_call" | "message";
  /** Milliseconds of silence after TTS finishes before the first gentle prompt. Default 10000. */
  silencePromptMs?: number;
  /** Milliseconds after the first prompt before the second prompt. Default 8000. */
  silenceSecondPromptMs?: number;
  /** Total silence in milliseconds before a polite goodbye. Default 30000. */
  silenceHangupMs?: number;
  /** ConversationRelay speechTimeout in ms (600-5000). Default 5000 so pauses while reading a postcode are not treated as the end of the turn. */
  speechTimeoutMs?: number;
  /** How easily background noise barges in: low, medium, or high. Default low. */
  interruptSensitivity?: "low" | "medium" | "high";
}

export interface CalendarConnection {
  clientId: string;
  provider: "google" | "outlook";
  refreshToken: string;
  accessToken?: string;
  accessTokenExpiresAt?: string;
  calendarId: string;
  connectedAt: string;
  accountEmail?: string;
}

export interface OAuthPendingState {
  state: string;
  clientId: string;
  provider: "google" | "outlook";
  createdAt: string;
  /** When set, the calendar connect was started from a customer self-setup invite. */
  selfSetupToken?: string;
}

export type ProductTier = "text_back" | "ai_receptionist";

export type OnboardingStatus = "draft" | "live";

export type ClientReviewStatus = "awaiting_review";

export interface WizardProgress {
  companyName?: string;
  preset?: string;
  ownerName?: string;
  ownerMobile?: string;
  transferNumber?: string;
  ownerEmail?: string;
  openingHours?: BusinessHoursWindow | string;
  greeting?: string;
  services?: Array<{ name?: string; price?: number | string; priceNote?: string; durationMinutes?: number }>;
  ringFirstSeconds?: number;
  ringFirstEnabled?: boolean;
  twilioNumber?: string;
  productTier?: ProductTier;
}

export interface SelfSetupInvite {
  id: string;
  token: string;
  clientId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  submittedAt?: string;
  sentToPhone?: string;
  sentToEmail?: string;
}

export interface ClientSecretBag {
  servicem8ApiKey?: string;
  jobberAccessToken?: string;
  poweredNowApiKey?: string;
}

export interface CallbackQueueItem {
  id: string;
  clientId: string;
  callSid?: string;
  callerPhone: string;
  callerName?: string;
  reason: string;
  preferredTime?: string;
  status: "queued" | "scheduled" | "done" | "cancelled";
  scheduledFor?: string;
  createdAt: string;
  updatedAt: string;
}

export interface IntegrationDryRunLog {
  id: string;
  clientId?: string;
  kind: string;
  summary: string;
  payload?: Record<string, unknown>;
  createdAt: string;
}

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
  goLive?: {
    forwardingConfirmed?: boolean;
    setupLinkSentAt?: string;
    setupToken?: string;
  };
  /**
   * Wizard / self-setup clients start as draft. Missing means live so existing
   * stored clients keep answering as they do today.
   */
  onboardingStatus?: OnboardingStatus;
  /** Set when a customer submits self-setup and Peter still needs to review. */
  reviewStatus?: ClientReviewStatus;
  wizardProgress?: WizardProgress;
  wentLiveAt?: string;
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
  recordingSid?: string;
  /** Caller asked not to be recorded; recording is stopped and discarded. */
  recordingDeclined?: boolean;
  /** Smart human handover state for this call. */
  handoverState?: "dialing" | "connected" | "returned";
  handoverReason?: string;
  handoverSummary?: string;
  handoverNumbersTried?: string[];
  callSummary?: string;
  detectedLanguage?: SupportedLanguageCode;
  bookingStartIso?: string;
  bookingEndIso?: string;
  reminderSent?: boolean;
  voicemailUrl?: string;
  staffName?: string;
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
  /** Exact reason this call ended, written to the call record. */
  endReason?: string;
  endedBy?: "app" | "caller" | "twilio" | "relay";
}

export interface SmsLogEntry {
  id: string;
  to: string;
  from: string;
  body: string;
  purpose:
    | "caller_confirmation"
    | "caller_photo_link"
    | "caller_callback"
    | "owner_job_card"
    | "owner_alert"
    | "failover_missed_call"
    | "override_reply"
    | "payment_link"
    | "review_request"
    | "missed_call_text_back"
    | "setup_link"
    | "appointment_reminder";
  sentAt: string;
  dryRun: boolean;
  suppressedByRepeatGuard?: boolean;
  channel?: "sms" | "whatsapp";
}

export interface SpendStatus {
  monthKey: string;
  totalGbp: number;
  monthlyLimitGbp: number;
  ratio: number;
  warningTriggered: boolean;
  capReached: boolean;
}
