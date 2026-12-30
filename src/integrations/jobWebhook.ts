import type { CallRecord, ResolvedConfig } from "../types/index.js";
import { clientExtras } from "../clients/extras.js";

export interface JobWebhookResult {
  ok: boolean;
  dryRun: boolean;
  payload: Record<string, unknown>;
}

export function buildJobCardPayload(
  record: CallRecord,
  event: "booking" | "cancel" | "reschedule" | "call_completed"
): Record<string, unknown> {
  return {
    event: `ai_receptionist.${event}`,
    callSid: record.callSid,
    clientId: record.clientId,
    companyName: record.companyName,
    callerName: record.callerName,
    callerPhone: record.callerPhone,
    category: record.category,
    serviceRequested: record.serviceRequested,
    postcode: record.postcode,
    booked: record.booked,
    bookingId: record.bookingId,
    bookingStartIso: record.bookingStartIso,
    bookingEndIso: record.bookingEndIso,
    extractedFields: record.extractedFields,
    summary: record.callSummary ?? record.ownerSummarySms,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
  };
}

export async function dispatchJobWebhook(params: {
  config: ResolvedConfig;
  record: CallRecord;
  event: "booking" | "cancel" | "reschedule" | "call_completed";
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
  onDryRun?: (summary: string, payload: Record<string, unknown>) => void;
}): Promise<JobWebhookResult> {
  const extras = clientExtras(params.config);
  const url = extras.jobWebhookUrl || params.config.fsm.webhookUrl;
  const payload = buildJobCardPayload(params.record, params.event);
  const enabled = extras.jobWebhookEnabled === true || params.config.fsm.provider === "webhook";
  if (!enabled) {
    return { ok: true, dryRun: true, payload };
  }
  if (!url || params.dryRun !== false) {
    params.onDryRun?.(`Would POST job card (${params.event}) to ${url || "no webhook URL"}`, payload);
    return { ok: true, dryRun: true, payload };
  }
  try {
    const res = await (params.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return { ok: res.ok, dryRun: false, payload };
  } catch {
    return { ok: false, dryRun: false, payload };
  }
}
