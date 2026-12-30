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
  buildWarmTransferDecisionTwiml,
  buildWarmTransferWhisperTwiml,
} from "./twiml.js";
import type {
  ClientProfile,
  CompanyConfig,
  ResolvedConfig,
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
import { extractDialledNumber, normaliseUkPhoneToE164, phonesMatch } from "../clients/phone.js";
import { TRADE_PRESETS } from "../clients/presets.js";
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
      client.config.companyName === config.companyName;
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
      req.path === "/dashboard" && typeof req.query.token === "string" ? req.query.token : "";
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

  // 1. Primary Twilio Voice Incoming Webhook
  app.post("/twilio/voice/incoming", async (req, res) => {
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

    if (effectiveMode === "failover_only") {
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

    const twiml = buildIncomingRouteTwiml({
      config: callConfig,
      mode: effectiveMode,
      isVip: textBackOnly ? false : isVip,
      wsUrl: getWsUrl(),
      returningCallerName: returning?.callerName,
      clientId: runtime.clientId,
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
  app.post("/twilio/voice/overflow-fallback", (req, res) => {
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
      res.type("text/xml").send(buildWarmTransferDecisionTwiml(digits, { conferenceName }));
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
    const runtime = runtimeFromRequest(req);
    const callerPhone = String(req.body?.From ?? "+447700900000");
    const callSid = String(req.body?.CallSid ?? `CA_failover_${Date.now()}`);
    const callStatus = String(req.body?.CallStatus ?? "failed");
    const relayError = req.body?.ErrorCode || req.body?.HandoffData;
    const existing = store.getCall(callSid);
    const hasRealConversation = Boolean(
      existing && ((existing.transcript?.length ?? 0) > 0 || existing.booked)
    );

    if (hasRealConversation && existing) {
      // Preserve transcript, extracted fields, and any booking. Never replace a real
      // conversation with a blank Failover SMS record.
      existing.transcript = [
        ...(existing.transcript ?? []),
        {
          speaker: "system",
          text: "[failover] ConversationRelay ended; existing call record preserved",
          timestamp: nowProvider().toISOString(),
        },
      ];
      if (!existing.booked && (callStatus !== "completed" || relayError)) {
        const sent = await runtime.sms.sendFailoverMissedCall(callerPhone, nowProvider().getTime());
        existing.smsSentIds = [...(existing.smsSentIds ?? []), sent.id];
        existing.unbookedReason =
          existing.unbookedReason ?? "Failover triggered after conversation — missed-call SMS sent";
      }
      existing.clientId = existing.clientId ?? runtime.clientId;
      existing.companyName = existing.companyName ?? runtime.companyName;
      store.upsertCall(existing);
    } else if (callStatus !== "completed" || relayError || !existing?.booked) {
      const sent = await runtime.sms.sendFailoverMissedCall(callerPhone, nowProvider().getTime());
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
        smsSentIds: [sent.id],
        fsmSynced: false,
        estimatedCostGbp: runtime.config.spendCap.estimatedCostPerSmsGbp,
      });
    }

    res.type("text/xml").send(buildFailoverVoiceTwiml(runtime.config));
  });

  // 6. Voice Status Callback
  app.post("/twilio/voice/status", async (req, res) => {
    const runtime = runtimeFromRequest(req);
    const callStatus = String(req.body?.CallStatus ?? "");
    const callerPhone = req.body?.From ? String(req.body.From) : undefined;
    if ((callStatus === "failed" || callStatus === "busy" || callStatus === "no-answer") && callerPhone) {
      await runtime.sms.sendFailoverMissedCall(callerPhone, nowProvider().getTime());
    }
    res.status(204).end();
  });

  // 7. Inbound SMS Webhook — "On the Tools" Override Commands (ON / OFF / AI ON 1H / BUSY 2H)
  app.post("/twilio/sms/incoming", async (req, res) => {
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
      store.upsertClient(updated);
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
    res.json({ calls: store.listCalls(category) });
  });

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
  };
}

// Keep path available for tests that resolve packs relative to repo root.
export const DEFAULT_PACKS_DIR = path.resolve("config/packs");
