import fs from "node:fs";
import type {
  BookingRecord,
  CalendarConnection,
  CallRecord,
  CallbackQueueItem,
  ClientProfile,
  ClientSecretBag,
  IntegrationDryRunLog,
  OAuthPendingState,
  SelfSetupInvite,
} from "../types/index.js";

export interface StorePersistenceState {
  calls: CallRecord[];
  spendByMonthGbp: Record<string, number>;
  spendWarningAlertedMonth: Record<string, boolean>;
  clients: ClientProfile[];
  activeDemoClientId: string | null;
  calendarConnections?: Record<string, CalendarConnection>;
  oauthPending?: Record<string, OAuthPendingState>;
  clientSecrets?: Record<string, ClientSecretBag>;
  callbackQueue?: CallbackQueueItem[];
  integrationLogs?: IntegrationDryRunLog[];
  bookings?: Array<BookingRecord & { clientId?: string }>;
  selfSetupInvites?: SelfSetupInvite[];
}

export function snapshotHasData(state: StorePersistenceState | undefined): boolean {
  if (!state) return false;
  return (
    (state.clients?.length ?? 0) > 0 ||
    (state.calls?.length ?? 0) > 0 ||
    Object.keys(state.spendByMonthGbp ?? {}).length > 0 ||
    Object.keys(state.calendarConnections ?? {}).length > 0 ||
    (state.callbackQueue?.length ?? 0) > 0 ||
    (state.selfSetupInvites?.length ?? 0) > 0
  );
}

export function readStoreFileSnapshot(filePath: string): StorePersistenceState | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as StorePersistenceState;
  } catch {
    return undefined;
  }
}
