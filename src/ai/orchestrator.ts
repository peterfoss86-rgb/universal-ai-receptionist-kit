import { detectSpamOrSalesCall, runSafetyTriage } from "../triage/safetyTriage.js";
import { checkPostcodeServiceArea } from "../routing/postcodeRouter.js";
import type { CalendarAdapter } from "../integrations/calendar.js";
import type { FsmAdapter } from "../integrations/fsm.js";
import type { SmsService } from "../integrations/sms.js";
import type { ReceptionistStore } from "../dashboard/store.js";
import type {
  CallCategory,
  CallOperatingMode,
  CallRecord,
  ResolvedConfig,
  ServiceOffering,
} from "../types/index.js";

export interface TurnOutcome {
  spokenText: string;
  endCall: boolean;
  triggerWarmTransfer?: boolean;
  handoffData?: Record<string, unknown>;
  latencyMs: number;
}

export interface CallSession {
  callSid: string;
  callerPhone: string;
  operatingMode: CallOperatingMode;
  startedAtMs: number;
  returningCaller?: CallRecord;
  record: CallRecord;
  lastInterrupted: boolean;
  safetyBlocked: boolean;
  warmTransferRequested: boolean;
  outOfHoursQuiet: boolean;
}

export class ConversationOrchestrator {
  private readonly config: ResolvedConfig;
  private readonly calendar: CalendarAdapter;
  private readonly fsm: FsmAdapter;
  private readonly sms: SmsService;
  private readonly store: ReceptionistStore;

  constructor(deps: {
    config: ResolvedConfig;
    calendar: CalendarAdapter;
    fsm: FsmAdapter;
    sms: SmsService;
    store: ReceptionistStore;
  }) {
    this.config = deps.config;
    this.calendar = deps.calendar;
    this.fsm = deps.fsm;
    this.sms = deps.sms;
    this.store = deps.store;
  }

  createSession(params: {
    callSid: string;
    callerPhone: string;
    operatingMode: CallOperatingMode;
    nowMs?: number;
  }): CallSession {
    const nowMs = params.nowMs ?? Date.now();
    const returningCaller = this.store.findRecentCallerHistory(params.callerPhone);

    const record: CallRecord = {
      callSid: params.callSid,
      callerPhone: params.callerPhone,
      callerName: returningCaller?.callerName,
      startedAt: new Date(nowMs).toISOString(),
      durationSeconds: 0,
      category: "Callback Needed",
      safetyAlerts: [],
      postcode: returningCaller?.postcode,
      postcodeZone: returningCaller?.postcodeZone,
      extractedFields: {},
      booked: false,
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
    };

    this.store.upsertCall(record);

    return {
      callSid: params.callSid,
      callerPhone: params.callerPhone,
      operatingMode: params.operatingMode,
      startedAtMs: nowMs,
      returningCaller,
      record,
      lastInterrupted: false,
      safetyBlocked: false,
      warmTransferRequested: false,
      outOfHoursQuiet: params.operatingMode === "out_of_hours",
    };
  }

  buildReturningGreeting(session: CallSession): string | null {
    if (!session.returningCaller?.callerName) return null;
    const prevService = session.returningCaller.serviceRequested;
    const prevPostcode = session.returningCaller.postcode;
    if (prevService && prevPostcode) {
      return `Hi ${session.returningCaller.callerName}, good to hear from you again—are you calling back about the ${prevService} at ${prevPostcode}?`;
    }
    return `Hi ${session.returningCaller.callerName}, good to hear from you again—how can I help today?`;
  }

  private matchService(text: string): ServiceOffering | undefined {
    const lower = text.toLowerCase();
    for (const svc of this.config.services) {
      if (lower.includes(svc.name.toLowerCase()) || lower.includes(svc.id.replace(/-/g, " "))) {
        return svc;
      }
    }
    // Common synonyms
    if (/\bcp\s*12\b|landlord\s+(?:gas|safety)/i.test(text)) {
      return this.config.services.find((s) => s.id === "cp12");
    }
    if (/\bboiler\s+service\b|annual\s+service/i.test(text)) {
      return this.config.services.find((s) => s.id === "boiler-service");
    }
    if (/\b(?:breakdown|no\s+heating|fault\s+code|not\s+working)\b/i.test(text)) {
      return this.config.services.find((s) => s.id === "boiler-breakdown");
    }
    if (/\bburst\s+pipe\b|leak/i.test(text)) {
      return this.config.services.find((s) => s.id === "burst-pipe");
    }
    if (/\bend\s+of\s+tenancy\b/i.test(text)) {
      return this.config.services.find((s) => s.id === "end-of-tenancy");
    }
    if (/\bdeep\s+clean\b/i.test(text)) {
      return this.config.services.find((s) => s.id === "deep-clean");
    }
    if (/\bweekly\b|\bregular\s+clean\b/i.test(text)) {
      return this.config.services.find((s) => s.id === "regular-clean");
    }
    return undefined;
  }

