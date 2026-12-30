import type { Server as HttpServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import type { ConversationOrchestrator, CallSession } from "../ai/orchestrator.js";
import type { TwilioTransferService } from "../integrations/twilioTransfer.js";
import type { CallModeManager } from "../routing/callModes.js";
import type { ClientProfile, ResolvedConfig } from "../types/index.js";
import { shouldBlockCaller } from "../triage/spamGuard.js";
import { conversationRelayLanguageMessage } from "../ai/language.js";

interface RelayInboundMessage {
  type: "setup" | "prompt" | "interrupt" | "dtmf" | "error";
  callSid?: string;
  from?: string;
  to?: string;
  called?: string;
  customParameters?: Record<string, string>;
  voicePrompt?: string;
  utteranceUntilInterrupt?: string;
  digit?: string;
  description?: string;
}

export interface ConversationRelayRuntime {
  config: ResolvedConfig;
  orchestrator: ConversationOrchestrator;
  transferService?: TwilioTransferService;
  clientId?: string;
  companyName?: string;
  client?: ClientProfile;
}

const INTERNAL_ONLY_FRAME_FIELDS = new Set(["latencyMs"]);

export function attachConversationRelayWs(params: {
  httpServer: HttpServer;
  config: ResolvedConfig;
  orchestrator: ConversationOrchestrator;
  modeManager: CallModeManager;
  transferService?: TwilioTransferService;
  path?: string;
  resolveRuntime?: (msg: {
    callSid?: string;
    to?: string;
    called?: string;
    customParameters?: Record<string, string>;
  }) => ConversationRelayRuntime;
}): WebSocketServer {
  const wss = new WebSocketServer({
    server: params.httpServer,
    path: params.path ?? "/conversation-relay",
  });

  const fallbackRuntime = (): ConversationRelayRuntime => ({
    config: params.config,
    orchestrator: params.orchestrator,
    transferService: params.transferService,
  });

  wss.on("connection", (ws: WebSocket) => {
    let session: CallSession | null = null;
    let finalised = false;
    let runtime: ConversationRelayRuntime = fallbackRuntime();

    // Twilio ConversationRelay rejects outbound frames containing unknown fields
    // (error 64107), so internal diagnostics such as latencyMs are stripped before
    // anything is serialised onto the WebSocket. They may still be tracked internally.
    const safeSend = (payload: Record<string, unknown>) => {
      if (ws.readyState === ws.OPEN) {
        const outbound: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(payload)) {
          if (INTERNAL_ONLY_FRAME_FIELDS.has(key)) continue;
          outbound[key] = value;
        }
        ws.send(JSON.stringify(outbound));
      }
    };

    const applyRuntime = (msg: RelayInboundMessage) => {
      runtime = params.resolveRuntime
        ? params.resolveRuntime({
            callSid: msg.callSid,
            to: msg.to,
            called: msg.called,
            customParameters: msg.customParameters,
          })
        : fallbackRuntime();
    };

    ws.on("message", async (raw) => {
      let msg: RelayInboundMessage;
      try {
        msg = JSON.parse(raw.toString("utf8")) as RelayInboundMessage;
      } catch {
        return;
      }

      if (msg.type === "setup") {
        applyRuntime(msg);
        const callSid = msg.callSid ?? `CA_${Date.now()}`;
        const callerPhone = msg.from ?? "+447700900000";
        const operatingMode = params.modeManager.resolveOperatingMode(runtime.config);
        session = runtime.orchestrator.createSession({
          callSid,
          callerPhone,
          operatingMode,
          clientId: runtime.clientId,
          companyName: runtime.companyName ?? runtime.config.companyName,
        });

        const spam = shouldBlockCaller({
          client: runtime.client,
          callerPhone,
        });
        if (spam.blocked) {
          session.record.category = "spam_blocked";
          session.record.spamBlocked = true;
          session.record.unbookedReason = spam.reason ?? "spam_blocked";
          safeSend({
            type: "text",
            token: `Thanks for calling ${runtime.config.companyName}. We are not able to take this call. Goodbye.`,
            last: true,
          });
          safeSend({ type: "end", handoffData: JSON.stringify({ reason: "spam_blocked" }) });
          return;
        }

        const returningGreeting = runtime.orchestrator.buildReturningGreeting(session);
        if (returningGreeting) {
          safeSend({ type: "text", token: returningGreeting, last: true });
        }
        return;
      }

      if (msg.type === "interrupt") {
        // Twilio ConversationRelay does NOT accept outbound type: "ack" frames;
        // simply record the barge-in interruption in session/transcript.
        if (session) {
          session.lastInterrupted = true;
          session.record.transcript.push({
            speaker: "system",
            text: `[barge-in interrupt] ${msg.utteranceUntilInterrupt ?? ""}`.trim(),
            timestamp: new Date().toISOString(),
            interrupted: true,
          });
        }
        return;
      }

      if (msg.type === "dtmf") {
        if (!session) return;
        const digit = msg.digit ?? "";
        if (digit === "0") {
          safeSend({
            type: "text",
            token: `No problem, I'll flag this for ${runtime.config.ownerName} to call you back straight away.`,
            last: true,
          });
        }
        return;
      }

      if (msg.type === "error") {
        if (session && !finalised) {
          finalised = true;
          session.record.unbookedReason = `ConversationRelay error: ${msg.description ?? "unknown"}`;
          await runtime.orchestrator.finaliseCall(session);
        }
        ws.close();
        return;
      }

      if (msg.type === "prompt" && msg.voicePrompt) {
        if (!session) {
          applyRuntime(msg);
          const operatingMode = params.modeManager.resolveOperatingMode(runtime.config);
          session = runtime.orchestrator.createSession({
            callSid: `CA_${Date.now()}`,
            callerPhone: "+447700900000",
            operatingMode,
            clientId: runtime.clientId,
            companyName: runtime.companyName ?? runtime.config.companyName,
          });
        }

        const outcome = await runtime.orchestrator.handleCallerTurn(session, msg.voicePrompt);
        if (typeof outcome.latencyMs === "number") {
          // Internal latency tracking only; never sent to Twilio.
          if (process.env.RELAY_LATENCY_LOG === "true") console.debug(`[conversation-relay] turn latency ${outcome.latencyMs}ms`);
        }
        const language = outcome.languageSwitch ?? session.record.detectedLanguage;
        if (language && language !== "en-GB") {
          safeSend(conversationRelayLanguageMessage(language));
        }
        // Always speak the turn before any transfer work so the caller is never cut off mid-reply.
        safeSend({
          type: "text",
          token: outcome.spokenText,
          last: true,
          ...(language && language !== "en-GB" ? { lang: language } : {}),
        });

        if (outcome.triggerWarmTransfer && runtime.transferService) {
          const summary =
            (typeof outcome.handoffData?.summary === "string" && outcome.handoffData.summary) ||
            session.record.extractedFields.issue ||
            session.record.serviceRequested ||
            "Urgent enquiry";
          const transferRes = await runtime.transferService.initiateWarmTransfer({
            callSid: session.callSid,
            callerPhone: session.callerPhone,
            callerName: session.record.callerName,
            postcode: session.record.postcode,
            summary,
          });
          session.record.warmTransferStatus = transferRes.status;
          // Dry-run / unconfigured / failed transfers must keep the ConversationRelay
          // session alive. Never send `end` here — that hits the Connect failover action.
          if (!transferRes.ok || transferRes.dryRun) {
            safeSend({
              type: "text",
              token: `I couldn't reach ${runtime.config.ownerName} straight away, so I've flagged this as a priority callback and they'll ring you back shortly.`,
              last: true,
            });
          }
        }

        if (outcome.endCall) {
          if (!finalised) {
            finalised = true;
            await runtime.orchestrator.finaliseCall(session);
          }
          safeSend({
            type: "end",
            handoffData: JSON.stringify(outcome.handoffData ?? {}),
          });
        }
      }
    });

    ws.on("close", async () => {
      if (session && !finalised) {
        finalised = true;
        await runtime.orchestrator.finaliseCall(session);
      }
    });
  });

  return wss;
}
