import fs from "node:fs";
import path from "node:path";
import type {
  CallRecord,
  ClientProfile,
  CompanyConfig,
  ProductTier,
  ResolvedConfig,
  SpendStatus,
} from "../types/index.js";
import { toCompanyConfig } from "../config/loader.js";
import { normaliseUkPhoneToE164, phonesMatch } from "../clients/phone.js";
import {
  DEFAULT_SPAM_GUARD_ENABLED,
  isSpamCall,
  normaliseSpamBlocklist,
} from "../triage/spamGuard.js";
import {
  STORE_REDIS_KEY,
  type PersistenceMode,
  type RedisLikeClient,
} from "./redisPersistence.js";
import {
  readStoreFileSnapshot,
  snapshotHasData,
  type StorePersistenceState,
} from "./storeSnapshot.js";

export type { StorePersistenceState };
export { readStoreFileSnapshot, snapshotHasData };

export const DEFAULT_CLIENT_ID = "default";
const DEFAULT_REDIS_DEBOUNCE_MS = 75;

export class ReceptionistStore {
  private state: StorePersistenceState = {
    calls: [],
    spendByMonthGbp: {},
    spendWarningAlertedMonth: {},
    clients: [],
    activeDemoClientId: null,
  };
  private readonly filePath?: string;
  private readonly config: ResolvedConfig;
  private readonly onSpendWarning?: (status: SpendStatus) => void;
  private readonly redisDebounceMs: number;
  private redis?: RedisLikeClient;
  private persistenceMode: PersistenceMode = "file";
  private persistTimer?: ReturnType<typeof setTimeout>;
  private redisWriteChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    config: ResolvedConfig,
    opts: {
      filePath?: string;
      onSpendWarning?: (status: SpendStatus) => void;
      redisDebounceMs?: number;
    } = {}
  ) {
    this.config = config;
    this.filePath = opts.filePath;
    this.onSpendWarning = opts.onSpendWarning;
    this.redisDebounceMs = opts.redisDebounceMs ?? DEFAULT_REDIS_DEBOUNCE_MS;

    if (this.filePath) {
      const loaded = readStoreFileSnapshot(this.filePath);
      if (loaded) this.applySnapshot(loaded, { writeFile: false });
    }
  }

  getPersistenceMode(): PersistenceMode {
    return this.persistenceMode;
  }

  hasPersistedData(): boolean {
    return snapshotHasData(this.state);
  }

  applySnapshot(loaded: StorePersistenceState, opts: { writeFile?: boolean } = {}): void {
    this.state = {
      calls: loaded.calls ?? [],
      spendByMonthGbp: loaded.spendByMonthGbp ?? {},
      spendWarningAlertedMonth: loaded.spendWarningAlertedMonth ?? {},
      clients: Array.isArray(loaded.clients) ? loaded.clients.map((client) => this.withTier(client)) : [],
      activeDemoClientId: loaded.activeDemoClientId ?? null,
    };
    if (opts.writeFile !== false) this.writeFileSnapshot();
  }

  attachRedis(client: RedisLikeClient): void {
    this.redis = client;
    this.persistenceMode = "redis";
    this.closed = false;
  }

  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    await this.enqueueRedisWrite();
  }

  async closePersistence(): Promise<void> {
    this.closed = true;
    await this.flush();
    const client = this.redis;
    this.redis = undefined;
    if (client?.quit) {
      try {
        await client.quit();
      } catch {
        // ignore close errors
      }
    }
  }

  private persist(): void {
    this.writeFileSnapshot();
    this.scheduleRedisWrite();
  }

  private writeFileSnapshot(): void {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), "utf8");
  }

  private scheduleRedisWrite(): void {
    if (!this.redis || this.closed) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.enqueueRedisWrite();
    }, this.redisDebounceMs);
  }

  private enqueueRedisWrite(): Promise<void> {
    this.redisWriteChain = this.redisWriteChain.then(() => this.writeRedisSnapshot()).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[persistence] Redis write-through failed: ${message}`);
    });
    return this.redisWriteChain;
  }

  private async writeRedisSnapshot(): Promise<void> {
    if (!this.redis) return;
    await this.redis.set(STORE_REDIS_KEY, JSON.stringify(this.state));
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

  findRecentCallerHistory(callerPhone: string, clientId?: string): CallRecord | undefined {
    return this.state.calls.find((c) => {
      if (c.callerPhone !== callerPhone || isSpamCall(c)) return false;
      if (!clientId) return true;
      return !c.clientId || c.clientId === clientId;
    });
  }

  seedDefaultClientIfEmpty(now = new Date()): ClientProfile {
    if (this.state.clients.length === 0) {
      const nowIso = now.toISOString();
      const company = toCompanyConfig(this.config);
      const dedicated = normaliseUkPhoneToE164(company.twilioNumber) ?? undefined;
      const seeded: ClientProfile = {
        id: DEFAULT_CLIENT_ID,
        twilioNumber: dedicated,
        productTier: "ai_receptionist",
        isDefault: true,
        createdAt: nowIso,
        updatedAt: nowIso,
        config: company,
        spamBlocklist: [],
        spamGuardEnabled: DEFAULT_SPAM_GUARD_ENABLED,
      };
      this.state.clients = [seeded];
      this.state.activeDemoClientId = seeded.id;
      this.persist();
      return seeded;
    }

    if (!this.state.clients.some((c) => c.isDefault)) {
      this.state.clients[0].isDefault = true;
    }
    const defaultClient = this.getDefaultClient();
    if (
      this.state.activeDemoClientId &&
      !this.state.clients.some((c) => c.id === this.state.activeDemoClientId)
    ) {
      this.state.activeDemoClientId = defaultClient?.id ?? null;
      this.persist();
    } else if (!this.state.activeDemoClientId && defaultClient) {
      this.state.activeDemoClientId = defaultClient.id;
      this.persist();
    }
    return defaultClient ?? this.state.clients[0];
  }

  private withTier(client: ClientProfile): ClientProfile {
    return {
      ...client,
      productTier: client.productTier === "text_back" ? "text_back" : "ai_receptionist",
      spamBlocklist: normaliseSpamBlocklist(client.spamBlocklist ?? []),
      spamGuardEnabled: client.spamGuardEnabled !== false,
      config: { ...client.config },
    };
  }

  listClients(): ClientProfile[] {
    return this.state.clients.map((c) => this.withTier(c));
  }

  getClient(id: string): ClientProfile | undefined {
    const found = this.state.clients.find((c) => c.id === id);
    return found ? this.withTier(found) : undefined;
  }

  clientProductTier(client: ClientProfile | undefined): ProductTier {
    return client?.productTier === "text_back" ? "text_back" : "ai_receptionist";
  }

  getDefaultClient(): ClientProfile | undefined {
    return this.state.clients.find((c) => c.isDefault) ?? this.state.clients[0];
  }

  getActiveDemoClientId(): string | null {
    return this.state.activeDemoClientId;
  }

  getActiveDemoClient(): ClientProfile | undefined {
    if (!this.state.activeDemoClientId) return undefined;
    return this.getClient(this.state.activeDemoClientId);
  }

  findClientByTwilioNumber(rawNumber: unknown): ClientProfile | undefined {
    const normalised = normaliseUkPhoneToE164(rawNumber);
    if (!normalised) return undefined;
    return this.state.clients.find((c) => c.twilioNumber && phonesMatch(c.twilioNumber, normalised));
  }

  /**
   * Resolve which client should answer a call:
   * 1. Dedicated Twilio number match on To/Called
   * 2. Active demo client on the shared demo number
   * 3. Default seeded client / COMPANY_CONFIG_PATH fallback
   */
  resolveClientForCall(
    dialledNumber?: unknown,
    sharedDemoNumber?: unknown
  ): {
    client: ClientProfile | undefined;
    reason: "twilio_number" | "active_demo" | "default";
  } {
    const dialled = normaliseUkPhoneToE164(dialledNumber);
    const shared = normaliseUkPhoneToE164(sharedDemoNumber);
    const isSharedDemoLine = Boolean(dialled && shared && dialled === shared);
    if (!isSharedDemoLine) {
      const byNumber = this.findClientByTwilioNumber(dialledNumber);
      if (byNumber) return { client: byNumber, reason: "twilio_number" };
    }
    const demo = this.getActiveDemoClient();
    if (demo) return { client: demo, reason: "active_demo" };
    return { client: this.getDefaultClient(), reason: "default" };
  }

  upsertClient(profile: ClientProfile): ClientProfile {
    const normalised = this.withTier(profile);
    const idx = this.state.clients.findIndex((c) => c.id === normalised.id);
    if (idx >= 0) this.state.clients[idx] = normalised;
    else this.state.clients.push(normalised);
    this.persist();
    return normalised;
  }

  addSpamNumber(clientId: string, rawPhone: unknown): ClientProfile | undefined {
    const client = this.state.clients.find((c) => c.id === clientId);
    if (!client) return undefined;
    const phone = normaliseUkPhoneToE164(rawPhone);
    if (!phone) return undefined;
    const next = normaliseSpamBlocklist([...(client.spamBlocklist ?? []), phone]);
    client.spamBlocklist = next;
    client.updatedAt = new Date().toISOString();
    this.persist();
    return this.withTier(client);
  }

  removeSpamNumber(clientId: string, rawPhone: unknown): ClientProfile | undefined {
    const client = this.state.clients.find((c) => c.id === clientId);
    if (!client) return undefined;
    const phone = normaliseUkPhoneToE164(rawPhone);
    if (!phone) return undefined;
    client.spamBlocklist = (client.spamBlocklist ?? []).filter((n) => !phonesMatch(n, phone));
    client.updatedAt = new Date().toISOString();
    this.persist();
    return this.withTier(client);
  }

  setActiveDemoClientId(id: string | null): void {
    this.state.activeDemoClientId = id;
    this.persist();
  }

  deleteClient(id: string): { ok: true } | { ok: false; error: string } {
    const client = this.state.clients.find((c) => c.id === id);
    if (!client) return { ok: false, error: "That client could not be found." };
    if (client.isDefault) return { ok: false, error: "The original default client cannot be deleted." };
    this.state.clients = this.state.clients.filter((c) => c.id !== id);
    if (this.state.activeDemoClientId === id) {
      this.state.activeDemoClientId = this.getDefaultClient()?.id ?? null;
    }
    this.persist();
    return { ok: true };
  }

  dedicatedNumberTaken(number: string, exceptClientId?: string): boolean {
    return this.state.clients.some(
      (c) => c.id !== exceptClientId && c.twilioNumber && phonesMatch(c.twilioNumber, number)
    );
  }

  updateDefaultCompanyConfig(config: CompanyConfig): void {
    const def = this.state.clients.find((c) => c.isDefault);
    if (!def) return;
    def.config = config;
    def.updatedAt = new Date().toISOString();
    this.persist();
  }

  getUnbookedLeads(): CallRecord[] {
    return this.state.calls.filter(
      (c) =>
        !c.booked &&
        !isSpamCall(c) &&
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
