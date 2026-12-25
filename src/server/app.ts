import http from "node:http";
import crypto from "node:crypto";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import type { WebSocketServer } from "ws";
import { ConversationOrchestrator } from "../ai/orchestrator.js";
import { ReceptionistStore } from "../dashboard/store.js";
import { renderDashboardHtml } from "../dashboard/html.js";
import { createCalendarAdapter, type CalendarAdapter } from "../integrations/calendar.js";
import { createFsmAdapter, type FsmAdapter } from "../integrations/fsm.js";
import { SmsService } from "../integrations/sms.js";
import { CallModeManager } from "../routing/callModes.js";
import { attachConversationRelayWs } from "./conversationRelay.js";
import { buildTwilioSignedUrl, isValidTwilioSignature } from "./twilioSignature.js";
import {
  buildConversationRelayTwiml,
  buildFailoverVoiceTwiml,
  buildIncomingRouteTwiml,
  buildPressOneResultTwiml,
  buildPressOneWhisperTwiml,
  buildWarmTransferDecisionTwiml,
  buildWarmTransferWhisperTwiml,
} from "./twiml.js";
import type { ResolvedConfig, SpendStatus } from "../types/index.js";

export interface ReceptionistServerOptions {
  dryRun?: boolean;
  storeFilePath?: string;
  nowProvider?: () => Date;
  onSpendWarning?: (status: SpendStatus) => void;
  calendar?: CalendarAdapter;
  fsm?: FsmAdapter;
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
}

