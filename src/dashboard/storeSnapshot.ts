import fs from "node:fs";
import type { CallRecord, ClientProfile } from "../types/index.js";

export interface StorePersistenceState {
  calls: CallRecord[];
  spendByMonthGbp: Record<string, number>;
  spendWarningAlertedMonth: Record<string, boolean>;
  clients: ClientProfile[];
  activeDemoClientId: string | null;
}

export function snapshotHasData(state: StorePersistenceState | undefined): boolean {
  if (!state) return false;
  return (
    (state.clients?.length ?? 0) > 0 ||
    (state.calls?.length ?? 0) > 0 ||
    Object.keys(state.spendByMonthGbp ?? {}).length > 0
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
