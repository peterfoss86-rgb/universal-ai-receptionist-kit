import crypto from "node:crypto";
import { renderTemplate } from "../config/loader.js";
import { clientExtras } from "../clients/extras.js";
import type { CallRecord, ResolvedConfig, SmsLogEntry } from "../types/index.js";

export interface SmsServiceOptions {
  dryRun?: boolean;
  twilioAccountSid?: string;
  twilioAuthToken?: string;
  onSpendGbp?: (amountGbp: number) => void;
}

export class SmsService {
  private readonly config: ResolvedConfig;
  private readonly dryRun: boolean;
  private readonly accountSid?: string;
  private readonly authToken?: string;
  private readonly onSpendGbp?: (amountGbp: number) => void;
  /** Key: "<to>:<guardBucket>" -> lastSentMs */
  private readonly recentSentMap = new Map<string, number>();
  public readonly sentLog: SmsLogEntry[] = [];

  constructor(config: ResolvedConfig, opts: SmsServiceOptions = {}) {
    this.config = config;
    this.accountSid = opts.twilioAccountSid ?? process.env.TWILIO_ACCOUNT_SID;
    this.authToken = opts.twilioAuthToken ?? process.env.TWILIO_AUTH_TOKEN;
    this.dryRun = opts.dryRun ?? (!this.accountSid || !this.authToken);
    this.onSpendGbp = opts.onSpendGbp;
  }

  get isDryRun(): boolean {
    return this.dryRun;
  }

  private checkRepeatGuard(to: string, bucket: string, nowMs: number): boolean {
    const windowMs = this.config.smsRepeatGuardMinutes * 60_000;
    const key = `${to}:${bucket}`;
    const last = this.recentSentMap.get(key);
    if (last !== undefined && nowMs - last < windowMs) {
      return true; // suppressed
    }
    this.recentSentMap.set(key, nowMs);
    return false;
  }

  async sendSms(params: {
    to: string;
    body: string;
    purpose: SmsLogEntry["purpose"];
    repeatGuardBucket?: string;
    nowMs?: number;
  }): Promise<SmsLogEntry> {
    const nowMs = params.nowMs ?? Date.now();
    const id = `sms_${crypto.randomUUID().slice(0, 8)}`;

    if (
      params.repeatGuardBucket &&
      this.checkRepeatGuard(params.to, params.repeatGuardBucket, nowMs)
    ) {
      const suppressed: SmsLogEntry = {
        id,
        to: params.to,
        from: this.config.twilioNumber,
        body: params.body,
        purpose: params.purpose,
        sentAt: new Date(nowMs).toISOString(),
        dryRun: this.dryRun,
        suppressedByRepeatGuard: true,
      };
      this.sentLog.push(suppressed);
      return suppressed;
    }

    const extras = clientExtras(this.config);
    const whatsappSender = extras.whatsappSender?.trim();
    const tryWhatsApp = extras.whatsappEnabled === true && Boolean(whatsappSender);
    let channel: "sms" | "whatsapp" = "sms";
    let from = this.config.twilioNumber;

    if (this.dryRun) {
      if (tryWhatsApp) {
        channel = "whatsapp";
        from = whatsappSender!.startsWith("whatsapp:") ? whatsappSender! : `whatsapp:${whatsappSender}`;
        console.info(`[dry-run] whatsapp: would send ${params.purpose} to ${params.to} from ${from}`);
      }
    } else if (this.accountSid && this.authToken) {
      const sent = await this.deliverTwilioMessage({
        to: params.to,
        body: params.body,
        tryWhatsApp,
        whatsappSender,
      });
      channel = sent.channel;
      from = sent.from;
    }

    this.onSpendGbp?.(this.config.spendCap.estimatedCostPerSmsGbp);

    const entry: SmsLogEntry = {
      id,
      to: params.to,
      from,
      body: params.body,
      purpose: params.purpose,
      sentAt: new Date(nowMs).toISOString(),
      dryRun: this.dryRun,
      channel,
    };
    this.sentLog.push(entry);
    return entry;
  }

