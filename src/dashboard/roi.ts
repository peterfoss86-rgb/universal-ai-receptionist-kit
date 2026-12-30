import type { CallRecord, ClientProfile } from "../types/index.js";
import {
  clientAverageJobValueDetails,
  clientMonthlyFeeDetails,
  isSpamCall,
  type AverageJobValueSource,
  type MonthlyFeeSource,
} from "../triage/spamGuard.js";

export interface ClientRoiReport {
  clientId: string;
  companyName: string;
  monthKey: string;
  genuineCallsAnswered: number;
  spamBlocked: number;
  bookingsCaptured: number;
  averageJobValueGbp: number;
  averageJobValueSource: AverageJobValueSource;
  usedDefaultAverageJobValue: boolean;
  estimatedJobValueSavedGbp: number;
  monthlyFeeGbp: number;
  monthlyFeeSource: MonthlyFeeSource;
  usedDefaultMonthlyFee: boolean;
  netRoiGbp: number;
  roiMultiple: number | null;
  valuesAreEstimates: true;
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
  const jobValue = clientAverageJobValueDetails(params.client);
  const fee = clientMonthlyFeeDetails(params.client);
  const averageJobValueGbp = jobValue.averageJobValueGbp;
  const estimatedJobValueSavedGbp = bookingsCaptured * averageJobValueGbp;
  const monthlyFeeGbp = fee.monthlyFeeGbp;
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
    averageJobValueSource: jobValue.source,
    usedDefaultAverageJobValue: jobValue.usedDefault,
    estimatedJobValueSavedGbp,
    monthlyFeeGbp,
    monthlyFeeSource: fee.source,
    usedDefaultMonthlyFee: fee.usedDefault,
    netRoiGbp,
    roiMultiple,
    valuesAreEstimates: true,
  };
}
