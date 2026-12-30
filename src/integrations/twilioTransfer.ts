import { transferTargetNumber } from "../clients/extras.js";
import type { ResolvedConfig } from "../types/index.js";

export interface WarmTransferRequest {
  callSid: string;
  callerPhone: string;
  callerName?: string;
  postcode?: string;
  summary: string;
}

export interface WarmTransferResult {
  ok: boolean;
  dryRun: boolean;
  status: "initiated" | "dry_run" | "failed";
  conferenceName: string;
  ownerCallSid?: string;
  error?: string;
}

export class TwilioTransferService {
  private readonly config: ResolvedConfig;
  private readonly dryRun: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly log: WarmTransferResult[] = [];

  constructor(
    config: ResolvedConfig,
    opts: { dryRun?: boolean; fetchImpl?: typeof fetch } = {}
  ) {
    this.config = config;
    this.dryRun = opts.dryRun ?? true;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  getTransferLog(): WarmTransferResult[] {
    return [...this.log];
  }

  /**
   * Initiates an outbound warm-transfer whisper call to the owner's mobile.
   * When TWILIO_ACCOUNT_SID & TWILIO_AUTH_TOKEN are set and dryRun is false,
   * dials ownerMobile via Twilio REST API pointing to /twilio/transfer/whisper.
   */
  async initiateWarmTransfer(req: WarmTransferRequest): Promise<WarmTransferResult> {
    const conferenceName = `warm_${req.callSid.replace(/[^a-zA-Z0-9_-]/g, "")}`;
    const accountSid = (process.env.TWILIO_ACCOUNT_SID ?? "").trim();
    const authToken = (process.env.TWILIO_AUTH_TOKEN ?? "").trim();

    if (!transferTargetNumber(this.config)) {
      const result: WarmTransferResult = {
        ok: false,
        dryRun: this.dryRun,
        status: "failed",
        conferenceName,
        error: "Transfers are switched off for this client",
      };
      this.log.push(result);
      return result;
    }

    if (this.dryRun || !accountSid || !authToken) {
      const result: WarmTransferResult = {
        ok: true,
        dryRun: true,
        status: "dry_run",
        conferenceName,
        ownerCallSid: `CA_dryrun_transfer_${Date.now()}`,
      };
      this.log.push(result);
      return result;
    }

    const params = new URLSearchParams({
      callSid: req.callSid,
      callerPhone: req.callerPhone,
      callerName: req.callerName ?? "a caller",
      summary: req.summary.slice(0, 180),
      conference: conferenceName,
    });
    if (req.postcode) params.set("postcode", req.postcode);

    const whisperUrl = `${this.config.publicBaseUrl}/twilio/transfer/whisper?${params.toString()}`;

    const form = new URLSearchParams({
      To: transferTargetNumber(this.config) ?? "",
      From: this.config.twilioNumber,
      Url: whisperUrl,
      Timeout: "20",
    });

    try {
      const basicAuth = Buffer.from(`${accountSid}:${authToken}`).toString("base64");
      const res = await this.fetchImpl(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls.json`,
        {
          method: "POST",
          headers: {
            authorization: `Basic ${basicAuth}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        }
      );

      if (!res.ok) {
        const errText = await res.text().catch(() => "HTTP error");
        const result: WarmTransferResult = {
          ok: false,
          dryRun: false,
          status: "failed",
          conferenceName,
          error: `Twilio REST ${res.status}: ${errText.slice(0, 200)}`,
        };
        this.log.push(result);
        return result;
      }

      const payload = (await res.json()) as { sid?: string };
      const result: WarmTransferResult = {
        ok: true,
        dryRun: false,
        status: "initiated",
        conferenceName,
        ownerCallSid: payload.sid,
      };
      this.log.push(result);
      return result;
    } catch (err) {
      const result: WarmTransferResult = {
        ok: false,
        dryRun: false,
        status: "failed",
        conferenceName,
        error: err instanceof Error ? err.message : "Unknown transfer error",
      };
      this.log.push(result);
      return result;
    }
  }
}