  private extractName(text: string): string | undefined {
    const match = text.match(
      /\b(?:my\s+name\s+is|this\s+is|it's|i'm|i\s+am)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/i
    );
    if (!match) return undefined;
    const candidate = match[1].trim();
    const stopWords = new Set(["Calling", "Looking", "Having", "Booking", "Trying", "Asking"]);
    const firstWord = candidate.split(" ")[0];
    if (stopWords.has(firstWord.charAt(0).toUpperCase() + firstWord.slice(1).toLowerCase())) {
      return undefined;
    }
    return candidate
      .split(" ")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(" ");
  }

  private extractAddress(text: string): string | undefined {
    const match = text.match(
      /\b(\d{1,4}[A-Za-z]?\s+[A-Za-z]+(?:\s+[A-Za-z]+){0,3}\s+(?:Road|Rd|Street|St|Avenue|Ave|Lane|Ln|Close|Cl|Drive|Dr|Way|Crescent|Terrace|Place|Gardens|Grove))\b/i
    );
    return match ? match[1].trim() : undefined;
  }

  private extractRequestedDateYmd(text: string): string | undefined {
    const isoMatch = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
    if (isoMatch) return isoMatch[1];
    if (/\btomorrow\b/i.test(text)) {
      return new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    }
    return undefined;
  }

