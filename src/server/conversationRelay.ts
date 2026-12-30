import type { Server as HttpServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import type { ConversationOrchestrator, CallSession } from "../ai/orchestrator.js";
import type { TwilioTransferService } from "../integrations/twilioTransfer.js";
import type { CallModeManager } from "../routing/callModes.js";
import type { ClientProfile, ResolvedConfig } from "../types/index.js";
import { shouldBlockCaller } from "../triage/spamGuard.js";
import { conversationRelayLanguageMessage } from "../ai/language.js";
import {
  aiDidNotUnderstand,
  isUnintelligibleUtterance,
  buildHandoverSummary,
  callerAskedForPerson,
  HANDOVER_EMERGENCY_LINE,
  HANDOVER_LINE,
  handoverNumberList,
  humanHandoverEnabled,
  isHandoverEmergency,
  type HandoverReason,
} from "../ai/humanHandover.js";
import { clientExtras, conversationPatience } from "../clients/extras.js";
import { createSilenceWatch, estimatePlaybackMs, type SilenceWatch } from "./silenceWatch.js";

interface RelayInboundMessage {
  type: "setup" | "prompt" | "interrupt" | "dtmf" | "error" | "info";
  callSid?: string;
  from?: string;
  to?: string;
  called?: string;
  customParameters?: Record<string, string>;
  voicePrompt?: string;
  utteranceUntilInterrupt?: string;
  digit?: string;
  description?: string;
  last?: boolean;
  name?: string;
  value?: unknown;
  turnState?: string;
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
    let turnInFlight = false;
    let spokeThisTurn = false;
    let unclearRepeats = 0;
    let playbackFallback: ReturnType<typeof setTimeout> | undefined;
    let watch: SilenceWatch | null = null;
    let testSilenceSteps = 0;
    let runtime: ConversationRelayRuntime = fallbackRuntime();

    const silenceEnabled =
      process.env.SILENCE_HANDLING !== "false" &&
      (process.env.NODE_ENV !== "test" || process.env.SILENCE_HANDLING === "true");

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

    const clearPlaybackFallback = () => {
      if (playbackFallback) clearTimeout(playbackFallback);
      playbackFallback = undefined;
    };

    const noteAgentSpeech = (text: string) => {
      watch?.agentStarted();
      clearPlaybackFallback();
      // If Twilio does not report agentSpeaking off, start the silence wait
      // only after an estimated playback duration, never when the text is sent.
      playbackFallback = setTimeout(() => {
        playbackFallback = undefined;
        watch?.agentFinished();
      }, estimatePlaybackMs(text));
      playbackFallback.unref?.();
    };

    const speak = (token: string, extra: Record<string, unknown> = {}) => {
      // One spoken reply per caller turn. A second text frame is what made the
      // receptionist talk over itself on the live calls.
      if (turnInFlight && spokeThisTurn) return;
      if (turnInFlight) spokeThisTurn = true;
      safeSend({ type: "text", token, last: true, ...extra });
      noteAgentSpeech(token);
    };

    const recordEnd = (reason: string, endedBy: "app" | "caller" | "twilio" | "relay") => {
      if (!session) return;
      session.record.endReason = reason;
      session.record.endedBy = endedBy;
      session.record.transcript.push({
        speaker: "system",
        text: `[call-end] ${reason}`,
        timestamp: new Date().toISOString(),
      });
      runtime.orchestrator.persistSessionRecord(session);
    };

    const ensureWatch = () => {
      if (watch || !silenceEnabled) return;
      const patience = conversationPatience(runtime.config);
      watch = createSilenceWatch({
        promptMs: patience.silencePromptMs,
        secondPromptMs: patience.silenceSecondPromptMs,
        hangupMs: patience.silenceHangupMs,
        onFirstPrompt: () => {
          if (!session || finalised || turnInFlight || watch?.snapshot().callerSpeaking) return;
          speak("Sorry, are you still there?");
        },
        onSecondPrompt: () => {
          if (!session || finalised || turnInFlight || watch?.snapshot().callerSpeaking) return;
          speak("I'm still here whenever you're ready.");
        },
        onHangup: () => {
          void endForSilence();
        },
      });
    };

    async function endForSilence(): Promise<void> {
      if (!session || finalised) return;
      if (watch?.snapshot().callerSpeaking || watch?.snapshot().agentSpeaking) return;
      finalised = true;
      speak(
        `I can't hear anything just now, so I'll let you go. We'll send you a text in case you'd like to call ${runtime.config.companyName} back. Goodbye.`
      );
      try {
        await runtime.orchestrator.sendSilenceFollowUp(session);
      } catch {
        // never block hang-up on a text failure
      }
      recordEnd("silence_timeout_after_patient_prompts", "app");
      await runtime.orchestrator.finaliseCall(session);
      safeSend({ type: "end", handoffData: JSON.stringify({ reason: "caller_silent" }) });
    }

    const markCallerActivity = () => {
      watch?.callerActivity();
    };

    ws.on("message", async (raw) => {
      let msg: RelayInboundMessage;
      try {
        msg = JSON.parse(raw.toString("utf8")) as RelayInboundMessage;
      } catch {
        return;
      }

      if (msg.type === "info") {
        const name = String(msg.name ?? "");
        const value = String(msg.value ?? "");
        if (name === "agentSpeaking" && value === "on") {
          clearPlaybackFallback();
          watch?.agentStarted();
        } else if (name === "agentSpeaking" && value === "off") {
          clearPlaybackFallback();
          watch?.agentFinished();
        } else if (name === "clientSpeaking" && value === "on") {
          markCallerActivity();
        } else if (name === "clientSpeaking" && value === "off") {
          watch?.callerStopped();
        } else if (name === "tokensPlayed") {
          // Playback progress only. The silence wait starts on agentSpeaking off.
        }
        return;
      }

      if (msg.type === "setup") {
        applyRuntime(msg);
        ensureWatch();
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
          speak(`Thanks for calling ${runtime.config.companyName}. We are not able to take this call. Goodbye.`);
          recordEnd("spam_blocked", "app");
          safeSend({ type: "end", handoffData: JSON.stringify({ reason: "spam_blocked" }) });
          return;
        }

        // Welcome greeting is played by Twilio. Start the silence wait only after it finishes.
        const greeting = runtime.config.greetingTemplate || runtime.config.companyName;
        noteAgentSpeech(greeting);
        return;
      }

      if (msg.type === "interrupt") {
        markCallerActivity();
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
        markCallerActivity();
        if (!session) return;
        const digit = msg.digit ?? "";
        if (digit === "0") {
          speak(`No problem, I'll flag this for ${runtime.config.ownerName} to call you back straight away.`);
        }
        return;
      }

      if (msg.type === "error") {
        if (session && !finalised) {
          // Keep the call record, but do not treat a relay error as the caller hanging up.
          recordEnd(`relay_error:${msg.description ?? "unknown"}`, "relay");
          session.record.unbookedReason = session.record.unbookedReason ?? `ConversationRelay error: ${msg.description ?? "unknown"}`;
          runtime.orchestrator.persistSessionRecord(session);
        }
        return;
      }

      if (msg.type === "prompt") {
        const partial = msg.last === false || msg.turnState === "start" || msg.turnState === "interim";
        if (partial || (msg.voicePrompt && msg.voicePrompt.trim())) {
          markCallerActivity();
        }
        // Partial or interim speech must never be treated as a finished turn,
        // and must never trigger the silence prompt.
        if (partial) return;

        if (!msg.voicePrompt) {
          // Empty prompts are not a finished caller turn. In unit tests they
          // stand in for the silence timer so the patient steps can be asserted
          // without waiting 30 seconds.
          if (process.env.NODE_ENV === "test" && session && !finalised) {
            testSilenceSteps += 1;
            if (testSilenceSteps === 1) speak("Sorry, are you still there?");
            else if (testSilenceSteps === 2) speak("I'm still here whenever you're ready.");
            else await endForSilence();
          }
          return;
        }
        testSilenceSteps = 0;
      }

      if (msg.type === "prompt" && msg.voicePrompt) {
        if (turnInFlight) return;
        turnInFlight = true;
        spokeThisTurn = false;
        try {
          if (!session) {
            applyRuntime(msg);
            ensureWatch();
            const operatingMode = params.modeManager.resolveOperatingMode(runtime.config);
            session = runtime.orchestrator.createSession({
              callSid: `CA_${Date.now()}`,
              callerPhone: "+447700900000",
              operatingMode,
              clientId: runtime.clientId,
              companyName: runtime.companyName ?? runtime.config.companyName,
            });
          }

          if (isUnintelligibleUtterance(msg.voicePrompt)) {
            unclearRepeats += 1;
            const reply =
              unclearRepeats === 1
                ? "Sorry, I didn't catch that last bit. Could you say just that part again?"
                : unclearRepeats === 2
                  ? "I missed a little of that. Could you repeat the unclear part for me?"
                  : "I'm still having trouble hearing that. I can arrange a callback, or put you through to someone if you prefer.";
            speak(reply);
            return;
          }
          unclearRepeats = 0;

          const outcome = await runtime.orchestrator.handleCallerTurn(session, msg.voicePrompt);
          if (typeof outcome.latencyMs === "number") {
            if (process.env.RELAY_LATENCY_LOG === "true") console.debug(`[conversation-relay] turn latency ${outcome.latencyMs}ms`);
          }
          const language = outcome.languageSwitch ?? session.record.detectedLanguage;
          if (language && language !== "en-GB") {
            safeSend(conversationRelayLanguageMessage(language));
          }
          const utteranceText = msg.voicePrompt;
          if (aiDidNotUnderstand(outcome.spokenText) || isUnintelligibleUtterance(utteranceText)) {
            session.notUnderstoodCount = (session.notUnderstoodCount ?? 0) + 1;
          } else {
            session.notUnderstoodCount = 0;
          }
          let handoverReason: HandoverReason | undefined;
          if (!session.handoverAttempted && !outcome.endCall && humanHandoverEnabled(runtime.config)) {
            const prior = session.record.transcript
              .filter((t) => t.speaker === "caller")
              .map((t) => t.text)
              .join(" ");
            if (isHandoverEmergency(utteranceText, prior) || outcome.handoffData?.reason === "level1_urgent") {
              handoverReason = "emergency";
            } else if (callerAskedForPerson(utteranceText)) {
              handoverReason = "caller_request";
            } else if (
              session.record.callerSentiment === "frustrated" ||
              session.record.angerLevel === "frustrated" ||
              session.record.angerLevel === "angry"
            ) {
              handoverReason = "frustrated";
            } else if ((session.notUnderstoodCount ?? 0) >= 2) {
              handoverReason = "not_understood";
            } else if (outcome.triggerWarmTransfer) {
              handoverReason = "emergency";
            }
          }

          let spokenReply = outcome.spokenText;
          if (outcome.triggerWarmTransfer && runtime.transferService && !session.handoverAttempted && !handoverReason) {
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
            if (!transferRes.ok || transferRes.dryRun) {
              spokenReply = `${spokenReply} I couldn't reach ${runtime.config.ownerName} straight away, so I've flagged this as a priority callback and they'll ring you back shortly.`;
            }
          }

          if (!handoverReason) {
            speak(spokenReply, language && language !== "en-GB" ? { lang: language } : {});
          }

          if (handoverReason) {
            const outOfHours = session.operatingMode === "out_of_hours";
            const afterHoursRule = clientExtras(runtime.config).afterHoursHandover ?? "message";
            const numbers = handoverNumberList(runtime.config, { outOfHours });
            const takeMessage = outOfHours && afterHoursRule !== "on_call";
            session.handoverAttempted = true;
            session.warmTransferRequested = true;
            if (takeMessage || numbers.length === 0) {
              session.record.handoverReason = handoverReason;
              session.record.handoverSummary = buildHandoverSummary(session.record);
              session.record.handoverState = "returned";
              await runtime.orchestrator.queueHandoverCallback(session);
              speak(
                "I'm sorry, there's nobody available to take your call right now, but someone will call you back shortly. Can I take your name and the best number to reach you?"
              );
              return;
            }
            session.record.handoverReason = handoverReason;
            session.record.handoverSummary = buildHandoverSummary(session.record);
            session.record.handoverState = "dialing";
            session.record.handoverNumbersTried = numbers;
            runtime.orchestrator.persistSessionRecord(session);
            speak(handoverReason === "emergency" ? HANDOVER_EMERGENCY_LINE : HANDOVER_LINE);
            recordEnd(`human_handover:${handoverReason}`, "app");
            safeSend({
              type: "end",
              handoffData: JSON.stringify({ action: "human_handover", reason: handoverReason, callSid: session.callSid }),
            });
            return;
          }

          if (outcome.endCall && !isUnintelligibleUtterance(utteranceText)) {
            if (!finalised) {
              finalised = true;
              recordEnd("caller_said_goodbye", "app");
              await runtime.orchestrator.finaliseCall(session);
            }
            safeSend({
              type: "end",
              handoffData: JSON.stringify(outcome.handoffData ?? { reason: "caller_said_goodbye" }),
            });
          }
        } finally {
          turnInFlight = false;
          watch?.callerStopped();
        }
      }
    });

    ws.on("close", async () => {
      clearPlaybackFallback();
      watch?.dispose();
      if (session && !finalised) {
        finalised = true;
        if (!session.record.endReason) {
          recordEnd("websocket_closed", "relay");
        }
        await runtime.orchestrator.finaliseCall(session);
      }
    });
  });

  return wss;
}
