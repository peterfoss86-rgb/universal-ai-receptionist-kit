import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import type { WebSocketServer } from "ws";
import { ConversationOrchestrator } from "../ai/orchestrator.js";
import type { ClaudeConversationClient } from "../ai/claudeClient.js";
import { BusinessClaudeHub, type BusinessHubOptions } from "../ai/businessHub.js";
import { ReceptionistStore, DEFAULT_CLIENT_ID } from "../dashboard/store.js";
import { renderDashboardHtml } from "../dashboard/html.js";
import { createCalendarAdapter, type CalendarAdapter } from "../integrations/calendar.js";
import { createFsmAdapter, type FsmAdapter } from "../integrations/fsm.js";
import { SmsService } from "../integrations/sms.js";
import { TwilioTransferService } from "../integrations/twilioTransfer.js";
import { CallModeManager } from "../routing/callModes.js";
import { checkPostcodeServiceArea } from "../routing/postcodeRouter.js";
import { importWebsiteKnowledge, type UrlImporterOptions } from "../setup/urlImporter.js";
import { attachConversationRelayWs } from "./conversationRelay.js";
import { buildTwilioSignedUrl, isValidTwilioSignature } from "./twilioSignature.js";
import {
  buildConversationRelayTwiml,
  buildFailoverVoiceTwiml,
  buildIncomingRouteTwiml,
  buildPressOneResultTwiml,
  buildPressOneWhisperTwiml,
  buildSpamBlockedTwiml,
  buildVoicemailTwiml,
  buildWarmTransferDecisionTwiml,
  buildWarmTransferWhisperTwiml,
  buildHandoverDialTwiml,
  buildHandoverWhisperTwiml,
  buildHandoverReturnTwiml,
} from "./twiml.js";
import {
  buildGoogleAuthUrl,
  buildMicrosoftAuthUrl,
  connectionFromTokens,
  exchangeGoogleCode,
  exchangeMicrosoftCode,
  googleOAuthConfig,
  microsoftOAuthConfig,
  newOAuthState,
  oauthRedirectUri,
  oauthSetupMessage,
} from "../integrations/oauth.js";
import { callLogToCsv, callMatchesSearch } from "../dashboard/csvExport.js";
import { clientExtras, missedCallTextBackEnabled, isHolidayDate, ringToneFor, skipOwnerOverflowRing } from "../clients/extras.js";
import { handoverTimeoutSeconds, HANDOVER_RETURN_LINE } from "../ai/humanHandover.js";
import { dispatchJobWebhook } from "../integrations/jobWebhook.js";
import { extractRequestedDateYmd, extractTimeOfDayPreference, pickMatchingSlot } from "../ai/orchestrator.js";
import { runDueReminders } from "../dashboard/reminders.js";
import { buildForwardingGuide, buildGoLiveChecklist, renderGoLiveHtml } from "../dashboard/goLive.js";
import { stopAndDeleteCallRecordings } from "../integrations/recordingConsent.js";
import type {
  ClientProfile,
  CompanyConfig,
  ResolvedConfig,
  SelfSetupInvite,
  SpendStatus,
  UploadedPhotoRecord,
} from "../types/index.js";
import { toCompanyConfig } from "../config/loader.js";
import {
  ClientValidationError,
  defaultPacksDir,
  hydrateCompanyConfig,
  optionalDedicatedNumber,
  parseProductTier,
} from "../clients/hydrate.js";
import { extractDialledNumber, friendlyUkPhoneError, normaliseUkPhoneToE164, phonesMatch } from "../clients/phone.js";
import { TRADE_PRESETS } from "../clients/presets.js";
import {
  buildOnboardingCompletePayload,
  forwardingForClient,
  clientIsLive,
  collectMissingFields,
  hydrateDraftConfig,
  inviteExpiryIso,
  inviteIsActive,
  mergeWizardProgress,
  newInviteToken,
  newSetupToken,
  presetChoices,
  progressFromClient,
  publicSelfSetupClient,
  DEFAULT_INVITE_HOURS,
} from "../clients/onboarding.js";
import { requestIp, selfSetupRateLimit, SlidingWindowLimiter } from "../clients/selfSetup.js";
import { renderSelfSetupHtml } from "../dashboard/selfSetupHtml.js";
import { buildClientRuntime, type ClientRuntime } from "../clients/runtime.js";
import { calculateClientRoi } from "../dashboard/roi.js";
import {
  DEFAULT_MONTHLY_FEE_GBP,
  isSpamGuardEnabled,
  normaliseSpamBlocklist,
  shouldBlockCaller,
} from "../triage/spamGuard.js";

function escHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const MAX_PHOTO_BYTES = 2 * 1024 * 1024; // 2 MB

export interface ReceptionistServerOptions {
  dryRun?: boolean;
  storeFilePath?: string;
  nowProvider?: () => Date;
  onSpendWarning?: (status: SpendStatus) => void;
  calendar?: CalendarAdapter;
  fsm?: FsmAdapter;
  claudeClient?: ClaudeConversationClient;
  transferService?: TwilioTransferService;
  urlImporterOptions?: UrlImporterOptions;
  businessHub?: BusinessClaudeHub;
  businessHubOptions?: BusinessHubOptions;
  packsDir?: string;
}

export interface ReceptionistServerBundle {
  app: Express;
  httpServer: http.Server;
  wss: WebSocketServer;
  store: ReceptionistStore;
  sms: SmsService;
  calendar: CalendarAdapter;
  fsm: FsmAdapter;
  modeManager: CallModeManager;
  orchestrator: ConversationOrchestrator;
  transferService: TwilioTransferService;
  runReminders: () => Promise<{ sentCount: number }>;
}

function requestOrigin(req: Request, fallbackBaseUrl: string): string {
  const forwardedProto = String(req.header("x-forwarded-proto") ?? "")
    .split(",")[0]
    .trim();
  const forwardedHost = String(req.header("x-forwarded-host") ?? "")
    .split(",")[0]
    .trim();
  const proto = forwardedProto || req.protocol || "http";
  const host = forwardedHost || req.header("host") || "";
  if (host) return `${proto}://${host}`.replace(/\/+$/, "");
  return fallbackBaseUrl.replace(/\/+$/, "");
}

function webhookUrls(origin: string) {
  return {
    voiceIncoming: `${origin}/twilio/voice/incoming`,
    voiceStatus: `${origin}/twilio/voice/status`,
    smsIncoming: `${origin}/twilio/sms/incoming`,
  };
}