  async handleCallerTurn(session: CallSession, utterance: string): Promise<TurnOutcome> {
    const t0 = performance.now();
    const nowIso = new Date().toISOString();

    session.record.transcript.push({
      speaker: "caller",
      text: utterance,
      timestamp: nowIso,
      interrupted: session.lastInterrupted || undefined,
    });
    session.lastInterrupted = false;

    const priorContext = session.record.transcript
      .filter((t) => t.speaker === "caller")
      .map((t) => t.text)
      .join(" ");

    // 1. DETERMINISTIC SAFETY TRIAGE — ALWAYS RUNS FIRST (ZERO LLM BYPASS)
    const triage = runSafetyTriage(utterance, this.config, priorContext);

    if (triage.triggered) {
      if (triage.alertTag && !session.record.safetyAlerts.includes(triage.alertTag)) {
        session.record.safetyAlerts.push(triage.alertTag);
      }

      if (triage.blockBooking) {
        session.safetyBlocked = true;
        session.record.category = "Safety Redirect";
        session.record.unbookedReason = triage.ruleName ?? "Safety emergency redirect";
      }

      const spokenText = triage.spokenResponse ?? "Please call 999 if anyone is in immediate danger.";
      const latencyMs = Math.round(performance.now() - t0);
      session.record.transcript.push({
        speaker: "ai",
        text: spokenText,
        timestamp: new Date().toISOString(),
        latencyMs,
      });
      this.store.upsertCall(session.record);

      if (triage.blockBooking) {
        await this.sms.sendOwnerJobCard(session.record);
      }

      return {
        spokenText,
        endCall: triage.blockBooking,
        handoffData: triage.blockBooking
          ? { reason: "safety_redirect", ruleId: triage.ruleId, emergencyNumber: triage.emergencyNumber }
          : undefined,
        latencyMs,
      };
    }

    // 2. SPAM / ROBOCALL / COLD-SALES FILTER
    const spamCheck = detectSpamOrSalesCall(utterance);
    if (spamCheck.isSpam) {
      session.record.category = "Spam";
      session.record.unbookedReason = spamCheck.reason;
      const spokenText = `Thanks for calling ${this.config.companyName}, but we're not looking for marketing or sales offers at the moment. Have a good day.`;
      const latencyMs = Math.round(performance.now() - t0);
      session.record.transcript.push({
        speaker: "ai",
        text: spokenText,
        timestamp: new Date().toISOString(),
        latencyMs,
      });
      this.store.upsertCall(session.record);
      return {
        spokenText,
        endCall: true,
        handoffData: { reason: "spam_rejected" },
        latencyMs,
      };
    }

    // 3. EXTRACT STRUCTURED FIELDS (NAME, ADDRESS, SERVICE, POSTCODE)
    const maybeName = this.extractName(utterance);
    if (maybeName) {
      session.record.callerName = maybeName;
      session.record.extractedFields.callerName = maybeName;
    }

    const maybeAddress = this.extractAddress(utterance);
    if (maybeAddress) {
      session.record.extractedFields.address = maybeAddress;
    }

    const matchedService = this.matchService(utterance);
    if (matchedService) {
      session.record.serviceRequested = matchedService.name;
      session.record.extractedFields.service = matchedService.name;
    }

    if (!session.record.extractedFields.issue && utterance.length > 10) {
      session.record.extractedFields.issue = utterance;
      session.record.extractedFields.details = utterance;
    }

    // 4. POSTCODE VALIDATION & SERVICE-AREA ROUTING (WHEN ENABLED)
    const looksLikePostcodeAttempt =
      this.config.postcodeRouting.enabled &&
      (/postcode|post code|tango|quebec|alpha|bravo|charlie|delta|echo/i.test(utterance) ||
        /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i.test(utterance) ||
        /\b[A-Z]\s+[A-Z]\s+\d/i.test(utterance));

    if (looksLikePostcodeAttempt) {
      const pcResult = checkPostcodeServiceArea(utterance, this.config.postcodeRouting);
      session.record.postcodeZone = pcResult.zone;
      if (pcResult.normalisedPostcode) {
        session.record.postcode = pcResult.normalisedPostcode;
        session.record.extractedFields.postcode = pcResult.normalisedPostcode;
      }

      if (pcResult.zone === "out_of_area") {
        session.record.category = "Out of Area";
        session.record.unbookedReason = `Out of service area (${pcResult.normalisedPostcode})`;
        const latencyMs = Math.round(performance.now() - t0);
        session.record.transcript.push({
          speaker: "ai",
          text: pcResult.message,
          timestamp: new Date().toISOString(),
          latencyMs,
        });
        this.store.upsertCall(session.record);
        return {
          spokenText: pcResult.message,
          endCall: true,
          handoffData: { reason: "out_of_area", postcode: pcResult.normalisedPostcode },
          latencyMs,
        };
      }

      if (pcResult.zone === "invalid") {
        const latencyMs = Math.round(performance.now() - t0);
        session.record.transcript.push({
          speaker: "ai",
          text: pcResult.message,
          timestamp: new Date().toISOString(),
          latencyMs,
        });
        this.store.upsertCall(session.record);
        return { spokenText: pcResult.message, endCall: false, latencyMs };
      }

      // If extended zone, disclose surcharge clearly before booking
      if (pcResult.zone === "extended") {
        const latencyMs = Math.round(performance.now() - t0);
        session.record.transcript.push({
          speaker: "ai",
          text: pcResult.message,
          timestamp: new Date().toISOString(),
          latencyMs,
        });
        this.store.upsertCall(session.record);
        return { spokenText: pcResult.message, endCall: false, latencyMs };
      }
    }

    // 5. LEVEL 1 URGENT ESCALATION & WARM TRANSFER
    if (triage.severity === "level1_urgent" && !session.warmTransferRequested) {
      session.record.category = "Urgent";
      session.warmTransferRequested = true;
      const feeDisclosure =
        this.config.emergencyCalloutDisclosure ??
        (this.config.emergencyCalloutFeeGbp
          ? `Our urgent call-out fee is £${this.config.emergencyCalloutFeeGbp}. Would you like me to put you straight through to ${this.config.ownerName}?`
          : `Let me put you on a brief hold while I get ${this.config.ownerName} on the line.`);

      const stopcockTip =
        this.config.industryPack === "hvac-uk" && /burst\s+pipe|leak|water/i.test(utterance)
          ? "If it is safe to reach, please turn off your internal stopcock right away. "
          : "";

      const spokenText = `${stopcockTip}${feeDisclosure}`;
      const latencyMs = Math.round(performance.now() - t0);
      session.record.transcript.push({
        speaker: "ai",
        text: spokenText,
        timestamp: new Date().toISOString(),
        latencyMs,
      });
      this.store.upsertCall(session.record);
      return {
        spokenText,
        endCall: false,
        triggerWarmTransfer: true,
        handoffData: { reason: "level1_urgent", callerName: session.record.callerName, postcode: session.record.postcode },
        latencyMs,
      };
    }

    // 6. RESCHEDULE REQUEST FOR RETURNING CALLER
    if (/\breschedule\b|\bmove\s+my\s+(?:booking|appointment)\b/i.test(utterance)) {
      const existingBookings = await this.calendar.getBookingsForCaller(session.callerPhone);
      if (existingBookings.length > 0) {
        const latest = existingBookings[existingBookings.length - 1];
        const targetDate =
          this.extractRequestedDateYmd(utterance) ??
          new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
        const slots = await this.calendar.listAvailableSlots(
          targetDate,
          this.config.calendar.defaultSlotMinutes
        );
        if (slots.length > 0) {
          const rescheduled = await this.calendar.rescheduleBooking(
            latest.bookingId,
            slots[0].startIso,
            this.config.calendar.defaultSlotMinutes
          );
          if (rescheduled.ok) {
            session.record.booked = true;
            session.record.bookingId = rescheduled.booking.bookingId;
            session.record.category = "Booked";
            const spokenText = `No problem, I've rescheduled your ${rescheduled.booking.serviceName} to ${slots[0].label}. I'll text you the updated confirmation now.`;
            const latencyMs = Math.round(performance.now() - t0);
            session.record.transcript.push({
              speaker: "ai",
              text: spokenText,
              timestamp: new Date().toISOString(),
              latencyMs,
            });
            this.store.upsertCall(session.record);
            return { spokenText, endCall: false, latencyMs };
          }
        }
      }
    }

    // 7. BOOKING CONFIRMATION FLOW (WHEN CALLER ASKS TO BOOK OR CONFIRMS SLOT)
    const wantsBooking = /\b(?:book|slot|appointment|tomorrow|schedule|yes\s+please|go\s+ahead|confirm)\b/i.test(
      utterance
    );
    const hasPostcodeIfRequired =
      !this.config.postcodeRouting.enabled || Boolean(session.record.postcode);

    if (wantsBooking && hasPostcodeIfRequired) {
      const service = matchedService ?? this.config.services[0];
      const serviceName = session.record.serviceRequested ?? service?.name ?? "Appointment";
      const duration = service?.durationMinutes ?? this.config.calendar.defaultSlotMinutes;
      const targetDate =
        this.extractRequestedDateYmd(utterance) ??
        new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

      const slots = await this.calendar.listAvailableSlots(targetDate, duration);
      if (slots.length > 0) {
        const chosen = slots[0];
        const booked = await this.calendar.bookSlot({
          callerName: session.record.callerName ?? "Caller",
          callerPhone: session.callerPhone,
          serviceName,
          postcode: session.record.postcode,
          address: session.record.extractedFields.address,
          startIso: chosen.startIso,
          durationMinutes: duration,
          notes: session.record.extractedFields.issue ?? session.record.extractedFields.details,
        });

        if (booked.ok) {
          session.record.booked = true;
          session.record.bookingId = booked.booking.bookingId;
          session.record.serviceRequested = serviceName;
          session.record.category = "Booked";

          const confirmSms = await this.sms.sendBookingConfirmation({
            callerPhone: session.callerPhone,
            slot: chosen.label,
            address: [session.record.extractedFields.address, session.record.postcode]
              .filter(Boolean)
              .join(", ") || "your address",
            service: serviceName,
          });
          session.record.smsSentIds.push(confirmSms.id);

          const photoSms = await this.sms.sendPhotoUploadInvite({
            callerPhone: session.callerPhone,
            callSid: session.callSid,
          });
          session.record.smsSentIds.push(photoSms.id);

          const priceText =
            service?.fixedPriceGbp !== undefined
              ? service.fixedPriceGbp === 0
                ? ` (${service.priceNote ?? "free quote"})`
                : ` at £${service.fixedPriceGbp}`
              : "";

          const spokenText = `That's all booked in for ${serviceName}${priceText} on ${chosen.label}. I've sent you a confirmation text with a quick photo-upload link. Is there anything else I can help with?`;
          const latencyMs = Math.round(performance.now() - t0);
          session.record.transcript.push({
            speaker: "ai",
            text: spokenText,
            timestamp: new Date().toISOString(),
            latencyMs,
          });
          this.store.upsertCall(session.record);
          return { spokenText, endCall: false, latencyMs };
        }
      }
    }

    // 8. PRICE ENQUIRY (ONLY CONFIGURED GBP PRICES — NEVER INVENT PRICES)
    if (/\b(?:how\s+much|price|cost|quote|charge|rate)\b/i.test(utterance)) {
      const priceLines = this.config.services
        .filter((s) => s.fixedPriceGbp !== undefined)
        .map((s) =>
          s.fixedPriceGbp === 0
            ? `${s.name} is a ${s.priceNote ?? "free quote"}`
            : `${s.name} is £${s.fixedPriceGbp}`
        );
      const spokenText =
        priceLines.length > 0
          ? `Our fixed prices are: ${priceLines.slice(0, 3).join(", ")}. For anything else, ${this.config.ownerName} will confirm the exact cost once we have your details. Would you like to book a slot?`
          : `${this.config.ownerName} confirms exact pricing after reviewing the job details. Would you like me to book a quote visit or take your details for a callback?`;
      const latencyMs = Math.round(performance.now() - t0);
      session.record.transcript.push({
        speaker: "ai",
        text: spokenText,
        timestamp: new Date().toISOString(),
        latencyMs,
      });
      this.store.upsertCall(session.record);
      return { spokenText, endCall: false, latencyMs };
    }

    // 9. GUIDED INTAKE NEXT QUESTION (DRIVEN BY ACTIVE INDUSTRY PACK)
    let nextPrompt: string;
    if (this.config.postcodeRouting.enabled && !session.record.postcode) {
      nextPrompt = "I'd be happy to help with that. Could I take your postcode first so I can check our coverage?";
    } else if (!session.record.callerName) {
      nextPrompt = "Thanks for that. Could I take your name please?";
    } else {
      nextPrompt = `Thanks ${session.record.callerName}. Would you like me to book our next available slot for you, or have ${this.config.ownerName} call you back?`;
    }

    const latencyMs = Math.round(performance.now() - t0);
    session.record.transcript.push({
      speaker: "ai",
      text: nextPrompt,
      timestamp: new Date().toISOString(),
      latencyMs,
    });
    this.store.upsertCall(session.record);
    return { spokenText: nextPrompt, endCall: false, latencyMs };
  }