export function createReceptionistServer(
  config: ResolvedConfig,
  opts: ReceptionistServerOptions = {}
): ReceptionistServerBundle {
  const dryRun = opts.dryRun ?? true;
  const nowProvider = opts.nowProvider ?? (() => new Date());

  const spendWarnings: SpendStatus[] = [];
  const store = new ReceptionistStore(config, {
    filePath: opts.storeFilePath,
    onSpendWarning: (status) => {
      spendWarnings.push(status);
      opts.onSpendWarning?.(status);
    },
  });

  const sms = new SmsService(config, {
    dryRun,
    onSpendGbp: (amt) => store.recordSpendGbp(amt, nowProvider()),
  });

  const calendar = opts.calendar ?? createCalendarAdapter(config, { dryRun });
  const fsm = opts.fsm ?? createFsmAdapter(config, { dryRun });
  const modeManager = new CallModeManager();
  const orchestrator = new ConversationOrchestrator({
    config,
    calendar,
    fsm,
    sms,
    store,
  });

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());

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
  // locked in production if the token is missing. /health and /twilio/* stay open.
  const adminPaths = [
    "/dashboard",
    "/api/calls",
    "/api/unbooked-leads",
    "/api/spend",
    "/api/sar",
    "/api/retention/purge",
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
    res.json({
      ok: true,
      company: config.companyName,
      industryPack: config.pack.packId,
      spend: store.getSpendStatus(nowProvider()),
    });
  });

  // 1. Primary Twilio Voice Incoming Webhook
  app.post("/twilio/voice/incoming", async (req, res) => {
    const callerPhone = String(req.body?.From ?? "+447700900000");
    const spend = store.getSpendStatus(nowProvider());
    const mode = modeManager.resolveOperatingMode(config, {
      now: nowProvider(),
      spendCapReached: spend.capReached,
    });
    const isVip = modeManager.isVipCaller(callerPhone, config);
    const returning = store.findRecentCallerHistory(callerPhone);

    if (mode === "failover_only") {
      await sms.sendFailoverMissedCall(callerPhone, nowProvider().getTime());
    }

    const twiml = buildIncomingRouteTwiml({
      config,
      mode,
      isVip,
      wsUrl: getWsUrl(),
      returningCallerName: returning?.callerName,
    });

    res.type("text/xml").send(twiml);
  });

  // 2. Overflow Press-1 Call Screening (rejects engineer's personal voicemail)
  app.post("/twilio/voice/screen", (_req, res) => {
    res.type("text/xml").send(buildPressOneWhisperTwiml(config));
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
    const callerPhone = String(req.body?.From ?? "+447700900000");
    const returning = store.findRecentCallerHistory(callerPhone);
    res.type("text/xml").send(
      buildConversationRelayTwiml(config, {
        wsUrl: getWsUrl(),
        returningCallerName: returning?.callerName,
      })
    );
  });

  // 4. Warm Transfer Whisper & Decision (1 = accept, 2 = priority callback)
  app.post("/twilio/transfer/whisper", (req, res) => {
    const callerName = String(req.query.callerName ?? req.body?.callerName ?? "a caller");
    const postcode = req.query.postcode ? String(req.query.postcode) : undefined;
    const summary = String(req.query.summary ?? req.body?.summary ?? "Urgent enquiry");
    res.type("text/xml").send(
      buildWarmTransferWhisperTwiml({
        companyName: config.companyName,
        callerName,
        postcode,
        summary,
        decisionUrl: `${config.publicBaseUrl}/twilio/transfer/decision`,
      })
    );
  });

  app.post("/twilio/transfer/decision", async (req, res) => {
    const digits = req.body?.Digits ? String(req.body.Digits) : undefined;
    const callerPhone = req.body?.From ? String(req.body.From) : undefined;
    if (digits !== "1" && callerPhone) {
      await sms.sendSms({
        to: config.ownerMobile,
        body: `[URGENT CALLBACK NEEDED] Transfer declined/missed for ${callerPhone}. Please call back ASAP.`,
        purpose: "owner_alert",
        nowMs: nowProvider().getTime(),
      });
    }
    res.type("text/xml").send(buildWarmTransferDecisionTwiml(digits));
  });

  // 5. Automatic Turnkey Missed-Call SMS Failover (on ConversationRelay timeout/error)
  app.post("/twilio/voice/failover", async (req, res) => {
    const callerPhone = String(req.body?.From ?? "+447700900000");
    const callSid = String(req.body?.CallSid ?? `CA_failover_${Date.now()}`);
    const callStatus = String(req.body?.CallStatus ?? "failed");
    const relayError = req.body?.ErrorCode || req.body?.HandoffData;

    // Trigger missed-call text-back when ConversationRelay errors, times out, or fails
    if (callStatus !== "completed" || relayError || !store.getCall(callSid)?.booked) {
      const sent = await sms.sendFailoverMissedCall(callerPhone, nowProvider().getTime());
      store.upsertCall({
        callSid,
        callerPhone,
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
        estimatedCostGbp: config.spendCap.estimatedCostPerSmsGbp,
      });
    }

    res.type("text/xml").send(buildFailoverVoiceTwiml(config));
  });

  // 6. Voice Status Callback
  app.post("/twilio/voice/status", async (req, res) => {
    const callStatus = String(req.body?.CallStatus ?? "");
    const callerPhone = req.body?.From ? String(req.body.From) : undefined;
    if ((callStatus === "failed" || callStatus === "busy" || callStatus === "no-answer") && callerPhone) {
      await sms.sendFailoverMissedCall(callerPhone, nowProvider().getTime());
    }
    res.status(204).end();
  });

  // 7. Inbound SMS Webhook — "On the Tools" Override Commands (ON / OFF / AI ON 1H / BUSY 2H)
  app.post("/twilio/sms/incoming", async (req, res) => {
    const from = String(req.body?.From ?? "");
    const body = String(req.body?.Body ?? "");
    const result = modeManager.handleSmsOverrideCommand(
      from,
      body,
      config,
      nowProvider().getTime()
    );
    if (result.accepted) {
      await sms.sendSms({
        to: from,
        body: result.reply,
        purpose: "override_reply",
        nowMs: nowProvider().getTime(),
      });
    }
    res.json(result);
  });

  // 8. Dashboard & Compliance APIs (SAR Export/Delete, 90-day Retention Purge, Spend Status)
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

  // 9. Read-Only Mobile-Friendly Buyer Dashboard
  app.get("/dashboard", (_req, res) => {
    const html = renderDashboardHtml({
      config,
      calls: store.listCalls(),
      unbookedLeads: store.getUnbookedLeads(),
      spend: store.getSpendStatus(nowProvider()),
    });
    res.type("text/html").send(html);
  });

  const httpServer = http.createServer(app);
  const wss = attachConversationRelayWs({
    httpServer,
    config,
    orchestrator,
    modeManager,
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
  };
}
