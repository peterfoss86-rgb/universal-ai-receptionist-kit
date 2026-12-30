import type { CallRecord, ResolvedConfig } from "../types/index.js";

export interface FsmDispatchResult {
  ok: boolean;
  provider: string;
  dryRun: boolean;
  externalId?: string;
  payload: Record<string, unknown>;
  notes?: string;
}

export interface FsmAdapter {
  readonly provider: string;
  syncCallJobCard(record: CallRecord): Promise<FsmDispatchResult>;
}

/**
 * ServiceM8 REST API adapter (native API available on ServiceM8 Starter+).
 */
export class ServiceM8Adapter implements FsmAdapter {
  public readonly provider = "servicem8";
  public readonly sentPayloads: Record<string, unknown>[] = [];
  private readonly apiKey?: string;
  private readonly dryRun: boolean;
  private readonly endpoint: string;

  constructor(config: ResolvedConfig, opts: { apiKey?: string; dryRun?: boolean } = {}) {
    this.apiKey = opts.apiKey ?? process.env.SERVICEM8_API_KEY;
    this.dryRun = opts.dryRun ?? !this.apiKey;
    this.endpoint = config.fsm.webhookUrl ?? "https://api.servicem8.com/api_1.0/job.json";
  }

  async syncCallJobCard(record: CallRecord): Promise<FsmDispatchResult> {
    const payload: Record<string, unknown> = {
      status: record.booked ? "Work Order" : "Quote",
      job_address: [record.extractedFields.address, record.postcode].filter(Boolean).join(", "),
      job_description: [
        `Category: ${record.category}`,
        `Caller: ${record.callerName ?? "Unknown"} (${record.callerPhone})`,
        `Service: ${record.serviceRequested ?? "General Enquiry"}`,
        `Details: ${record.extractedFields.issue ?? record.extractedFields.details ?? ""}`,
      ].join("\n"),
      customfield_call_sid: record.callSid,
    };

    this.sentPayloads.push(payload);

    if (this.dryRun || !this.apiKey) {
      return {
        ok: true,
        provider: this.provider,
        dryRun: true,
        externalId: `sm8_dry_${record.callSid.slice(0, 8)}`,
        payload,
      };
    }

    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: {
        "X-API-Key": this.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    return {
      ok: res.ok,
      provider: this.provider,
      dryRun: false,
      payload,
      notes: res.ok ? "Synced to ServiceM8" : `ServiceM8 HTTP ${res.status}`,
    };
  }
}

/**
 * Jobber GraphQL API adapter (creates client work request).
 */
export class JobberAdapter implements FsmAdapter {
  public readonly provider = "jobber";
  public readonly sentPayloads: Record<string, unknown>[] = [];
  private readonly accessToken?: string;
  private readonly dryRun: boolean;

  constructor(_config: ResolvedConfig, opts: { accessToken?: string; dryRun?: boolean } = {}) {
    this.accessToken = opts.accessToken ?? process.env.JOBBER_ACCESS_TOKEN;
    this.dryRun = opts.dryRun ?? !this.accessToken;
  }

  async syncCallJobCard(record: CallRecord): Promise<FsmDispatchResult> {
    const payload: Record<string, unknown> = {
      query: `mutation RequestCreate($input: RequestCreateInput!) { requestCreate(input: $input) { request { id } userErrors { message } } }`,
      variables: {
        input: {
          title: `${record.serviceRequested ?? "Inbound Enquiry"} — ${record.callerName ?? record.callerPhone}`,
          details: JSON.stringify({
            callerPhone: record.callerPhone,
            postcode: record.postcode,
            category: record.category,
            fields: record.extractedFields,
          }),
        },
      },
    };

    this.sentPayloads.push(payload);

    if (this.dryRun || !this.accessToken) {
      return {
        ok: true,
        provider: this.provider,
        dryRun: true,
        externalId: `jobber_dry_${record.callSid.slice(0, 8)}`,
        payload,
      };
    }

    const res = await fetch("https://api.getjobber.com/api/graphql", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
        "X-JOBBER-GRAPHQL-VERSION": "2024-09-01",
      },
      body: JSON.stringify(payload),
    });