  private async deliverTwilioMessage(params: {
    to: string;
    body: string;
    tryWhatsApp: boolean;
    whatsappSender?: string;
  }): Promise<{ channel: "sms" | "whatsapp"; from: string }> {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Messages.json`;
    const auth = Buffer.from(`${this.accountSid}:${this.authToken}`).toString("base64");

    const post = async (to: string, from: string) => {
      const form = new URLSearchParams({ To: to, From: from, Body: params.body });
      return fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      });
    };

    if (params.tryWhatsApp && params.whatsappSender) {
      const from = params.whatsappSender.startsWith("whatsapp:")
        ? params.whatsappSender
        : `whatsapp:${params.whatsappSender}`;
      const to = params.to.startsWith("whatsapp:") ? params.to : `whatsapp:${params.to}`;
      try {
        const res = await post(to, from);
        if (res.ok) return { channel: "whatsapp", from };
        console.warn(`[whatsapp] HTTP ${res.status}; falling back to SMS`);
      } catch (err) {
        console.warn(`[whatsapp] send failed; falling back to SMS: ${err instanceof Error ? err.message : "unknown"}`);
      }
    }

    try {
      const res = await post(params.to, this.config.twilioNumber);
      if (!res.ok) {
        console.warn(`[sms] Twilio SMS API failed: HTTP ${res.status}`);
      }
    } catch (err) {
      console.warn(`[sms] send failed: ${err instanceof Error ? err.message : "unknown"}`);
    }
    return { channel: "sms", from: this.config.twilioNumber };
  }

  async sendBookingConfirmation(params: {
    callerPhone: string;
    slot: string;
    address: string;
    service: string;
    nowMs?: number;
  }): Promise<SmsLogEntry> {
    const body = renderTemplate(this.config.smsTemplates.bookingConfirmed, {
      companyName: this.config.companyName,
      slot: params.slot,
      address: params.address,
      service: params.service,
      ownerName: this.config.ownerName,
    });
    return this.sendSms({
      to: params.callerPhone,
      body,
      purpose: "caller_confirmation",
      repeatGuardBucket: "caller_confirmation",
      nowMs: params.nowMs,
    });
  }

  async sendBookingRescheduleConfirmation(params: {
    callerPhone: string;
    slot: string;
    address: string;
    service: string;
    nowMs?: number;
  }): Promise<SmsLogEntry> {
    const body = renderTemplate(this.config.smsTemplates.bookingConfirmed, {
      companyName: this.config.companyName,
      slot: params.slot,
      address: params.address,
      service: params.service,
      ownerName: this.config.ownerName,
    });
    return this.sendSms({
      to: params.callerPhone,
      body: body.replace(/^/, "Updated booking — "),
      purpose: "caller_confirmation",
      // Separate bucket so an in-call reschedule is not swallowed by the original confirmation guard.
      repeatGuardBucket: "caller_reschedule",
      nowMs: params.nowMs,
    });
  }

  async sendPhotoUploadInvite(params: {
    callerPhone: string;
    callSid: string;
    nowMs?: number;
  }): Promise<SmsLogEntry> {
    const uploadUrl = `${this.config.publicBaseUrl}/upload/${encodeURIComponent(params.callSid)}`;
    const body = renderTemplate(this.config.smsTemplates.photoUploadInvite, {
      companyName: this.config.companyName,
      photoPrompt:
        this.config.pack.photoUploadPrompt ??
        "Tap here to share any helpful photos or details ahead of your appointment:",
      uploadUrl,
    });
    return this.sendSms({
      to: params.callerPhone,
      body,
      purpose: "caller_photo_link",
      repeatGuardBucket: "caller_photo_link",
      nowMs: params.nowMs,
    });
  }

  async sendFailoverMissedCall(callerPhone: string, nowMs?: number): Promise<SmsLogEntry> {
    const body = renderTemplate(this.config.smsTemplates.failoverMissedCall, {
      companyName: this.config.companyName,
      ownerName: this.config.ownerName,
    });
    return this.sendSms({
      to: callerPhone,
      body,
      purpose: "failover_missed_call",
      repeatGuardBucket: "failover_missed_call",
      nowMs,
    });
  }

  async sendOwnerJobCard(record: CallRecord, nowMs?: number): Promise<SmsLogEntry> {
    const urgency =
      record.category === "Safety Redirect"
        ? "SAFETY REDIRECT"
        : record.priorityEscalation ||
            record.callerSentiment === "urgent" ||
            record.callerSentiment === "frustrated"
          ? "PRIORITY"
          : record.category === "Urgent"
            ? "URGENT"
            : "ROUTINE";
    const header = renderTemplate(this.config.smsTemplates.ownerJobCardHeader, {
      urgency,
      service: record.serviceRequested ?? "General Enquiry",
      companyName: this.config.companyName,
    });
    const lines = [
      header,
      record.ownerSummarySms ?? null,
      `Caller: ${record.callerName ?? "Unknown"} — ${record.callerPhone}`,
      record.postcode ? `Postcode: ${record.postcode} (${record.postcodeZone ?? "n/a"})` : null,
      record.extractedFields.address ? `Address: ${record.extractedFields.address}` : null,
      record.extractedFields.issue || record.extractedFields.details
        ? `Details: ${record.extractedFields.issue ?? record.extractedFields.details}`
        : null,
      `Status: ${record.booked ? "Booked (" + (record.bookingId ?? "confirmed") + ")" : record.category}`,
      record.priorityEscalation
        ? `Priority: ${record.callerSentiment === "urgent" ? "Urgent" : "Frustrated"} caller — please call back promptly`
        : null,
      `Dashboard: ${this.config.publicBaseUrl}/dashboard`,
    ].filter(Boolean);

    return this.sendSms({
      to: this.config.ownerMobile,
      body: lines.join("\n"),
      purpose: "owner_job_card",
      nowMs,
    });
  }
}