  /**
   * Finalises call on hangup: records duration & estimated GBP cost, syncs FSM/webhook,
   * and sends owner job card (unless Spam, Out of Area, or Out-of-Hours routine quiet mode).
   */
  async finaliseCall(session: CallSession, endedAtMs = Date.now()): Promise<CallRecord> {
    const durationSeconds = Math.max(1, Math.round((endedAtMs - session.startedAtMs) / 1000));
    const minutes = durationSeconds / 60;
    const callCostGbp = Number((minutes * this.config.spendCap.estimatedCostPerMinuteGbp).toFixed(4));

    session.record.endedAt = new Date(endedAtMs).toISOString();
    session.record.durationSeconds = durationSeconds;
    session.record.estimatedCostGbp = callCostGbp;

    this.store.recordSpendGbp(callCostGbp, new Date(endedAtMs));

    const skipOwnerNotify =
      session.record.category === "Spam" ||
      session.record.category === "Out of Area" ||
      (session.outOfHoursQuiet && session.record.category !== "Urgent" && session.record.category !== "Safety Redirect");

    if (session.record.category !== "Spam" && session.record.category !== "Out of Area") {
      const fsmRes = await this.fsm.syncCallJobCard(session.record);
      session.record.fsmSynced = fsmRes.ok;
    }

    if (!skipOwnerNotify) {
      const cardSms = await this.sms.sendOwnerJobCard(session.record, endedAtMs);
      session.record.smsSentIds.push(cardSms.id);
    }

    this.store.upsertCall(session.record);
    return session.record;
  }
}