    return {
      ok: res.ok,
      provider: this.provider,
      dryRun: false,
      payload,
      notes: res.ok ? "Synced to Jobber" : `Jobber HTTP ${res.status}`,
    };
  }
}

/**
 * Tradify Honest Adapter:
 * Tradify does not publish a public API or self-serve webhooks.
 * This adapter outputs a structured email-to-enquiry payload + optional
 * Zapier/Make/n8n webhook + relies on 2-way Google/Outlook Calendar sync.
 */
export class TradifyHonestAdapter implements FsmAdapter {
  public readonly provider = "tradify";
  public readonly sentPayloads: Record<string, unknown>[] = [];
  private readonly emailToEnquiry: string;
  private readonly webhookUrl?: string;
  private readonly dryRun: boolean;

  constructor(config: ResolvedConfig, opts: { dryRun?: boolean } = {}) {
    this.emailToEnquiry =
      config.fsm.emailToEnquiryAddress ?? "enquiries@company.example.co.uk";
    this.webhookUrl = config.fsm.webhookUrl;
    this.dryRun = opts.dryRun ?? !this.webhookUrl;
  }

  async syncCallJobCard(record: CallRecord): Promise<FsmDispatchResult> {
    const payload: Record<string, unknown> = {
      channel: "email_to_enquiry_and_calendar_sync",
      to: this.emailToEnquiry,
      subject: `[AI Receptionist] ${record.category}: ${record.serviceRequested ?? "New Enquiry"} (${record.postcode ?? "No Postcode"})`,
      body: [
        `Caller: ${record.callerName ?? "Unknown"}`,
        `Phone: ${record.callerPhone}`,
        `Postcode: ${record.postcode ?? "N/A"}`,
        `Booked: ${record.booked ? "Yes (" + (record.bookingId ?? "") + ")" : "No"}`,
        `Details: ${JSON.stringify(record.extractedFields)}`,
      ].join("\n"),
      note: "Tradify has no public REST API; delivered via structured email-to-enquiry + Calendar sync.",
    };

    this.sentPayloads.push(payload);

    if (!this.dryRun && this.webhookUrl) {
      await fetch(this.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    }

    return {
      ok: true,
      provider: this.provider,
      dryRun: this.dryRun,
      externalId: `tradify_email_${record.callSid.slice(0, 8)}`,
      payload,
      notes: "Formatted for Tradify email-to-enquiry + calendar sync",
    };
  }
}

/**
 * Industry-agnostic JSON Webhook adapter (works for ANY company:
 * Zapier, Make, n8n, HubSpot, Pipedrive, Google Sheets, cleaning/salon/clinic CRMs).
 */
export class UniversalWebhookAdapter implements FsmAdapter {
  public readonly provider = "webhook";
  public readonly sentPayloads: Record<string, unknown>[] = [];
  private readonly webhookUrl?: string;
  private readonly dryRun: boolean;

  constructor(config: ResolvedConfig, opts: { dryRun?: boolean } = {}) {
    this.webhookUrl = config.fsm.webhookUrl;
    this.dryRun = opts.dryRun ?? !this.webhookUrl;
  }