export function createReceptionistServer(
  config: ResolvedConfig,
  opts: ReceptionistServerOptions = {}
): ReceptionistServerBundle {
  const dryRun = opts.dryRun ?? true;
  const nowProvider = opts.nowProvider ?? (() => new Date());
  const packsDir = opts.packsDir ?? defaultPacksDir();
  const templateCompany = toCompanyConfig(config);
  const sharedDemoNumber = normaliseUkPhoneToE164(config.twilioNumber) ?? config.twilioNumber;

  const spendWarnings: SpendStatus[] = [];
  const store = new ReceptionistStore(config, {
    filePath: opts.storeFilePath,
    onSpendWarning: (status) => {
      spendWarnings.push(status);
      opts.onSpendWarning?.(status);
    },
  });
  store.seedDefaultClientIfEmpty(nowProvider());

  const sms = new SmsService(config, {
    dryRun,
    onSpendGbp: (amt) => store.recordSpendGbp(amt, nowProvider()),
  });

  const calendar = opts.calendar ?? createCalendarAdapter(config, { dryRun });
  const fsm = opts.fsm ?? createFsmAdapter(config, { dryRun });
  const modeManager = new CallModeManager();
  const transferService = opts.transferService ?? new TwilioTransferService(config, { dryRun });
  const orchestrator = new ConversationOrchestrator({
    config,
    calendar,
    fsm,
    sms,
    store,
    claudeClient: opts.claudeClient,
  });

  const defaultRuntime: ClientRuntime = {
    clientId: DEFAULT_CLIENT_ID,
    companyName: config.companyName,
    updatedAt: store.getDefaultClient()?.updatedAt ?? nowProvider().toISOString(),
    client: store.getDefaultClient() ?? {
      id: DEFAULT_CLIENT_ID,
      productTier: "ai_receptionist",
      isDefault: true,
      createdAt: nowProvider().toISOString(),
      updatedAt: nowProvider().toISOString(),
      config: templateCompany,
      spamBlocklist: [],
      spamGuardEnabled: true,
    },
    config,
    sms,
    calendar,
    fsm,
    orchestrator,
    transferService,
  };

  const runtimeCache = new Map<string, ClientRuntime>();
  const callClientMap = new Map<string, string>();

  const invalidateRuntime = (clientId?: string) => {
    if (clientId) runtimeCache.delete(clientId);
    else runtimeCache.clear();
  };

  const runtimeForClient = (client: ClientProfile | undefined): ClientRuntime => {
    if (!client) {
      const fallback = store.getDefaultClient();
      return fallback ? { ...defaultRuntime, client: fallback } : defaultRuntime;
    }
    const isUntouchedDefault =
      client.isDefault &&
      client.id === DEFAULT_CLIENT_ID &&
      client.updatedAt === defaultRuntime.updatedAt &&
      client.config.companyName === config.companyName &&
      !store.getCalendarConnection(client.id);
    if (isUntouchedDefault) {
      return { ...defaultRuntime, client, updatedAt: client.updatedAt };
    }

    const cached = runtimeCache.get(client.id);
    if (cached && cached.updatedAt === client.updatedAt) {
      return { ...cached, client };
    }

    const built = buildClientRuntime({
      client,
      packsDir,
      publicBaseUrl: config.publicBaseUrl,
      store,
      dryRun,
      nowProvider,
      claudeClient: opts.claudeClient,
      calendar: client.isDefault ? opts.calendar : undefined,
      fsm: client.isDefault ? opts.fsm : undefined,
      transferService: client.isDefault ? opts.transferService : undefined,
    });
    runtimeCache.set(client.id, built);
    return built;
  };

  const runtimeFromRequest = (req: Request): ClientRuntime => {
    const body =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const callSid = body.CallSid ? String(body.CallSid) : undefined;
    if (callSid && callClientMap.has(callSid)) {
      const mapped = store.getClient(callClientMap.get(callSid)!);
      if (mapped) return runtimeForClient(mapped);
    }
    const dialled = extractDialledNumber(body);
    const resolved = store.resolveClientForCall(dialled, sharedDemoNumber);
    const runtime = runtimeForClient(resolved.client);
    if (callSid) callClientMap.set(callSid, runtime.clientId);
    return runtime;
  };

  const parseOptionalGbp = (raw: unknown, fallback?: number): number | undefined => {
    if (raw === undefined || raw === null || raw === "") return fallback;
    const num = typeof raw === "number" ? raw : Number(String(raw).replace(/[£,]/g, ""));
    if (!Number.isFinite(num) || num < 0) return fallback;
    return num;
  };

  const applyClientGuardFields = (
    profile: ClientProfile,
    body: Record<string, unknown>,
    existing?: ClientProfile
  ): ClientProfile => {
    const spamGuardEnabled =
      body.spamGuardEnabled !== undefined
        ? body.spamGuardEnabled !== false && body.spamGuardEnabled !== "false"
        : existing?.spamGuardEnabled !== false;
    const spamBlocklist =
      body.spamBlocklist !== undefined
        ? normaliseSpamBlocklist(body.spamBlocklist)
        : normaliseSpamBlocklist(existing?.spamBlocklist ?? []);
    return {
      ...profile,
      spamGuardEnabled,
      spamBlocklist,
      monthlyFeeGbp:
        parseOptionalGbp(body.monthlyFeeGbp, existing?.monthlyFeeGbp) ?? DEFAULT_MONTHLY_FEE_GBP,
      averageJobValueGbp: parseOptionalGbp(
        body.averageJobValueGbp,
        existing?.averageJobValueGbp
      ),
    };
  };

  const logSpamBlockedInteraction = (params: {
    callSid: string;
    callerPhone: string;
    clientId: string;
    companyName: string;
    reason: string;
    channel: "voice" | "sms";
  }) => {
    store.upsertCall({
      callSid: params.callSid,
      callerPhone: params.callerPhone,
      clientId: params.clientId,
      companyName: params.companyName,
      startedAt: nowProvider().toISOString(),
      endedAt: nowProvider().toISOString(),
      durationSeconds: 0,
      category: "spam_blocked",
      safetyAlerts: [],
      extractedFields: {},
      booked: false,
      unbookedReason: params.reason,
      transcript: [
        {
          speaker: "system",
          text: `[spam_blocked] ${params.channel} from ${params.callerPhone}: ${params.reason}`,
          timestamp: nowProvider().toISOString(),
        },
      ],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
      spamBlocked: true,
      callerSentiment: "calm",
      priorityEscalation: false,
    });
  };

  const rejectSpamIfNeeded = (params: {
    client: ClientProfile | undefined;
    callerPhone: string;
    utterance?: string;
  }) => {
    if (!isSpamGuardEnabled(params.client)) return { blocked: false as const };
    return shouldBlockCaller(params);
  };

  const runtimeFromCallSid = (callSid?: string): ClientRuntime => {
    if (callSid) {
      const mappedId = callClientMap.get(callSid);
      if (mappedId) {
        const mapped = store.getClient(mappedId);
        if (mapped) return runtimeForClient(mapped);
      }
      const existing = store.getCall(callSid);
      if (existing?.clientId) {
        const mapped = store.getClient(existing.clientId);
        if (mapped) return runtimeForClient(mapped);
      }
    }
    return runtimeForClient(store.resolveClientForCall(undefined, sharedDemoNumber).client);
  };

  const app = express();
  app.set("trust proxy", true);
  app.use(express.urlencoded({ extended: false, limit: "3mb" }));
  app.use(express.json({ limit: "3mb" }));

  // Twilio webhook signature validation (X-Twilio-Signature) on POST /twilio/*.
  // Enforced only when TWILIO_AUTH_TOKEN is configured, and bypassed under
  // NODE_ENV=test so offline test suites can post without signing.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST" || !(req.path === "/twilio" || req.path.startsWith("/twilio/"))) {
      next();
      return;
    }
    const authToken = process.env.TWILIO_AUTH_TOKEN?.trim() ?? "";
    if (!authToken || process.env.NODE_ENV === "test") {
      next();
      return;
    }
    const signature = req.header("x-twilio-signature");
    const url = buildTwilioSignedUrl(config.publicBaseUrl, req.originalUrl);
    const params =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    if (!isValidTwilioSignature(authToken, signature, url, params)) {
      res.status(403).type("text/plain").send("Invalid Twilio signature");
      return;
    }
    next();
  });

  // Admin / GDPR endpoints. Protected when ADMIN_API_TOKEN is set, and always
  // locked in production if the token is missing. /health, /upload/*, and /twilio/* stay open.
  const adminPaths = [
    "/dashboard",
    "/api/calls",
    "/api/unbooked-leads",
    "/api/spend",
    "/api/sar",
    "/api/retention/purge",
    "/api/setup",
    "/api/claude",
    "/api/clients",
    "/api/calls",
    "/api/callbacks",
    "/api/reminders",
    "/api/export",
    "/api/onboard",
    "/oauth/google/start",
    "/oauth/microsoft/start",
  ];
  const isAdminPath = (p: string) =>
    adminPaths.some((base) => p === base || p.startsWith(base + "/"));
  const tokenMatches = (provided: string, expected: string) => {
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!isAdminPath(req.path)) {
      next();
      return;
    }
    const expected = process.env.ADMIN_API_TOKEN?.trim() ?? "";
    const isProduction = process.env.NODE_ENV === "production";
    if (!expected) {
      if (isProduction) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      next();
      return;
    }
    const header = req.header("authorization") ?? "";
    const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    const queryToken =
      (req.path === "/dashboard" ||
        req.path === "/oauth/google/start" ||
        req.path === "/oauth/microsoft/start") &&
      typeof req.query.token === "string"
        ? req.query.token
        : "";
    const provided = bearer || queryToken;
    if (provided && tokenMatches(provided, expected)) {
      next();
      return;
    }
    res.status(401).json({ error: "Unauthorized" });
  });

  const getWsUrl = () => {
    const base = config.publicBaseUrl.replace(/^http/, "ws");
    return `${base}/conversation-relay`;
  };

  app.get("/health", (_req, res) => {
    const demo = store.getActiveDemoClient();
    res.json({
      ok: true,
      company: demo?.config.companyName ?? config.companyName,
      industryPack: demo?.config.industryPack ?? config.pack.packId,
      spend: store.getSpendStatus(nowProvider()),
      storage: store.getPersistenceMode(),
    });
  });

  const draftNotLiveTwiml =
    '<?xml version="1.0" encoding="UTF-8"?><Response><Say language="en-GB">Sorry, this receptionist is not switched on yet. Please call back later.</Say><Hangup/></Response>';

  const rejectDraftDedicatedCall = (req: Request, res: Response, channel: "voice" | "sms"): boolean => {
    const body =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const resolved = store.resolveClientForCall(extractDialledNumber(body), sharedDemoNumber);
    if (resolved.reason !== "draft_not_live") return false;
    if (channel === "sms") {
      res.json({ accepted: false, draft: true, error: "This receptionist is not switched on yet." });
      return true;
    }
    res.type("text/xml").send(draftNotLiveTwiml);
    return true;
  };

  // 1. Primary Twilio Voice Incoming Webhook
  app.post("/twilio/voice/incoming", async (req, res) => {
    if (rejectDraftDedicatedCall(req, res, "voice")) return;
    const runtime = runtimeFromRequest(req);
    const callConfig = runtime.config;
    const callerPhone = String(req.body?.From ?? "+447700900000");
    const spend = store.getSpendStatus(nowProvider());
    const mode = modeManager.resolveOperatingMode(callConfig, {
      now: nowProvider(),
      spendCapReached: spend.capReached,
    });
    const isVip = modeManager.isVipCaller(callerPhone, callConfig);
    const returning = store.findRecentCallerHistory(callerPhone, runtime.clientId);
    const client = store.getClient(runtime.clientId);
    const spam = rejectSpamIfNeeded({ client, callerPhone });
    if (spam.blocked) {
      const callSid = String(req.body?.CallSid ?? `CA_spam_${Date.now()}`);
      logSpamBlockedInteraction({
        callSid,
        callerPhone,
        clientId: runtime.clientId,
        companyName: runtime.companyName,
        reason: spam.reason ?? "spam_blocked",
        channel: "voice",
      });
      res.type("text/xml").send(buildSpamBlockedTwiml(runtime.companyName));
      return;
    }
    const textBackOnly = store.clientProductTier(client) === "text_back";
    const effectiveMode = textBackOnly ? "failover_only" : mode;

    if (effectiveMode === "failover_only" && missedCallTextBackEnabled(callConfig)) {
      const sent = await runtime.sms.sendFailoverMissedCall(callerPhone, nowProvider().getTime());
      if (textBackOnly) {
        const callSid = String(req.body?.CallSid ?? `CA_textback_${Date.now()}`);
        store.upsertCall({
          callSid,
          callerPhone,
          clientId: runtime.clientId,
          companyName: runtime.companyName,
          startedAt: nowProvider().toISOString(),
          endedAt: nowProvider().toISOString(),
          durationSeconds: 0,
          category: "Failover SMS",
          safetyAlerts: [],
          extractedFields: {},
          booked: false,
          unbookedReason: "Missed-call text-back sent",
          transcript: [],
          smsSentIds: [sent.id],
          fsmSynced: false,
          estimatedCostGbp: callConfig.spendCap.estimatedCostPerSmsGbp,
        });
      }
    }

    const holidayToday = isHolidayDate(callConfig, nowProvider());
    let routedMode =
      holidayToday && effectiveMode !== "failover_only" ? "out_of_hours" : effectiveMode;
    if (
      routedMode === "overflow" &&
      skipOwnerOverflowRing(callConfig) &&
      clientExtras(callConfig).ringFirstEnabled !== true
    ) {
      routedMode = "direct_ai_override";
    }

    const twiml = buildIncomingRouteTwiml({
      config: callConfig,
      mode: routedMode,
      isVip: textBackOnly ? false : isVip,
      wsUrl: getWsUrl(),
      returningCallerName: returning?.callerName,
      clientId: runtime.clientId,
      holiday: holidayToday,
      now: nowProvider(),
      ringFirst:
        !holidayToday &&
        clientExtras(callConfig).ringFirstEnabled === true &&
        mode !== "direct_ai_override",
    });

    res.type("text/xml").send(twiml);
  });

  // 2. Overflow Press-1 Call Screening (rejects engineer's personal voicemail)
  app.post("/twilio/voice/screen", (req, res) => {
    const runtime = runtimeFromRequest(req);
    res.type("text/xml").send(buildPressOneWhisperTwiml(runtime.config));
  });

  app.post("/twilio/voice/screen-result", (req, res) => {
    const digits = req.body?.Digits ? String(req.body.Digits) : undefined;
    res.type("text/xml").send(buildPressOneResultTwiml(digits));
  });

  // 3. Overflow Fallback -> Routes seamlessly into AI ConversationRelay
  // 3. Overflow / ring-first fallback -> AI ConversationRelay when nobody answered
  const aiFallbackAfterRing = (req: Request, res: Response): void => {
    const dialStatus = String(req.body?.DialCallStatus ?? "no-answer");
    if (dialStatus === "completed") {
      res.type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      return;
    }
    const runtime = runtimeFromRequest(req);
    const callerPhone = String(req.body?.From ?? "+447700900000");
    const client = store.getClient(runtime.clientId);
    const spam = rejectSpamIfNeeded({ client, callerPhone });
    if (spam.blocked) {
      const callSid = String(req.body?.CallSid ?? `CA_spam_${Date.now()}`);
      logSpamBlockedInteraction({
        callSid,
        callerPhone,
        clientId: runtime.clientId,
        companyName: runtime.companyName,
        reason: spam.reason ?? "spam_blocked",
        channel: "voice",
      });
      res.type("text/xml").send(buildSpamBlockedTwiml(runtime.companyName));
      return;
    }
    const returning = store.findRecentCallerHistory(callerPhone, runtime.clientId);
    res.type("text/xml").send(
      buildConversationRelayTwiml(runtime.config, {
        wsUrl: getWsUrl(),
        returningCallerName: returning?.callerName,
        clientId: runtime.clientId,
        now: nowProvider(),
      })
    );
  };
  app.post("/twilio/voice/overflow-fallback", aiFallbackAfterRing);
  app.post("/twilio/voice/ring-first-fallback", aiFallbackAfterRing);

  // 4b. Smart human handover: whisper to the human, then result handling
  app.post("/twilio/voice/handover-whisper", (req, res) => {
    const callSid = String(req.query.callSid ?? req.body?.CallSid ?? "");
    const runtime = runtimeFromCallSid(callSid);
    const record = callSid ? store.getCall(callSid) : undefined;
    const summary = record?.handoverSummary ?? "A caller is waiting.";
    res.type("text/xml").send(buildHandoverWhisperTwiml(runtime.config, summary));
  });

  app.post("/twilio/voice/handover-result", async (req, res) => {
    const callSid = String(req.query.callSid ?? req.body?.CallSid ?? "");
    const index = Number(req.query.index ?? 0) || 0;
    const dialStatus = String(req.body?.DialCallStatus ?? "no-answer");
    const runtime = runtimeFromCallSid(callSid);
    const record = callSid ? store.getCall(callSid) : undefined;
    if (dialStatus === "completed") {
      if (record) {
        record.handoverState = "connected";
        record.warmTransferStatus = "accepted";
        store.upsertCall(record);
      }
      res.type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      return;
    }
    const numbers = record?.handoverNumbersTried ?? [];
    const next = index + 1;
    if (record && next < numbers.length) {
      res.type("text/xml").send(
        buildHandoverDialTwiml(runtime.config, {
          callSid,
          number: numbers[next],
          index: next,
          timeoutSeconds: handoverTimeoutSeconds(runtime.config),
        })
      );
      return;
    }
    // Nobody answered: come back to the AI, queue a priority callback and text the owner.
    if (record) {
      record.handoverState = "returned";
      record.warmTransferStatus = "declined";
      store.upsertCall(record);
      const session = runtime.orchestrator.createSession({
        callSid,
        callerPhone: record.callerPhone,
        operatingMode: "direct_ai_override",
        clientId: record.clientId,
        companyName: record.companyName,
      });
      await runtime.orchestrator.queueHandoverCallback(session);
    }
    res.type("text/xml").send(
      buildHandoverReturnTwiml(runtime.config, {
        wsUrl: getWsUrl(),
        clientId: record?.clientId ?? runtime.clientId,
        greeting: HANDOVER_RETURN_LINE,
      })
    );
  });

  // 4. Warm Transfer Whisper & Decision (1 = accept & bridge, 2 / timeout = priority callback)
  app.post("/twilio/transfer/whisper", (req, res) => {
    const callerName = String(req.query.callerName ?? req.body?.callerName ?? "a caller");
    const postcode = req.query.postcode ? String(req.query.postcode) : undefined;
    const summary = String(req.query.summary ?? req.body?.summary ?? "Urgent enquiry");
    const callSid = req.query.callSid ? String(req.query.callSid) : undefined;
    const callerPhone = req.query.callerPhone ? String(req.query.callerPhone) : undefined;
    const conference = req.query.conference ? String(req.query.conference) : undefined;
    const runtime = runtimeFromCallSid(callSid);

    const decisionParams = new URLSearchParams();
    if (callSid) decisionParams.set("callSid", callSid);
    if (callerPhone) decisionParams.set("callerPhone", callerPhone);
    if (conference) decisionParams.set("conference", conference);
    const qs = decisionParams.toString();
    const decisionUrl = `${runtime.config.publicBaseUrl}/twilio/transfer/decision${qs ? `?${qs}` : ""}`;

    res.type("text/xml").send(
      buildWarmTransferWhisperTwiml({
        companyName: runtime.config.companyName,
        callerName,
        postcode,
        summary,
        decisionUrl,
      })
    );
  });

  app.post("/twilio/transfer/decision", async (req, res) => {
    const digits = req.body?.Digits ? String(req.body.Digits) : undefined;
    const callSid = req.query.callSid ? String(req.query.callSid) : undefined;
    const callerPhone = req.query.callerPhone
      ? String(req.query.callerPhone)
      : req.body?.From
        ? String(req.body.From)
        : undefined;
    const conferenceName = req.query.conference ? String(req.query.conference) : undefined;
    const runtime = runtimeFromCallSid(callSid);

    const existing = callSid ? store.getCall(callSid) : undefined;
    if (digits === "1") {
      if (existing) {
        existing.warmTransferStatus = "accepted";
        store.upsertCall(existing);
      }
      res.type("text/xml").send(buildWarmTransferDecisionTwiml(digits, { conferenceName, ringTone: ringToneFor(runtime.config) }));
      return;
    }

    if (existing) {
      existing.warmTransferStatus = "declined";
      store.upsertCall(existing);
    }
    if (callerPhone) {
      await runtime.sms.sendSms({
        to: runtime.config.ownerMobile,
        body: `[URGENT CALLBACK NEEDED] Transfer declined/missed for ${callerPhone}. Please call back ASAP.`,
        purpose: "owner_alert",
        nowMs: nowProvider().getTime(),
      });
    }
    res.type("text/xml").send(buildWarmTransferDecisionTwiml(digits));
  });

  // 5. Automatic Turnkey Missed-Call SMS Failover (on ConversationRelay timeout/error)
  app.post("/twilio/voice/failover", async (req, res) => {
    const handoffRaw = typeof req.body?.HandoffData === "string" ? req.body.HandoffData : "";
    if (handoffRaw.includes("human_handover")) {
      let handoffCallSid = String(req.body?.CallSid ?? "");
      try {
        const parsed = JSON.parse(handoffRaw) as { callSid?: string };
        if (parsed.callSid) handoffCallSid = parsed.callSid;
      } catch {
        // keep CallSid from the request
      }
      const record = handoffCallSid ? store.getCall(handoffCallSid) : undefined;
      const runtime = runtimeFromCallSid(handoffCallSid);
      const numbers = record?.handoverNumbersTried ?? [];
      if (record && numbers.length > 0) {
        res.type("text/xml").send(
          buildHandoverDialTwiml(runtime.config, {
            callSid: handoffCallSid,
            number: numbers[0],
            index: 0,
            timeoutSeconds: handoverTimeoutSeconds(runtime.config),
          })
        );
        return;
      }
    }
    const runtime = runtimeFromRequest(req);
    const callerPhone = String(req.body?.From ?? "+447700900000");
    const callSid = String(req.body?.CallSid ?? `CA_failover_${Date.now()}`);
    const callStatus = String(req.body?.CallStatus ?? "");
    const errorCode = req.body?.ErrorCode ? String(req.body.ErrorCode) : "";
    const handoffData = typeof req.body?.HandoffData === "string" ? req.body.HandoffData : "";
    const existing = store.getCall(callSid);
    const hasRealConversation = Boolean(
      existing && ((existing.transcript?.length ?? 0) > 0 || existing.booked)
    );
    const appEnded = /caller_silent|caller_said_goodbye|spam_blocked|human_handover|out_of_area/.test(
      `${handoffData} ${existing?.endReason ?? ""}`
    );
    const callerHungUp = callStatus === "completed" && !errorCode;
    const relayFailed = Boolean(errorCode) || callStatus === "failed";

    if (hasRealConversation && existing) {
      const reason = appEnded
        ? existing.endReason ?? "app_ended_conversation_relay"
        : callerHungUp
          ? "caller_hung_up"
          : relayFailed
            ? `relay_error:${errorCode || callStatus || "unknown"}`
            : "conversation_relay_ended";
      existing.endReason = existing.endReason ?? reason;
      existing.endedBy = existing.endedBy ?? (callerHungUp ? "caller" : appEnded ? "app" : "relay");
      existing.transcript = [
        ...(existing.transcript ?? []),
        {
          speaker: "system",
          text: `[call-end] ${reason}`,
          timestamp: nowProvider().toISOString(),
        },
      ];
      // A real conversation, including a normal hang-up, is not a missed call.
      existing.clientId = existing.clientId ?? runtime.clientId;
      existing.companyName = existing.companyName ?? runtime.companyName;
      store.upsertCall(existing);

      if (relayFailed && !callerHungUp && !appEnded && callStatus !== "completed") {
        const reconnects = Number(existing.extractedFields.relayReconnects ?? "0");
        if (reconnects < 1) {
          existing.extractedFields.relayReconnects = String(reconnects + 1);
          store.upsertCall(existing);
          res.type("text/xml").send(
            buildConversationRelayTwiml(runtime.config, {
              wsUrl: getWsUrl(),
              clientId: runtime.clientId,
              now: nowProvider(),
            })
          );
          return;
        }
        res.type("text/xml").send(
          [
            '<?xml version="1.0" encoding="UTF-8"?>',
            "<Response>",
            `  <Say language="en-GB">Sorry, the line dropped for a moment. Please call ${runtime.config.companyName} back and we will pick up where we left off.</Say>`,
            "  <Hangup/>",
            "</Response>",
          ].join("\n")
        );
        return;
      }

      res.type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      return;
    } else if (!callerHungUp && (relayFailed || !existing?.booked)) {
      const sent = missedCallTextBackEnabled(runtime.config)
        ? await runtime.sms.sendFailoverMissedCall(callerPhone, nowProvider().getTime())
        : undefined;
      store.upsertCall({
        callSid,
        callerPhone,
        clientId: runtime.clientId,
        companyName: runtime.companyName,
        startedAt: nowProvider().toISOString(),
        endedAt: nowProvider().toISOString(),
        durationSeconds: 0,
        category: "Failover SMS",
        safetyAlerts: [],
        extractedFields: {},
        booked: false,
        unbookedReason: "Failover triggered — Turnkey missed-call SMS sent",
        transcript: [],
        smsSentIds: sent ? [sent.id] : [],
        fsmSynced: false,
        estimatedCostGbp: runtime.config.spendCap.estimatedCostPerSmsGbp,
      });
    }

    if (clientExtras(runtime.config).voicemailEnabled) {
      res.type("text/xml").send(buildVoicemailTwiml(runtime.config));
      return;
    }

    res.type("text/xml").send(buildFailoverVoiceTwiml(runtime.config));
  });

  // 6. Voice Status Callback
  app.post("/twilio/voice/status", async (req, res) => {
    const runtime = runtimeFromRequest(req);
    const callStatus = String(req.body?.CallStatus ?? "");
    const callerPhone = req.body?.From ? String(req.body.From) : undefined;
    if ((callStatus === "failed" || callStatus === "busy" || callStatus === "no-answer") && callerPhone) {
      if (missedCallTextBackEnabled(runtime.config)) {
        await runtime.sms.sendFailoverMissedCall(callerPhone, nowProvider().getTime());
      }
    }
    res.status(204).end();
  });

  app.post("/twilio/voice/recording", (req, res) => {
    const callSid = String(req.body?.CallSid ?? "");
    const recordingUrl = req.body?.RecordingUrl ? String(req.body.RecordingUrl) : undefined;
    const recordingSid = req.body?.RecordingSid ? String(req.body.RecordingSid) : undefined;
    const existing = callSid ? store.getCall(callSid) : undefined;
    if (existing?.recordingDeclined) {
      // Caller opted out: never keep the recording link, and delete it at Twilio.
      existing.recordingUrl = undefined;
      existing.recordingSid = undefined;
      existing.voicemailUrl = undefined;
      store.upsertCall(existing);
      void stopAndDeleteCallRecordings({ callSid, dryRun });
      res.status(204).end();
      return;
    }
    if (existing) {
      existing.recordingUrl = recordingUrl ?? existing.recordingUrl;
      existing.recordingSid = recordingSid ?? existing.recordingSid;
      store.upsertCall(existing);
    }
    res.status(204).end();
  });

  app.post("/twilio/voice/voicemail", (req, res) => {
    const runtime = runtimeFromRequest(req);
    const callSid = String(req.body?.CallSid ?? `CA_vm_${Date.now()}`);
    const callerPhone = String(req.body?.From ?? "");
    const recordingUrl = req.body?.RecordingUrl ? String(req.body.RecordingUrl) : undefined;
    store.upsertCall({
      callSid,
      callerPhone,
      clientId: runtime.clientId,
      companyName: runtime.companyName,
      startedAt: nowProvider().toISOString(),
      endedAt: nowProvider().toISOString(),
      durationSeconds: Number(req.body?.RecordingDuration ?? 0),
      category: "Callback Needed",
      safetyAlerts: [],
      extractedFields: {},
      booked: false,
      unbookedReason: "Voicemail left",
      recordingUrl,
      voicemailUrl: recordingUrl,
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
    });
    store.upsertCallback({
      id: `cb_${callSid}`,
      clientId: runtime.clientId,
      callSid,
      callerPhone,
      reason: "Voicemail left",
      status: "queued",
      createdAt: nowProvider().toISOString(),
      updatedAt: nowProvider().toISOString(),
    });
    res.type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  });

  // 7. Inbound SMS Webhook — "On the Tools" Override Commands (ON / OFF / AI ON 1H / BUSY 2H)
  app.post("/twilio/sms/incoming", async (req, res) => {
    if (rejectDraftDedicatedCall(req, res, "sms")) return;
    const runtime = runtimeFromRequest(req);
    const from = String(req.body?.From ?? "");
    const body = String(req.body?.Body ?? "");
    const client = store.getClient(runtime.clientId);
    const spam = rejectSpamIfNeeded({ client, callerPhone: from, utterance: body });
    if (spam.blocked) {
      logSpamBlockedInteraction({
        callSid: String(req.body?.MessageSid ?? req.body?.SmsSid ?? `SM_spam_${Date.now()}`),
        callerPhone: from,
        clientId: runtime.clientId,
        companyName: runtime.companyName,
        reason: spam.reason ?? "spam_blocked",
        channel: "sms",
      });
      res.json({ accepted: false, spamBlocked: true, reason: spam.reason ?? "spam_blocked" });
      return;
    }
    const upper = body.trim().toUpperCase();
    if (upper === "CANCEL" || upper.startsWith("CANCEL ")) {
      const booking = store.findActiveBookingForCaller(from, runtime.clientId);
      if (booking) {
        await runtime.calendar.cancelBooking(booking.bookingId);
        store.upsertBooking({ ...booking, status: "cancelled" });
        const call = store.listCalls().find((c) => c.bookingId === booking.bookingId);
        if (call) {
          call.booked = false;
          call.unbookedReason = "Cancelled by text";
          store.upsertCall(call);
          await dispatchJobWebhook({
            config: runtime.config,
            record: call,
            event: "cancel",
            dryRun: process.env.DRY_RUN !== "false",
            onDryRun: (summary, payload) =>
              store.logIntegration({ clientId: runtime.clientId, kind: "webhook", summary, payload }),
          });
        }
        await runtime.sms.sendSms({
          to: from,
          body: `${runtime.config.companyName}: Your booking has been cancelled. Reply if you would like a new time.`,
          purpose: "caller_confirmation",
        });
        res.json({ accepted: true, cancelled: true, bookingId: booking.bookingId });
        return;
      }
    }
    if (upper.startsWith("RESCHEDULE") || upper.startsWith("MOVE ")) {
      const booking = store.findActiveBookingForCaller(from, runtime.clientId);
      if (!booking) {
        await runtime.sms.sendSms({
          to: from,
          body: `${runtime.config.companyName}: I could not find a booking for this number. Please call us and we will help.`,
          purpose: "caller_callback",
        });
        res.json({ accepted: true, reschedulePrompt: true, moved: false });
        return;
      }
      const requestedDateYmd = extractRequestedDateYmd(body, nowProvider());
      const preference = extractTimeOfDayPreference(body);
      if (!requestedDateYmd && !preference) {
        await runtime.sms.sendSms({
          to: from,
          body: `${runtime.config.companyName}: Reply RESCHEDULE with the new day and time, for example RESCHEDULE Tuesday 10am.`,
          purpose: "caller_callback",
        });
        res.json({ accepted: true, reschedulePrompt: true, moved: false });
        return;
      }
      const duration = Math.max(
        15,
        Math.round((Date.parse(booking.endIso) - Date.parse(booking.startIso)) / 60_000) ||
          runtime.config.calendar.defaultSlotMinutes
      );
      const targetDate = requestedDateYmd ?? booking.startIso.slice(0, 10);
      const slots = await runtime.calendar.listAvailableSlots(targetDate, duration, booking.staffName);
      const chosen = pickMatchingSlot(slots, preference) ?? slots[0];
      if (!chosen) {
        await runtime.sms.sendSms({
          to: from,
          body: `${runtime.config.companyName}: That time is not free. Reply RESCHEDULE with another day and time.`,
          purpose: "caller_callback",
        });
        res.json({ accepted: true, moved: false, reason: "unavailable" });
        return;
      }
      let movedStart = chosen.startIso;
      let movedEnd = chosen.endIso;
      const moved = await runtime.calendar.rescheduleBooking(booking.bookingId, chosen.startIso, duration);
      if (moved.ok) {
        movedStart = moved.booking.startIso;
        movedEnd = moved.booking.endIso;
      }
      store.upsertBooking({
        ...booking,
        startIso: movedStart,
        endIso: movedEnd,
        status: "rescheduled",
      });
      const call = store.listCalls().find((c) => c.bookingId === booking.bookingId);
      if (call) {
        call.bookingStartIso = movedStart;
        call.bookingEndIso = movedEnd;
        call.reminderSent = false;
        store.upsertCall(call);
        await dispatchJobWebhook({
          config: runtime.config,
          record: call,
          event: "reschedule",
          dryRun: process.env.DRY_RUN !== "false",
          onDryRun: (summary, payload) =>
            store.logIntegration({ clientId: runtime.clientId, kind: "webhook", summary, payload }),
        });
      }
      await runtime.sms.sendSms({
        to: from,
        body: `${runtime.config.companyName}: Your booking has been moved to ${chosen.label}. Reply CANCEL if you need to cancel.`,
        purpose: "caller_confirmation",
      });
      res.json({ accepted: true, moved: true, bookingId: booking.bookingId, startIso: movedStart });
      return;
    }
    const result = modeManager.handleSmsOverrideCommand(
      from,
      body,
      runtime.config,
      nowProvider().getTime()
    );
    if (result.accepted) {
      await runtime.sms.sendSms({
        to: from,
        body: result.reply,
        purpose: "override_reply",
        nowMs: nowProvider().getTime(),
      });
    }
    res.json(result);
  });

  const uploadConfigForCall = (callSid: string): ResolvedConfig => {
    const record = store.getCall(callSid);
    if (record?.clientId) {
      const client = store.getClient(record.clientId);
      if (client) return runtimeForClient(client).config;
    }
    return runtimeFromCallSid(callSid).config;
  };

  // 8. Mobile-Friendly Caller Photo & Postcode/Address Upload Page
  app.get("/upload/:callSid", (req, res) => {
    const callSid = String(req.params.callSid ?? "").slice(0, 80);
    const callConfig = uploadConfigForCall(callSid);
    const mode = req.query.mode === "postcode" ? "postcode" : "photo";
    const promptText =
      mode === "postcode"
        ? "Pop your UK postcode and address below (and any helpful photo if you have one):"
        : callConfig.pack.photoUploadPrompt ??
          "Upload a photo or helpful notes ahead of your appointment:";

    const html = `<!doctype html>
<html lang="en-GB">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escHtml(callConfig.companyName)} — Upload Photo &amp; Details</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 20px; background: #f5f7fa; color: #1a202c; }
    .card { max-width: 480px; margin: 0 auto; background: #fff; border-radius: 12px; padding: 22px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { color: #4a5568; font-size: 14px; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 14px 0 6px; }
    input[type="text"], textarea, input[type="file"] { width: 100%; box-sizing: border-box; padding: 10px; border: 1px solid #cbd5e0; border-radius: 8px; font-size: 15px; }
    button { margin-top: 18px; width: 100%; padding: 12px; background: #2b6cb0; color: #fff; border: 0; border-radius: 8px; font-size: 16px; font-weight: 600; cursor: pointer; }
    #status { margin-top: 12px; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escHtml(callConfig.companyName)}</h1>
    <p>${escHtml(promptText)}</p>
    <form id="uploadForm" method="POST" action="/upload/${encodeURIComponent(callSid)}">
      <label for="postcode">UK Postcode (optional)</label>
      <input id="postcode" name="postcode" type="text" placeholder="e.g. TQ1 4AE" />
      <label for="address">Street Address (optional)</label>
      <input id="address" name="address" type="text" placeholder="e.g. 14 High Street" />
      <label for="photo">Photo (optional, max 2 MB)</label>
      <input id="photo" name="photo" type="file" accept="image/*" />
      <label for="note">Extra Notes (optional)</label>
      <textarea id="note" name="note" rows="3" placeholder="Fault code, boiler model, or access info"></textarea>
      <button type="submit">Send to ${escHtml(callConfig.ownerName)}</button>
      <div id="status"></div>
    </form>
  </div>
  <script>
    const form = document.getElementById("uploadForm");
    const status = document.getElementById("status");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      status.textContent = "Uploading...";
      const fileInput = document.getElementById("photo");
      const file = fileInput.files && fileInput.files[0];
      let dataBase64, filename, mimeType;
      if (file) {
        if (file.size > 2 * 1024 * 1024) {
          status.textContent = "Photo is over 2 MB — please choose a smaller image.";
          return;
        }
        filename = file.name;
        mimeType = file.type || "image/jpeg";
        dataBase64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || "").split(",")[1] || "");
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
      }
      const res = await fetch(form.action, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          postcode: document.getElementById("postcode").value,
          address: document.getElementById("address").value,
          note: document.getElementById("note").value,
          filename,
          mimeType,
          dataBase64,
        }),
      });
      const json = await res.json();
      status.textContent = res.ok ? "Thanks! Your details have been attached to your job." : (json.error || "Upload failed");
    });
  </script>
</body>
</html>`;
    res.type("text/html").send(html);
  });

  app.post("/upload/:callSid", (req, res) => {
    const callSid = String(req.params.callSid ?? "").trim();
    if (!callSid || callSid.length > 100) {
      res.status(400).json({ error: "Invalid callSid" });
      return;
    }
    const callConfig = uploadConfigForCall(callSid);

    const body = (req.body ?? {}) as {
      filename?: string;
      mimeType?: string;
      dataBase64?: string;
      note?: string;
      postcode?: string;
      address?: string;
    };

    let photoRecord: UploadedPhotoRecord | undefined;
    if (body.dataBase64 || body.filename) {
      const mimeType = String(body.mimeType ?? "image/jpeg").trim().toLowerCase();
      if (!mimeType.startsWith("image/")) {
        res.status(400).json({ error: "Only image uploads are supported" });
        return;
      }
      const cleanB64 = String(body.dataBase64 ?? "").replace(/^data:[^;]+;base64,/, "").trim();
      const approxBytes = Math.floor((cleanB64.length * 3) / 4);
      if (approxBytes > MAX_PHOTO_BYTES) {
        res.status(413).json({ error: "Image exceeds 2 MB limit" });
        return;
      }
      const safeName = String(body.filename ?? "upload.jpg").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
      photoRecord = {
        id: `photo_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        filename: safeName,
        mimeType,
        sizeBytes: approxBytes,
        uploadedAt: nowProvider().toISOString(),
        note: body.note ? String(body.note).slice(0, 300) : undefined,
        // Store compact preview only when small (<64KB) so store stays lightweight
        dataUrlPreview: approxBytes <= 65536 && cleanB64 ? `data:${mimeType};base64,${cleanB64}` : undefined,
      };
    }

    let record = store.getCall(callSid);
    if (!record) {
      record = {
        callSid,
        callerPhone: "unknown",
        startedAt: nowProvider().toISOString(),
        durationSeconds: 0,
        category: "Callback Needed",
        safetyAlerts: [],
        extractedFields: {},
        booked: false,
        transcript: [],
        smsSentIds: [],
        fsmSynced: false,
        estimatedCostGbp: 0,
      };
    }

    if (photoRecord) {
      record.uploadedPhotos = [...(record.uploadedPhotos ?? []), photoRecord];
    }

    if (body.postcode && String(body.postcode).trim()) {
      const pc = checkPostcodeServiceArea(String(body.postcode).trim(), callConfig.postcodeRouting);
      if (pc.normalisedPostcode) {
        record.postcode = pc.normalisedPostcode;
        record.postcodeZone = pc.zone;
        record.extractedFields.postcode = pc.normalisedPostcode;
      }
    }

    if (body.address && String(body.address).trim()) {
      record.extractedFields.address = String(body.address).trim().slice(0, 160);
    }

    if (body.note && String(body.note).trim()) {
      record.extractedFields.uploadNote = String(body.note).trim().slice(0, 300);
    }

    store.upsertCall(record);
    res.json({
      ok: true,
      callSid,
      photoCount: record.uploadedPhotos?.length ?? 0,
      postcode: record.postcode ?? null,
      address: record.extractedFields.address ?? null,
      photo: photoRecord ?? null,
    });
  });

  // 9. 1-Click Website URL Knowledge Importer (Admin-only, SSRF-protected, Draft-only)
  app.post("/api/setup/import-url", async (req, res) => {
    const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
    if (!rawUrl) {
      res.status(400).json({ error: "Missing 'url' in request body" });
      return;
    }

    try {
      const draft = await importWebsiteKnowledge(rawUrl, opts.urlImporterOptions);
      res.json(draft);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to import website";
      res.status(400).json({ error: message });
    }
  });

  // 9b. HVAC Business Claude Hub (draft-only; admin-protected via adminPaths)
  const businessHub = opts.businessHub ?? new BusinessClaudeHub(opts.businessHubOptions);
  const hubBody = (req: Request): Record<string, unknown> =>
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};

  app.get("/api/claude/status", (_req, res) => {
    res.json(businessHub.getStatus());
  });

  app.post("/api/claude/email-draft", async (req, res) => {
    res.json(await businessHub.draftMailerLiteEmail(hubBody(req)));
  });

  app.post("/api/claude/quote-draft", async (req, res) => {
    res.json(await businessHub.draftShopifyQuote(hubBody(req)));
  });

  app.post("/api/claude/social-draft", async (req, res) => {
    res.json(await businessHub.draftBufferSocialPost(hubBody(req)));
  });

  app.post("/api/claude/ads-summary", async (req, res) => {
    res.json(await businessHub.summarizeGoogleAds(hubBody(req)));
  });

  const clientBody = (req: Request): Record<string, unknown> =>
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};

  const saveSecretsFromBody = (clientId: string, body: Record<string, unknown>) => {
    const next: { servicem8ApiKey?: string; jobberAccessToken?: string; poweredNowApiKey?: string } = {};
    if (typeof body.servicem8ApiKey === "string" && body.servicem8ApiKey.trim()) {
      next.servicem8ApiKey = body.servicem8ApiKey.trim();
    }
    if (typeof body.jobberAccessToken === "string" && body.jobberAccessToken.trim()) {
      next.jobberAccessToken = body.jobberAccessToken.trim();
    }
    if (typeof body.poweredNowApiKey === "string" && body.poweredNowApiKey.trim()) {
      next.poweredNowApiKey = body.poweredNowApiKey.trim();
    }
    if (Object.keys(next).length > 0) store.saveClientSecrets(clientId, next);
  };

  const sendClientError = (res: Response, err: unknown) => {
    if (err instanceof ClientValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : "Could not save that client.";
    res.status(400).json({ error: message });
  };

  const assertDedicatedNumber = (twilioNumber: string | undefined, exceptClientId?: string) => {
    if (!twilioNumber) return;
    if (phonesMatch(twilioNumber, sharedDemoNumber)) {
      throw new ClientValidationError(
        "That number is the shared demo line. Leave this blank until they have their own UK Twilio number."
      );
    }
    if (store.dedicatedNumberTaken(twilioNumber, exceptClientId)) {
      throw new ClientValidationError("That Twilio number is already assigned to another client.");
    }
  };

  // 10. Multi-client admin APIs
  app.get("/api/clients", (req, res) => {
    const origin = requestOrigin(req, config.publicBaseUrl);
    res.json({
      clients: store.listClients(),
      activeDemoClientId: store.getActiveDemoClientId(),
      presets: TRADE_PRESETS.map((p) => ({
        id: p.id,
        label: p.label,
        industryPack: p.industryPack,
        openingHours: p.openingHours,
        greeting: p.greeting,
        services: p.services,
      })),
      webhooks: webhookUrls(origin),
      goLive: store.listClients().map((client) => ({
        clientId: client.id,
        steps: buildGoLiveChecklist({
          client,
          calls: store.listCalls(),
          calendarConnected: Boolean(store.getCalendarConnection(client.id)),
        }),
        forwarding: forwardingForClient({
          client,
          demoNumber: sharedDemoNumber,
          activeDemoClientId: store.getActiveDemoClientId(),
        }),
      })),
      invites: store.listSelfSetupInvites().map((invite) => ({
        id: invite.id,
        clientId: invite.clientId,
        expiresAt: invite.expiresAt,
        revokedAt: invite.revokedAt ?? null,
        submittedAt: invite.submittedAt ?? null,
        active: inviteIsActive(invite, nowProvider()),
      })),
      calendar: store.listClients().map((client) => ({
        clientId: client.id,
        connected: Boolean(store.getCalendarConnection(client.id)),
        provider: store.getCalendarConnection(client.id)?.provider ?? client.config.calendar.provider,
        googleReady: Boolean(googleOAuthConfig()),
        outlookReady: Boolean(microsoftOAuthConfig()),
        secrets: store.clientSecretFlags(client.id),
      })),
    });
  });

  app.get("/api/clients/presets", (_req, res) => {
    res.json({ presets: TRADE_PRESETS });
  });

  app.post("/api/clients", (req, res) => {
    try {
      const body = clientBody(req);
      const dedicated = optionalDedicatedNumber(body.twilioNumber);
      assertDedicatedNumber(dedicated);
      const company = hydrateCompanyConfig({
        input: body,
        template: templateCompany,
        sharedTwilioNumber: dedicated ?? sharedDemoNumber,
      });
      const nowIso = nowProvider().toISOString();
      const profile: ClientProfile = applyClientGuardFields(
        {
          id: `client_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          twilioNumber: dedicated,
          productTier: parseProductTier(body.productTier),
          isDefault: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          config: company,
        },
        body
      );
      store.upsertClient(profile);
      saveSecretsFromBody(profile.id, body);
      invalidateRuntime(profile.id);
      res.status(201).json({ client: profile });
    } catch (err) {
      sendClientError(res, err);
    }
  });

  app.put("/api/clients/:id", (req, res) => {
    try {
      const existing = store.getClient(String(req.params.id ?? ""));
      if (!existing) {
        res.status(404).json({ error: "That client could not be found." });
        return;
      }
      const body = clientBody(req);
      let dedicated = existing.twilioNumber;
      if (body.twilioNumber !== undefined) {
        dedicated = optionalDedicatedNumber(body.twilioNumber);
        assertDedicatedNumber(dedicated, existing.id);
      }
      const company: CompanyConfig = hydrateCompanyConfig({
        input: body,
        template: templateCompany,
        existing: existing.config,
        sharedTwilioNumber: dedicated ?? sharedDemoNumber,
      });
      const updated: ClientProfile = applyClientGuardFields(
        {
          ...existing,
          twilioNumber: dedicated,
          productTier:
            body.productTier !== undefined
              ? parseProductTier(body.productTier)
              : existing.productTier ?? "ai_receptionist",
          updatedAt: nowProvider().toISOString(),
          config: company,
        },
        body,
        existing
      );
      updated.onboardingStatus = existing.onboardingStatus;
      updated.reviewStatus = existing.reviewStatus;
      updated.wizardProgress = existing.wizardProgress;
      updated.wentLiveAt = existing.wentLiveAt;
      store.upsertClient(updated);
      saveSecretsFromBody(updated.id, body);
      invalidateRuntime(updated.id);
      res.json({ client: updated });
    } catch (err) {
      sendClientError(res, err);
    }
  });

  app.delete("/api/clients/:id", (req, res) => {
    const result = store.deleteClient(String(req.params.id ?? ""));
    if (!result.ok) {
      const status = result.error.includes("could not be found") ? 404 : 400;
      res.status(status).json({ error: result.error });
      return;
    }
    invalidateRuntime(String(req.params.id ?? ""));
    res.json({ ok: true, activeDemoClientId: store.getActiveDemoClientId() });
  });

  app.get("/api/clients/:id/roi", (req, res) => {
    const client = store.getClient(String(req.params.id ?? ""));
    if (!client) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    const monthKey =
      typeof req.query.month === "string" && /^\d{4}-\d{2}$/.test(req.query.month)
        ? req.query.month
        : nowProvider().toISOString().slice(0, 7);
    res.json(
      calculateClientRoi({
        client,
        calls: store.listCalls(),
        defaultClientId: DEFAULT_CLIENT_ID,
        now: nowProvider(),
        monthKey,
      })
    );
  });

  app.post("/api/clients/:id/block-spam", (req, res) => {
    const client = store.getClient(String(req.params.id ?? ""));
    if (!client) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    const body = clientBody(req);
    const phone = normaliseUkPhoneToE164(body.phone ?? body.callerPhone);
    if (!phone) {
      res.status(400).json({ error: "Please enter a valid UK phone number to block." });
      return;
    }
    const updated = store.addSpamNumber(client.id, phone);
    invalidateRuntime(client.id);
    res.json({ client: updated, blocked: phone });
  });

  app.post("/api/clients/:id/unblock-spam", (req, res) => {
    const client = store.getClient(String(req.params.id ?? ""));
    if (!client) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    const body = clientBody(req);
    const phone = normaliseUkPhoneToE164(body.phone ?? body.callerPhone);
    if (!phone) {
      res.status(400).json({ error: "Please enter a valid UK phone number to unblock." });
      return;
    }
    const updated = store.removeSpamNumber(client.id, phone);
    invalidateRuntime(client.id);
    res.json({ client: updated, unblocked: phone });
  });

  app.post("/api/calls/:callSid/block-spam", (req, res) => {
    const call = store.getCall(String(req.params.callSid ?? ""));
    if (!call) {
      res.status(404).json({ error: "That call could not be found." });
      return;
    }
    const clientId = call.clientId ?? store.getDefaultClient()?.id;
    if (!clientId) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    const updated = store.addSpamNumber(clientId, call.callerPhone);
    if (!updated) {
      res.status(400).json({ error: "Please enter a valid UK phone number to block." });
      return;
    }
    call.spamBlocked = true;
    if (call.category !== "Spam") call.category = "spam_blocked";
    call.priorityEscalation = false;
    call.callerSentiment = "calm";
    call.angerLevel = "calm";
    call.deescalationTriggered = false;
    call.ownerSummarySms = undefined;
    call.unbookedReason = "Number blocked as spam";
    store.upsertCall(call);
    invalidateRuntime(clientId);
    res.json({ client: updated, call, blocked: updated.spamBlocklist });
  });

  app.post("/api/clients/:id/set-demo", (req, res) => {
    const client = store.getClient(String(req.params.id ?? ""));
    if (!client) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    store.setActiveDemoClientId(client.id);
    res.json({
      ok: true,
      activeDemoClientId: client.id,
      companyName: client.config.companyName,
    });
  });

  // 11. Dashboard & Compliance APIs (SAR Export/Delete, 90-day Retention Purge, Spend Status)
  app.get("/api/calls", (req, res) => {
    const category = req.query.category ? String(req.query.category) : undefined;
    const q = req.query.q ? String(req.query.q) : "";
    res.json({ calls: store.listCalls(category).filter((call) => callMatchesSearch(call, q)) });
  });

  app.get("/api/export/calls.csv", (_req, res) => {
    res.type("text/csv").send(callLogToCsv(store.listCalls()));
  });

  app.get("/api/callbacks", (_req, res) => {
    res.json({ callbacks: store.listCallbackQueue() });
  });

  app.post("/api/callbacks/:id", (req, res) => {
    const item = store.listCallbackQueue().find((row) => row.id === String(req.params.id ?? ""));
    if (!item) {
      res.status(404).json({ error: "That callback could not be found." });
      return;
    }
    const body = clientBody(req);
    const updated = store.upsertCallback({
      ...item,
      status: body.status === "done" || body.status === "scheduled" || body.status === "cancelled" ? body.status : item.status,
      scheduledFor: typeof body.scheduledFor === "string" ? body.scheduledFor : item.scheduledFor,
      updatedAt: nowProvider().toISOString(),
    });
    res.json({ callback: updated });
  });

  app.post("/api/calls/:callSid/review-request", async (req, res) => {
    const call = store.getCall(String(req.params.callSid ?? ""));
    if (!call) {
      res.status(404).json({ error: "That call could not be found." });
      return;
    }
    const runtime = runtimeFromCallSid(call.callSid);
    const extras = clientExtras(runtime.config);
    const reviewUrl = extras.reviewUrl || extras.stripePaymentLinkUrl || `${runtime.config.publicBaseUrl}/dashboard`;
    const template = extras.reviewRequestMessage || "{{companyName}}: Thanks for choosing us. If you have a moment, a short review would really help: {{reviewUrl}}";
    const body = template.replace("{{companyName}}", runtime.config.companyName).replace("{{reviewUrl}}", reviewUrl);
    const sent = await runtime.sms.sendSms({
      to: call.callerPhone,
      body,
      purpose: "review_request",
    });
    call.smsSentIds = [...(call.smsSentIds ?? []), sent.id];
    store.upsertCall(call);
    res.json({ ok: true, dryRun: sent.dryRun, channel: sent.channel ?? "sms" });
  });

  const runReminders = () =>
    runDueReminders({
      store,
      nowMs: nowProvider().getTime(),
      runtimeForCall: (callSid) => runtimeFromCallSid(callSid),
    });

  app.post("/api/reminders/run", async (_req, res) => {
    res.json({ ok: true, ...(await runReminders()) });
  });

  app.get("/api/clients/:id/golive", (req, res) => {
    const client = store.getClient(String(req.params.id ?? ""));
    if (!client) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    const seconds = client.config.extras?.ringFirstSeconds ?? 20;
    const forwarding = forwardingForClient({
      client,
      demoNumber: sharedDemoNumber,
      activeDemoClientId: store.getActiveDemoClientId(),
      seconds,
    });
    const steps = buildGoLiveChecklist({
      client,
      calls: store.listCalls(),
      calendarConnected: Boolean(store.getCalendarConnection(client.id)),
    });
    res.json({
      clientId: client.id,
      status: clientIsLive(client) ? "live" : "draft",
      reviewStatus: client.reviewStatus ?? null,
      needsOwnNumber: forwarding.needsOwnNumber === true,
      steps,
      forwarding,
    });
  });

  app.post("/api/clients/:id/golive/forwarding", (req, res) => {
    const client = store.getClient(String(req.params.id ?? ""));
    if (!client) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    const body = clientBody(req);
    client.goLive = {
      ...(client.goLive ?? {}),
      forwardingConfirmed: body.confirmed !== false && body.confirmed !== "false",
    };
    client.updatedAt = nowProvider().toISOString();
    store.upsertClient(client);
    res.json({ client, steps: buildGoLiveChecklist({ client, calls: store.listCalls() }) });
  });

  app.post("/api/clients/:id/send-setup-link", async (req, res) => {
    const client = store.getClient(String(req.params.id ?? ""));
    if (!client) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    const token = client.goLive?.setupToken || crypto.randomBytes(12).toString("hex");
    const origin = requestOrigin(req, config.publicBaseUrl);
    const setupUrl = `${origin}/setup/${token}`;
    client.goLive = {
      ...(client.goLive ?? {}),
      setupToken: token,
      setupLinkSentAt: nowProvider().toISOString(),
    };
    store.upsertClient(client);
    const body = clientBody(req);
    const channel = String(body.channel ?? "sms").toLowerCase();
    const runtime = runtimeForClient(client);
    let smsDryRun = true;
    if (channel !== "email") {
      const sms = await runtime.sms.sendSms({
        to: client.config.ownerMobile,
        body: `${client.config.companyName}: Your go-live steps are here: ${setupUrl}`,
        purpose: "setup_link",
      });
      smsDryRun = sms.dryRun;
    }
    const email = client.config.extras?.ownerEmail;
    let emailDryRun = true;
    if (email && channel !== "sms") {
      store.logIntegration({
        clientId: client.id,
        kind: "email",
        summary: `Would email setup link to ${email}`,
        payload: { to: email, setupUrl },
      });
    } else if (email && channel === "sms") {
      store.logIntegration({
        clientId: client.id,
        kind: "email",
        summary: `Would email setup link to ${email}`,
        payload: { to: email, setupUrl },
      });
    }
    if (channel === "email" && !email) {
      res.status(400).json({ error: "Please add the owner's email address before sending the setup link by email." });
      return;
    }
    const smsAttempted = channel !== "email";
    const emailAttempted = Boolean(email) && channel !== "sms";
    res.json({
      ok: true,
      setupUrl,
      smsDryRun: smsAttempted ? smsDryRun : true,
      smsSent: smsAttempted && !smsDryRun,
      smsStatus: !smsAttempted ? "not_requested" : smsDryRun ? "dry_run" : "sent",
      emailDryRun: true,
      emailed: false,
      emailDelivered: false,
      emailStatus: emailAttempted ? "not_delivered" : email ? "not_requested" : "no_email",
      emailMessage: emailAttempted
        ? "No email provider is configured, so the setup link was not emailed. The link is still available to copy."
        : undefined,
    });
  });

  app.get("/setup/:token", (req, res) => {
    const token = String(req.params.token ?? "");
    const client = store.listClients().find((row) => row.goLive?.setupToken === token);
    if (!client) {
      res.status(404).type("text/html").send("<p>That setup link is not valid.</p>");
      return;
    }
    const number = client.twilioNumber || sharedDemoNumber;
    const steps = buildGoLiveChecklist({
      client,
      calls: store.listCalls(),
      calendarConnected: Boolean(store.getCalendarConnection(client.id)),
    });
    const html = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(client.config.companyName)} setup</title>
      <style>body{font-family:system-ui,sans-serif;margin:0;padding:16px;background:#f5f7fa;color:#1a202c} .golive-card{background:#fff;border-radius:12px;padding:16px} .golive-list{padding-left:18px} .golive-step{margin:10px 0} .muted{color:#4a5568} .forward-row{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;border-top:1px solid #e2e8f0;padding:12px 0} .btn-row{display:flex;flex-wrap:wrap;gap:8px} .btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:12px 14px;border-radius:8px;background:#edf2f7;text-decoration:none;color:#1a202c;font-weight:600;border:0} .btn-primary{background:#2b6cb0;color:#fff} .btn-copy{background:#2c5282;color:#fff} code{font-size:16px;word-break:break-all} @media(max-width:720px){body{padding:12px} .btn{width:100%;box-sizing:border-box}}</style></head><body>
      <h1>${escHtml(client.config.companyName)}</h1>
      ${renderGoLiveHtml({ client, steps, guide: buildForwardingGuide(number, 20) })}
      <script>document.body.addEventListener("click", async (e) => { const btn = e.target.closest("[data-copy]"); if (!btn) return; try { await navigator.clipboard.writeText(btn.dataset.copy); btn.textContent = "Copied"; } catch { prompt("Copy this code", btn.dataset.copy); } });</script>
      </body></html>`;
    res.type("text/html").send(html);
  });

  const oauthStart = (provider: "google" | "outlook") => (req: Request, res: Response) => {
    const clientId = String(req.query.clientId ?? "");
    const client = store.getClient(clientId);
    if (!client) {
      res.status(404).type("text/html").send("<p>Save the client first, then connect the calendar.</p>");
      return;
    }
    const oauth = provider === "google" ? googleOAuthConfig() : microsoftOAuthConfig();
    if (!oauth) {
      res.type("text/html").send(`<p>${oauthSetupMessage(provider)}</p>`);
      return;
    }
    const state = newOAuthState();
    store.saveOAuthPending({
      state,
      clientId,
      provider,
      createdAt: nowProvider().toISOString(),
    });
    const redirectUri = oauthRedirectUri(requestOrigin(req, config.publicBaseUrl), provider);
    const url =
      provider === "google"
        ? buildGoogleAuthUrl({ clientId: oauth.clientId, redirectUri, state })
        : buildMicrosoftAuthUrl({ clientId: oauth.clientId, redirectUri, state });
    res.redirect(url);
  };

  const oauthCallback = (provider: "google" | "outlook") => async (req: Request, res: Response) => {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const pending = store.takeOAuthPending(state);
    if (!pending || pending.provider !== provider || !code) {
      res.status(400).type("text/html").send("<p>Calendar connection could not be completed. Please try again from the dashboard.</p>");
      return;
    }
    const oauth = provider === "google" ? googleOAuthConfig() : microsoftOAuthConfig();
    if (!oauth) {
      res.type("text/html").send(`<p>${oauthSetupMessage(provider)}</p>`);
      return;
    }
    try {
      const redirectUri = oauthRedirectUri(requestOrigin(req, config.publicBaseUrl), provider);
      const tokens =
        provider === "google"
          ? await exchangeGoogleCode({ code, redirectUri, config: oauth })
          : await exchangeMicrosoftCode({ code, redirectUri, config: oauth });
      const client = store.getClient(pending.clientId);
      const connection = connectionFromTokens({
        clientId: pending.clientId,
        provider,
        calendarId: client?.config.calendar.calendarId || "primary",
        tokens,
      });
      if (!connection) {
        res.status(400).type("text/html").send("<p>The calendar provider did not return a refresh token. Please reconnect and allow offline access.</p>");
        return;
      }
      store.saveCalendarConnection(connection);
      if (client) {
        client.config.calendar.provider = provider;
        client.updatedAt = nowProvider().toISOString();
        store.upsertClient(client);
        invalidateRuntime(client.id);
      }
      if (pending.selfSetupToken) {
        res.type("text/html").send("<p>Calendar connected. You can close this tab and return to your setup page.</p>");
        return;
      }
      res.type("text/html").send("<p>Calendar connected. You can close this tab and return to the dashboard.</p>");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Calendar connection failed";
      res.status(400).type("text/html").send(`<p>${message}</p>`);
    }
  };

  app.get("/oauth/google/start", oauthStart("google"));
  app.get("/oauth/microsoft/start", oauthStart("outlook"));
  app.get("/oauth/google/callback", oauthCallback("google"));
  app.get("/oauth/microsoft/callback", oauthCallback("outlook"));

  app.get("/api/unbooked-leads", (_req, res) => {
    res.json({ leads: store.getUnbookedLeads() });
  });

  app.get("/api/spend", (_req, res) => {
    res.json(store.getSpendStatus(nowProvider()));
  });

  app.get("/api/sar/:phone", (req, res) => {
    res.json(store.exportCallerData(req.params.phone));
  });

  app.delete("/api/sar/:phone", (req, res) => {
    res.json(store.deleteCallerData(req.params.phone));
  });

  app.post("/api/retention/purge", (_req, res) => {
    res.json(store.runRetentionPurge(nowProvider().getTime()));
  });

  const demoNumberDisplay = "07427 135 413";
  const selfSetupLimiter = new SlidingWindowLimiter(selfSetupRateLimit(), 10 * 60_000);

  const ensureSetupToken = (client: ClientProfile): ClientProfile => {
    if (client.goLive?.setupToken) return client;
    client.goLive = { ...(client.goLive ?? {}), setupToken: newSetupToken() };
    store.upsertClient(client);
    return client;
  };

  const saveOnboardingClient = (params: {
    body: Record<string, unknown>;
    existing?: ClientProfile;
    forceDraft?: boolean;
  }): { client: ClientProfile; missing: ReturnType<typeof collectMissingFields> } => {
    const existing = params.existing;
    if (existing && existing.isDefault && params.forceDraft) {
      throw new ClientValidationError("The original default client is already live and cannot be turned into a draft.");
    }
    const progress = mergeWizardProgress(existing ? progressFromClient(existing) : undefined, params.body);
    if (params.body.ownerMobile !== undefined || params.body.ownerPhone !== undefined) {
      const problem = friendlyUkPhoneError(params.body.ownerMobile ?? params.body.ownerPhone, "owner's mobile number");
      if (problem && String(params.body.ownerMobile ?? params.body.ownerPhone ?? "").trim()) {
        throw new ClientValidationError(problem);
      }
    }
    if (params.body.transferNumber !== undefined && String(params.body.transferNumber ?? "").trim()) {
      const problem = friendlyUkPhoneError(params.body.transferNumber, "transfer number");
      if (problem) throw new ClientValidationError(problem);
    }
    const dedicated = optionalDedicatedNumber(progress.twilioNumber);
    assertDedicatedNumber(dedicated, existing?.id);
    const company = hydrateDraftConfig({
      progress,
      template: templateCompany,
      existing: existing?.config,
      sharedTwilioNumber: dedicated ?? sharedDemoNumber,
    });
    const nowIso = nowProvider().toISOString();
    const keepLive = existing ? clientIsLive(existing) && existing.onboardingStatus !== "draft" && !params.forceDraft : false;
    const profile: ClientProfile = applyClientGuardFields(
      {
        ...(existing ?? {
          id: `client_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          isDefault: false,
          createdAt: nowIso,
          productTier: parseProductTier(progress.productTier),
        }),
        twilioNumber: dedicated ?? existing?.twilioNumber,
        productTier: progress.productTier ? parseProductTier(progress.productTier) : existing?.productTier ?? "ai_receptionist",
        updatedAt: nowIso,
        config: company,
        onboardingStatus: keepLive ? existing?.onboardingStatus ?? "live" : "draft",
        reviewStatus: existing?.reviewStatus,
        wizardProgress: progress,
        wentLiveAt: existing?.wentLiveAt,
        goLive: existing?.goLive,
      } as ClientProfile,
      params.body,
      existing
    );
    const missing = collectMissingFields(progress);
    if (missing.length === 0) {
      ensureSetupToken(profile);
    }
    store.upsertClient(profile);
    invalidateRuntime(profile.id);
    return { client: store.getClient(profile.id)!, missing };
  };

  const onboardingResponse = (req: Request, client: ClientProfile, missing: ReturnType<typeof collectMissingFields>) => {
    const origin = requestOrigin(req, config.publicBaseUrl);
    const complete = missing.length === 0;
    const ready = complete ? ensureSetupToken(client) : client;
    const payload = complete
      ? buildOnboardingCompletePayload({
          client: ready,
          origin,
          demoNumber: sharedDemoNumber,
          demoDisplay: demoNumberDisplay,
          activeDemoClientId: store.getActiveDemoClientId(),
        })
      : undefined;
    return {
      ok: true,
      complete,
      status: clientIsLive(ready) ? "live" : "draft",
      reviewStatus: ready.reviewStatus ?? null,
      clientId: ready.id,
      missing,
      client: ready,
      ...(payload ?? {}),
    };
  };

  const invitePublicUrl = (req: Request, token: string) =>
    `${requestOrigin(req, config.publicBaseUrl)}/self-setup/${token}`;

  const createInviteForClient = (client: ClientProfile, hours?: number): SelfSetupInvite => {
    const now = nowProvider();
    store.revokeInvitesForClient(client.id, now.toISOString());
    const invite: SelfSetupInvite = {
      id: `invite_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      token: newInviteToken(),
      clientId: client.id,
      createdAt: now.toISOString(),
      expiresAt: inviteExpiryIso(now, hours && hours > 0 ? hours : DEFAULT_INVITE_HOURS),
    };
    store.saveSelfSetupInvite(invite);
    return invite;
  };

  const readActiveInvite = (token: string): { invite: SelfSetupInvite; client: ClientProfile } | { error: string; status: number } => {
    const invite = store.getSelfSetupInviteByToken(token);
    if (!invite) return { error: "That setup link is not valid.", status: 404 };
    if (invite.revokedAt) return { error: "That setup link has been cancelled. Please ask for a new one.", status: 410 };
    if (!inviteIsActive(invite, nowProvider())) {
      return { error: "That setup link has expired. Please ask for a new one.", status: 410 };
    }
    const client = store.getClient(invite.clientId);
    if (!client) return { error: "That setup link is not valid.", status: 404 };
    return { invite, client };
  };

  const guardSelfSetup = (req: Request, res: Response): boolean => {
    const ip = requestIp(req.headers as Record<string, unknown>, req.ip || "unknown");
    const token = String(req.params.token ?? "");
    if (!selfSetupLimiter.allow(`ip:${ip}`) || (token && !selfSetupLimiter.allow(`token:${token}`))) {
      res.status(429).json({ error: "Please wait a few minutes before trying that setup link again." });
      return false;
    }
    return true;
  };

  app.post("/api/onboard", async (req, res) => {
    try {
      const body = clientBody(req);
      const existingId = String(body.clientId ?? "").trim();
      const existing = existingId ? store.getClient(existingId) : undefined;
      if (existingId && !existing) {
        res.status(404).json({ error: "That client could not be found." });
        return;
      }
      const saved = saveOnboardingClient({ body, existing, forceDraft: !existing || existing.onboardingStatus === "draft" });
      let invitePayload: Record<string, unknown> | undefined;
      if (body.createSelfSetupInvite === true || body.selfSetupInvite === true) {
        const hours = Number(body.expiresInHours);
        const invite = createInviteForClient(saved.client, Number.isFinite(hours) ? hours : undefined);
        const inviteUrl = invitePublicUrl(req, invite.token);
        if (body.sendInvite === true || body.invitePhone || body.inviteEmail) {
          const phone = normaliseUkPhoneToE164(body.invitePhone ?? saved.client.config.ownerMobile);
          if (phone && String(body.invitePhone ?? "").trim()) {
            const runtime = runtimeForClient(saved.client);
            await runtime.sms.sendSms({
              to: phone,
              body: `Please set up your receptionist here: ${inviteUrl}`,
              purpose: "setup_link",
            });
            invite.sentToPhone = phone;
          }
          const email = String(body.inviteEmail ?? saved.client.config.extras?.ownerEmail ?? "").trim();
          if (email) {
            store.logIntegration({
              clientId: saved.client.id,
              kind: "email",
              summary: `Would email self-setup invite to ${email}`,
              payload: { to: email, inviteUrl },
            });
            invite.sentToEmail = email;
          }
          store.saveSelfSetupInvite(invite);
        }
        invitePayload = {
          inviteId: invite.id,
          inviteUrl,
          expiresAt: invite.expiresAt,
        };
      }
      res.status(existing ? 200 : 201).json({ ...onboardingResponse(req, saved.client, saved.missing), ...invitePayload });
    } catch (err) {
      sendClientError(res, err);
    }
  });

  app.get("/api/onboard/invites", (_req, res) => {
    res.json({
      invites: store.listSelfSetupInvites().map((invite) => ({
        id: invite.id,
        clientId: invite.clientId,
        createdAt: invite.createdAt,
        expiresAt: invite.expiresAt,
        revokedAt: invite.revokedAt ?? null,
        submittedAt: invite.submittedAt ?? null,
        active: inviteIsActive(invite, nowProvider()),
      })),
    });
  });

  app.post("/api/onboard/invites", async (req, res) => {
    try {
      const body = clientBody(req);
      let client = body.clientId ? store.getClient(String(body.clientId)) : undefined;
      if (body.clientId && !client) {
        res.status(404).json({ error: "That client could not be found." });
        return;
      }
      if (!client) {
        const saved = saveOnboardingClient({
          body: { companyName: body.companyName || "New client", preset: body.preset || "general-shop" },
          forceDraft: true,
        });
        client = saved.client;
      } else if (clientIsLive(client) && client.onboardingStatus !== "draft") {
        // Existing live clients can still receive a self-setup invite for edits, but stay live until Peter decides.
      }
      if (!clientIsLive(client) || client.onboardingStatus === "draft") {
        client.onboardingStatus = "draft";
        store.upsertClient(client);
      }
      const hours = Number(body.expiresInHours);
      const invite = createInviteForClient(client, Number.isFinite(hours) ? hours : undefined);
      const inviteUrl = invitePublicUrl(req, invite.token);
      const phoneRaw = body.phone ?? body.invitePhone;
      if (phoneRaw) {
        const problem = friendlyUkPhoneError(phoneRaw, "mobile number");
        if (problem) {
          res.status(400).json({ error: problem });
          return;
        }
        const phone = normaliseUkPhoneToE164(phoneRaw)!;
        await runtimeForClient(client).sms.sendSms({
          to: phone,
          body: `Please set up your receptionist here: ${inviteUrl}`,
          purpose: "setup_link",
        });
        invite.sentToPhone = phone;
      }
      const email = String(body.email ?? body.inviteEmail ?? "").trim();
      if (email) {
        store.logIntegration({
          clientId: client.id,
          kind: "email",
          summary: `Would email self-setup invite to ${email}`,
          payload: { to: email, inviteUrl },
        });
        invite.sentToEmail = email;
      }
      store.saveSelfSetupInvite(invite);
      res.status(201).json({
        ok: true,
        clientId: client.id,
        inviteId: invite.id,
        inviteUrl,
        expiresAt: invite.expiresAt,
        status: clientIsLive(client) ? "live" : "draft",
      });
    } catch (err) {
      sendClientError(res, err);
    }
  });

  app.post("/api/onboard/invites/:id/revoke", (req, res) => {
    const invite = store.getSelfSetupInvite(String(req.params.id ?? ""));
    if (!invite) {
      res.status(404).json({ error: "That invite could not be found." });
      return;
    }
    invite.revokedAt = nowProvider().toISOString();
    store.saveSelfSetupInvite(invite);
    res.json({ ok: true, inviteId: invite.id, revokedAt: invite.revokedAt });
  });

  app.get("/api/onboard/:id", (req, res) => {
    const client = store.getClient(String(req.params.id ?? ""));
    if (!client) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    const missing = collectMissingFields(progressFromClient(client));
    res.json(onboardingResponse(req, client, missing));
  });

  app.post("/api/clients/:id/go-live", (req, res) => {
    const client = store.getClient(String(req.params.id ?? ""));
    if (!client) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    const missing = collectMissingFields(progressFromClient(client));
    if (missing.length > 0) {
      res.status(400).json({
        error: "Please finish the missing details before going live.",
        missing,
      });
      return;
    }
    const body = clientBody(req);
    const allowNoNumber = body.allowNoNumber === true || body.allowNoNumber === "true";
    if (!client.twilioNumber && !allowNoNumber) {
      res.status(400).json({
        error: "This client has no dedicated UK Twilio number. Add the number, or set allowNoNumber to true if they should go live on the shared demo line.",
        needsOwnNumber: true,
      });
      return;
    }
    client.onboardingStatus = "live";
    client.reviewStatus = undefined;
    client.wentLiveAt = nowProvider().toISOString();
    client.updatedAt = client.wentLiveAt;
    store.upsertClient(client);
    invalidateRuntime(client.id);
    res.json({
      ok: true,
      status: "live",
      clientId: client.id,
      client,
    });
  });

  app.post("/api/clients/:id/undo-go-live", (req, res) => {
    const client = store.getClient(String(req.params.id ?? ""));
    if (!client) {
      res.status(404).json({ error: "That client could not be found." });
      return;
    }
    if (client.isDefault) {
      res.status(400).json({ error: "The original default client stays live." });
      return;
    }
    if (client.onboardingStatus !== "live") {
      res.status(400).json({ error: "Only a client switched on with Go live can be undone." });
      return;
    }
    client.onboardingStatus = "draft";
    client.updatedAt = nowProvider().toISOString();
    store.upsertClient(client);
    invalidateRuntime(client.id);
    res.json({
      ok: true,
      status: "draft",
      clientId: client.id,
      client,
    });
  });

  app.get("/self-setup/:token", (req, res) => {
    if (!guardSelfSetup(req, res)) return;
    const result = readActiveInvite(String(req.params.token ?? ""));
    if ("error" in result) {
      res.status(result.status).type("text/html").send(renderSelfSetupHtml({ token: "", error: result.error }));
      return;
    }
    res.type("text/html").send(
      renderSelfSetupHtml({
        token: result.invite.token,
        companyName: result.client.config.companyName,
      })
    );
  });

  app.get("/api/self-setup/:token", (req, res) => {
    if (!guardSelfSetup(req, res)) return;
    const result = readActiveInvite(String(req.params.token ?? ""));
    if ("error" in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({
      ok: true,
      client: publicSelfSetupClient(result.client),
      presets: presetChoices(),
      calendarConnected: Boolean(store.getCalendarConnection(result.client.id)),
    });
  });

  app.post("/api/self-setup/:token", (req, res) => {
    if (!guardSelfSetup(req, res)) return;
    const result = readActiveInvite(String(req.params.token ?? ""));
    if ("error" in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    try {
      const body = clientBody(req);
      delete body.clientId;
      delete body.twilioNumber;
      const saved = saveOnboardingClient({
        body,
        existing: result.client,
        forceDraft: result.client.onboardingStatus === "draft" || !clientIsLive(result.client),
      });
      if (body.submit === true || body.submit === "true") {
        if (saved.missing.length > 0) {
          res.status(400).json({
            error: saved.missing[0]?.question || "Please finish the missing details.",
            missing: saved.missing,
            client: publicSelfSetupClient(saved.client),
          });
          return;
        }
        if (saved.client.onboardingStatus === "draft" || !clientIsLive(result.client)) {
          saved.client.onboardingStatus = "draft";
        }
        saved.client.reviewStatus = "awaiting_review";
        saved.client.updatedAt = nowProvider().toISOString();
        store.upsertClient(saved.client);
        result.invite.submittedAt = saved.client.updatedAt;
        store.saveSelfSetupInvite(result.invite);
      }
      res.json({
        ok: true,
        complete: saved.missing.length === 0,
        status: "draft",
        reviewStatus: saved.client.reviewStatus ?? null,
        missing: saved.missing,
        client: publicSelfSetupClient(saved.client),
      });
    } catch (err) {
      sendClientError(res, err);
    }
  });

  const selfSetupCalendarStart = (provider: "google" | "outlook") => (req: Request, res: Response) => {
    if (!guardSelfSetup(req, res)) return;
    const result = readActiveInvite(String(req.params.token ?? ""));
    if ("error" in result) {
      res.status(result.status).type("text/html").send(`<p>${result.error}</p>`);
      return;
    }
    const oauth = provider === "google" ? googleOAuthConfig() : microsoftOAuthConfig();
    if (!oauth) {
      res.type("text/html").send(`<p>${oauthSetupMessage(provider)}</p>`);
      return;
    }
    const state = newOAuthState();
    store.saveOAuthPending({
      state,
      clientId: result.client.id,
      provider,
      createdAt: nowProvider().toISOString(),
      selfSetupToken: result.invite.token,
    });
    const redirectUri = oauthRedirectUri(requestOrigin(req, config.publicBaseUrl), provider);
    const url =
      provider === "google"
        ? buildGoogleAuthUrl({ clientId: oauth.clientId, redirectUri, state })
        : buildMicrosoftAuthUrl({ clientId: oauth.clientId, redirectUri, state });
    res.redirect(url);
  };

  app.get("/self-setup/:token/calendar/google", selfSetupCalendarStart("google"));
  app.get("/self-setup/:token/calendar/outlook", selfSetupCalendarStart("outlook"));

  // 12. Laptop-friendly multi-client dashboard
  app.get("/dashboard", (req, res) => {
    const origin = requestOrigin(req, config.publicBaseUrl);
    const clients = store.listClients();
    const html = renderDashboardHtml({
      config,
      calls: store.listCalls(),
      unbookedLeads: store.getUnbookedLeads(),
      spend: store.getSpendStatus(nowProvider()),
      clients,
      activeDemoClientId: store.getActiveDemoClientId(),
      webhooks: webhookUrls(origin),
      demoNumberDisplay: "07427 135 413",
      roiReports: clients.map((client) =>
        calculateClientRoi({
          client,
          calls: store.listCalls(),
          defaultClientId: DEFAULT_CLIENT_ID,
          now: nowProvider(),
        })
      ),
      ownerAlertsDryRun: dryRun,
    });
    res.type("text/html").send(html);
  });

  const httpServer = http.createServer(app);
  const wss = attachConversationRelayWs({
    httpServer,
    config,
    orchestrator,
    modeManager,
    transferService,
    resolveRuntime: (msg) => {
      if (msg.customParameters?.clientId) {
        const client = store.getClient(msg.customParameters.clientId);
        if (client) {
          const runtime = runtimeForClient(client);
          if (msg.callSid) callClientMap.set(msg.callSid, runtime.clientId);
          return { ...runtime, client };
        }
      }
      if (msg.callSid && callClientMap.has(msg.callSid)) {
        const mapped = store.getClient(callClientMap.get(msg.callSid)!);
        if (mapped) return runtimeForClient(mapped);
      }
      const dialled = msg.to ?? msg.called;
      const resolved = store.resolveClientForCall(dialled, sharedDemoNumber);
      const runtime = runtimeForClient(resolved.client);
      if (msg.callSid) callClientMap.set(msg.callSid, runtime.clientId);
      return runtime;
    },
  });

  return {
    app,
    httpServer,
    wss,
    store,
    sms,
    calendar,
    fsm,
    modeManager,
    orchestrator,
    transferService,
    runReminders,
  };
}

// Keep path available for tests that resolve packs relative to repo root.
export const DEFAULT_PACKS_DIR = path.resolve("config/packs");
