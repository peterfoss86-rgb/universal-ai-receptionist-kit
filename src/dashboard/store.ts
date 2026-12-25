import fs from "node:fs";
import path from "node:path";
import type { CallRecord, ResolvedConfig, SpendStatus } from "../types/index.js";

export interface StorePersistenceState {
  calls: CallRecord[];
  spendByMonthGbp: Record<string, number>;
  spendWarningAlertedMonth: Record<string, boolean>;
}

export class ReceptionistStore {
  private state: StorePersistenceState = {
    calls: [],
    spendByMonthGbp: {},
    spendWarningAlertedMonth: {},
  };
  private readonly filePath?: string;
  private readonly config: ResolvedConfig;
  private readonly onSpendWarning?: (status: SpendStatus) => void;

  constructor(
    config: ResolvedConfig,
    opts: { filePath?: string; onSpendWarning?: (status: SpendStatus) => void } = {}
  ) {
    this.config = config;
    this.filePath = opts.filePath;
    this.onSpendWarning = opts.onSpendWarning;

    if (this.filePath && fs.existsSync(this.filePath)) {
      try {
        const loaded = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as StorePersistenceState;
        this.state = {
          calls: loaded.calls ?? [],
          spendByMonthGbp: loaded.spendByMonthGbp ?? {},
          spendWarningAlertedMonth: loaded.spendWarningAlertedMonth ?? {},
        };
      } catch {
        // start fresh if corrupted
      }
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), "utf8");
  }

  upsertCall(record: CallRecord): void {
    const idx = this.state.calls.findIndex((c) => c.callSid === record.callSid);
    if (idx >= 0) {
      this.state.calls[idx] = record;
    } else {
      this.state.calls.unshift(record);
    }
    this.persist();
  }

  getCall(callSid: string): CallRecord | undefined {
    return this.state.calls.find((c) => c.callSid === callSid);
  }

  listCalls(filterCategory?: string): CallRecord[] {
    if (!filterCategory) return [...this.state.calls];
    return this.state.calls.filter((c) => c.category === filterCategory);
  }

  findRecentCallerHistory(callerPhone: string): CallRecord | undefined {
    return this.state.calls.find(
      (c) => c.callerPhone === callerPhone && c.category !== "Spam"
    );
  }

  getUnbookedLeads(): CallRecord[] {
    return this.state.calls.filter(
      (c) =>
        !c.booked &&
        c.category !== "Spam" &&
        c.category !== "Out of Area" &&
        c.category !== "Safety Redirect"
    );
  }

  /**
   * UK GDPR Subject Access Request (SAR) export for a caller's phone number.
   */
  exportCallerData(callerPhone: string): {
    callerPhone: string;
    exportedAt: string;
    callCount: number;
    calls: CallRecord[];
  } {
    const matching = this.state.calls.filter((c) => c.callerPhone === callerPhone);
    return {
      callerPhone,
      exportedAt: new Date().toISOString(),
      callCount: matching.length,
      calls: matching,
    };
  }

  /**
   * UK GDPR Right to Erasure / SAR delete for a caller's phone number.
   */
  deleteCallerData(callerPhone: string): { deletedCount: number } {
    const before = this.state.calls.length;
    this.state.calls = this.state.calls.filter((c) => c.callerPhone !== callerPhone);
    const deletedCount = before - this.state.calls.length;
    this.persist();
    return { deletedCount };
  }

  /**
   * 90-day audio & transcript auto-purge job (retains structured job summary
   * up to jobLogDays, purges audio URL and verbatim transcript after audioDays/transcriptDays).
   */
  runRetentionPurge(nowMs = Date.now()): {
    purgedTranscripts: number;
    purgedRecordings: number;
    deletedOldJobLogs: number;
  } {
    const audioCutoffMs = nowMs - this.config.retention.audioDays * 86_400_000;
    const transcriptCutoffMs = nowMs - this.config.retention.transcriptDays * 86_400_000;
    const jobLogCutoffMs = nowMs - this.config.retention.jobLogDays * 86_400_000;

    let purgedTranscripts = 0;
    let purgedRecordings = 0;
    let deletedOldJobLogs = 0;

    const kept: CallRecord[] = [];
    for (const call of this.state.calls) {
      const startedMs = Date.parse(call.startedAt);
      if (startedMs < jobLogCutoffMs) {
        deletedOldJobLogs++;
        continue;
      }

      if (startedMs < audioCutoffMs && call.recordingUrl && !call.audioPurged) {
        call.recordingUrl = undefined;
        call.audioPurged = true;
        purgedRecordings++;
      }

      if (startedMs < transcriptCutoffMs && call.transcript.length > 0 && !call.transcriptPurged) {
        call.transcript = [];
        call.transcriptPurged = true;
        purgedTranscripts++;
      }

      kept.push(call);
    }

    this.state.calls = kept;
    this.persist();
    return { purgedTranscripts, purgedRecordings, deletedOldJobLogs };
  }

  private getMonthKey(now = new Date()): string {
    return now.toISOString().slice(0, 7);
  }

  recordSpendGbp(amountGbp: number, now = new Date()): SpendStatus {
    const monthKey = this.getMonthKey(now);
    const prev = this.state.spendByMonthGbp[monthKey] ?? 0;
    const next = Number((prev + amountGbp).toFixed(4));
    this.state.spendByMonthGbp[monthKey] = next;

    const status = this.getSpendStatus(now);
    if (status.warningTriggered && !this.state.spendWarningAlertedMonth[monthKey]) {
      this.state.spendWarningAlertedMonth[monthKey] = true;
      this.onSpendWarning?.(status);
    }

    this.persist();
    return status;
  }

  getSpendStatus(now = new Date()): SpendStatus {
    const monthKey = this.getMonthKey(now);
    const totalGbp = Number((this.state.spendByMonthGbp[monthKey] ?? 0).toFixed(4));
    const monthlyLimitGbp = this.config.spendCap.monthlyLimitGbp;
    const ratio = monthlyLimitGbp > 0 ? totalGbp / monthlyLimitGbp : 0;
    return {
      monthKey,
      totalGbp,
      monthlyLimitGbp,
      ratio,
      warningTriggered: ratio >= this.config.spendCap.warningThresholdRatio,
      capReached: totalGbp >= monthlyLimitGbp,
    };
  }
}