  async syncCallJobCard(record: CallRecord): Promise<FsmDispatchResult> {
    const payload: Record<string, unknown> = {
      event: "ai_receptionist.call_completed",
      callSid: record.callSid,
      callerName: record.callerName,
      callerPhone: record.callerPhone,
      category: record.category,
      serviceRequested: record.serviceRequested,
      postcode: record.postcode,
      postcodeZone: record.postcodeZone,
      booked: record.booked,
      bookingId: record.bookingId,
      unbookedReason: record.unbookedReason,
      safetyAlerts: record.safetyAlerts,
      extractedFields: record.extractedFields,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
    };

    this.sentPayloads.push(payload);

    if (this.dryRun || !this.webhookUrl) {
      return {
        ok: true,
        provider: this.provider,
        dryRun: true,
        externalId: `wh_dry_${record.callSid.slice(0, 8)}`,
        payload,
      };
    }

    const res = await fetch(this.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    return {
      ok: res.ok,
      provider: this.provider,
      dryRun: false,
      payload,
      notes: res.ok ? "Webhook delivered" : `Webhook HTTP ${res.status}`,
    };
  }
}

/**
 * Powered Now scaffold. Live API stays unused until a per-client key is supplied.
 */
export class PoweredNowAdapter implements FsmAdapter {
  public readonly provider = "powerednow";
  public readonly sentPayloads: Record<string, unknown>[] = [];
  private readonly apiKey?: string;
  private readonly dryRun: boolean;

  constructor(_config: ResolvedConfig, opts: { apiKey?: string; dryRun?: boolean } = {}) {
    this.apiKey = opts.apiKey ?? process.env.POWEREDNOW_API_KEY;
    this.dryRun = opts.dryRun ?? !this.apiKey;
  }

  async syncCallJobCard(record: CallRecord): Promise<FsmDispatchResult> {
    const payload: Record<string, unknown> = {
      event: "ai_receptionist.job_card",
      customer_name: record.callerName ?? "Unknown",
      customer_phone: record.callerPhone,
      job_title: record.serviceRequested ?? "Inbound enquiry",
      notes: record.extractedFields.issue ?? record.extractedFields.details ?? "",
      booked: record.booked,
      bookingId: record.bookingId,
      postcode: record.postcode,
    };
    this.sentPayloads.push(payload);
    if (this.dryRun || !this.apiKey) {
      return {
        ok: true,
        provider: this.provider,
        dryRun: true,
        externalId: `pn_dry_${record.callSid.slice(0, 8)}`,
        payload,
        notes: "Powered Now dry-run — add a per-client API key to go live",
      };
    }
    try {
      const res = await fetch("https://api.powerednow.com/v1/jobs", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      return {
        ok: res.ok,
        provider: this.provider,
        dryRun: false,
        payload,
        notes: res.ok ? "Synced to Powered Now" : `Powered Now HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        provider: this.provider,
        dryRun: false,
        payload,
        notes: err instanceof Error ? err.message : "Powered Now request failed",
      };
    }
  }
}

export class SafeFsmAdapter implements FsmAdapter {
  public readonly provider: string;
  constructor(private readonly inner: FsmAdapter) {
    this.provider = inner.provider;
  }
  async syncCallJobCard(record: CallRecord): Promise<FsmDispatchResult> {
    try {
      return await this.inner.syncCallJobCard(record);
    } catch (err) {
      return {
        ok: false,
        provider: this.provider,
        dryRun: true,
        payload: { callSid: record.callSid },
        notes: err instanceof Error ? err.message : "FSM sync failed",
      };
    }
  }
}

export function createFsmAdapter(
  config: ResolvedConfig,
  opts: { dryRun?: boolean; apiKey?: string; accessToken?: string } = {}
): FsmAdapter {
  let inner: FsmAdapter;
  switch (config.fsm.provider) {
    case "servicem8":
      inner = new ServiceM8Adapter(config, opts);
      break;
    case "jobber":
      inner = new JobberAdapter(config, opts);
      break;
    case "tradify":
      inner = new TradifyHonestAdapter(config, opts);
      break;
    case "powerednow":
      inner = new PoweredNowAdapter(config, opts);
      break;
    case "none":
      inner = new UniversalWebhookAdapter({ ...config, fsm: { ...config.fsm, webhookUrl: undefined } }, { dryRun: true });
      break;
    case "webhook":
    default:
      inner = new UniversalWebhookAdapter(config, opts);
      break;
  }
  return new SafeFsmAdapter(inner);
}
