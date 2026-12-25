import type { CallRecord, ClientProfile } from "../types/index.js";
import {
  clientAverageJobValueGbp,
  clientMonthlyFeeGbp,
  isSpamCall,
} from "../triage/spamGuard.js";

export interface ClientRoiReport {
  clientId: string;
  companyName: string;
  monthKey: string;
  genuineCallsAnswered: number;
  spamBlocked: number;
  bookingsCaptured: number;
  averageJobValueGbp: number;
  estimatedJobValueSavedGbp: number;
  monthlyFeeGbp: number;
  netRoiGbp: number;
  roiMultiple: number | null;
}

function monthKeyFromIso(iso: string): string {
  return iso.slice(0, 7);
}

export function callBelongsToClient(
  call: CallRecord,
  client: ClientProfile,
  defaultClientId: string
): boolean {
  if (call.clientId) return call.clientId === client.id;
  return client.id === defaultClientId || client.isDefault;
}

export function calculateClientRoi(params: {
  client: ClientProfile;
  calls: CallRecord[];
  defaultClientId: string;
  now?: Date;
  monthKey?: string;
}): ClientRoiReport {
  const now = params.now ?? new Date();
  const monthKey = params.monthKey ?? now.toISOString().slice(0, 7);
  const monthCalls = params.calls.filter((call) => {
    if (!callBelongsToClient(call, params.client, params.defaultClientId)) return false;
    return monthKeyFromIso(call.startedAt) === monthKey;
  });

  const spamBlocked = monthCalls.filter((c) => isSpamCall(c)).length;
  const genuineCallsAnswered = monthCalls.filter((c) => !isSpamCall(c)).length;
  const bookingsCaptured = monthCalls.filter((c) => c.booked && !isSpamCall(c)).length;
  const averageJobValueGbp = clientAverageJobValueGbp(params.client);
  const estimatedJobValueSavedGbp = bookingsCaptured * averageJobValueGbp;
  const monthlyFeeGbp = clientMonthlyFeeGbp(params.client);
  const netRoiGbp = Number((estimatedJobValueSavedGbp - monthlyFeeGbp).toFixed(2));
  const roiMultiple =
    monthlyFeeGbp > 0 ? Number((estimatedJobValueSavedGbp / monthlyFeeGbp).toFixed(2)) : null;

  return {
    clientId: params.client.id,
    companyName: params.client.config.companyName,
    monthKey,
    genuineCallsAnswered,
    spamBlocked,
    bookingsCaptured,
    averageJobValueGbp,
    estimatedJobValueSavedGbp,
    monthlyFeeGbp,
    netRoiGbp,
    roiMultiple,
  };
}
