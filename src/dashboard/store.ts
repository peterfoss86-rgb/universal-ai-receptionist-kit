import fs from "node:fs";
import path from "node:path";
import type {
  BookingRecord,
  CalendarConnection,
  CallRecord,
  CallbackQueueItem,
  ClientProfile,
  ClientSecretBag,
  CompanyConfig,
  IntegrationDryRunLog,
  OAuthPendingState,
  ProductTier,
  ResolvedConfig,
  SelfSetupInvite,
  SpendStatus,
} from "../types/index.js";
import { toCompanyConfig } from "../config/loader.js";
import { normaliseUkPhoneToE164, phonesMatch } from "../clients/phone.js";
import { clientIsLive } from "../clients/onboarding.js";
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
    calendarConnections: {},
    oauthPending: {},
    clientSecrets: {},
    callbackQueue: [],
    integrationLogs: [],
    bookings: [],
    selfSetupInvites: [],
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
      calendarConnections: loaded.calendarConnections ?? {},
      oauthPending: loaded.oauthPending ?? {},
      clientSecrets: loaded.clientSecrets ?? {},
      callbackQueue: loaded.callbackQueue ?? [],
      integrationLogs: loaded.integrationLogs ?? [],
      bookings: loaded.bookings ?? [],
      selfSetupInvites: loaded.selfSetupInvites ?? [],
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

  clientIsLive(client: ClientProfile | undefined): boolean {
    return clientIsLive(client);
  }

  /**
   * Resolve which client should answer a call:
   * 1. Dedicated Twilio number match on To/Called (draft clients do not take real calls)
   * 2. Active demo client on the shared demo number
   * 3. Default seeded client / COMPANY_CONFIG_PATH fallback
   */
  resolveClientForCall(
    dialledNumber?: unknown,
    sharedDemoNumber?: unknown
  ): {
    client: ClientProfile | undefined;
    reason: "twilio_number" | "active_demo" | "default" | "draft_not_live";
  } {
    const dialled = normaliseUkPhoneToE164(dialledNumber);
    const shared = normaliseUkPhoneToE164(sharedDemoNumber);
    const isSharedDemoLine = Boolean(dialled && shared && dialled === shared);
    if (!isSharedDemoLine) {
      const byNumber = this.findClientByTwilioNumber(dialledNumber);
      if (byNumber) {
        if (!clientIsLive(byNumber)) return { client: byNumber, reason: "draft_not_live" };
        return { client: byNumber, reason: "twilio_number" };
      }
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
    this.state.selfSetupInvites = (this.state.selfSetupInvites ?? []).map((invite) =>
      invite.clientId === id && !invite.revokedAt
        ? { ...invite, revokedAt: new Date().toISOString() }
        : invite
    );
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

      const client = call.clientId ? this.getClient(call.clientId) : undefined;
      const audioDays = client?.config.extras?.recordingRetentionDays ?? this.config.retention.audioDays;
      const clientAudioCutoffMs = nowMs - audioDays * 86_400_000;
      if (startedMs < clientAudioCutoffMs && (call.recordingUrl || call.recordingSid) && !call.audioPurged) {
        call.recordingUrl = undefined;
        call.recordingSid = undefined;
        call.voicemailUrl = undefined;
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

  getCalendarConnection(clientId: string): CalendarConnection | undefined {
    return this.state.calendarConnections?.[clientId];
  }

  saveCalendarConnection(connection: CalendarConnection): void {
    this.state.calendarConnections = this.state.calendarConnections ?? {};
    this.state.calendarConnections[connection.clientId] = connection;
    this.persist();
  }

  clearCalendarConnection(clientId: string): void {
    if (!this.state.calendarConnections) return;
    delete this.state.calendarConnections[clientId];
    this.persist();
  }

  saveOAuthPending(pending: OAuthPendingState): void {
    this.state.oauthPending = this.state.oauthPending ?? {};
    this.state.oauthPending[pending.state] = pending;
    this.persist();
  }

  takeOAuthPending(state: string): OAuthPendingState | undefined {
    const pending = this.state.oauthPending?.[state];
    if (!pending) return undefined;
    delete this.state.oauthPending![state];
    this.persist();
    return pending;
  }

  getClientSecrets(clientId: string): ClientSecretBag {
    return { ...(this.state.clientSecrets?.[clientId] ?? {}) };
  }

  saveClientSecrets(clientId: string, secrets: ClientSecretBag): void {
    this.state.clientSecrets = this.state.clientSecrets ?? {};
    const current = this.state.clientSecrets[clientId] ?? {};
    this.state.clientSecrets[clientId] = { ...current, ...secrets };
    this.persist();
  }

  clientSecretFlags(clientId: string): {
    hasServicem8ApiKey: boolean;
    hasJobberAccessToken: boolean;
    hasPoweredNowApiKey: boolean;
  } {
    const bag = this.getClientSecrets(clientId);
    return {
      hasServicem8ApiKey: Boolean(bag.servicem8ApiKey),
      hasJobberAccessToken: Boolean(bag.jobberAccessToken),
      hasPoweredNowApiKey: Boolean(bag.poweredNowApiKey),
    };
  }

  listCallbackQueue(clientId?: string): CallbackQueueItem[] {
    const items = this.state.callbackQueue ?? [];
    return clientId ? items.filter((item) => item.clientId === clientId) : [...items];
  }

  upsertCallback(item: CallbackQueueItem): CallbackQueueItem {
    this.state.callbackQueue = this.state.callbackQueue ?? [];
    const idx = this.state.callbackQueue.findIndex((row) => row.id === item.id);
    if (idx >= 0) this.state.callbackQueue[idx] = item;
    else this.state.callbackQueue.unshift(item);
    this.persist();
    return item;
  }

  logIntegration(entry: Omit<IntegrationDryRunLog, "id" | "createdAt"> & { createdAt?: string }): IntegrationDryRunLog {
    const logged: IntegrationDryRunLog = {
      id: `ilog_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      createdAt: entry.createdAt ?? new Date().toISOString(),
      clientId: entry.clientId,
      kind: entry.kind,
      summary: entry.summary,
      payload: entry.payload,
    };
    this.state.integrationLogs = [logged, ...(this.state.integrationLogs ?? [])].slice(0, 200);
    this.persist();
    console.info(`[dry-run] ${logged.kind}: ${logged.summary}`);
    return logged;
  }

  listIntegrationLogs(limit = 50): IntegrationDryRunLog[] {
    return (this.state.integrationLogs ?? []).slice(0, limit);
  }

  upsertBooking(booking: BookingRecord & { clientId?: string }): void {
    this.state.bookings = this.state.bookings ?? [];
    const idx = this.state.bookings.findIndex((row) => row.bookingId === booking.bookingId);
    if (idx >= 0) this.state.bookings[idx] = booking;
    else this.state.bookings.unshift(booking);
    this.persist();
  }

  listBookings(clientId?: string): Array<BookingRecord & { clientId?: string }> {
    const rows = this.state.bookings ?? [];
    return clientId ? rows.filter((row) => !row.clientId || row.clientId === clientId) : [...rows];
  }

  findActiveBookingForCaller(
    callerPhone: string,
    clientId?: string
  ): (BookingRecord & { clientId?: string }) | undefined {
    return this.listBookings(clientId).find(
      (row) => row.callerPhone === callerPhone && row.status !== "cancelled"
    );
  }

  listSelfSetupInvites(): SelfSetupInvite[] {
    return [...(this.state.selfSetupInvites ?? [])];
  }

  getSelfSetupInviteByToken(token: string): SelfSetupInvite | undefined {
    const value = token.trim();
    if (!value) return undefined;
    return (this.state.selfSetupInvites ?? []).find((invite) => invite.token === value);
  }

  getSelfSetupInvite(id: string): SelfSetupInvite | undefined {
    return (this.state.selfSetupInvites ?? []).find((invite) => invite.id === id);
  }

  saveSelfSetupInvite(invite: SelfSetupInvite): SelfSetupInvite {
    this.state.selfSetupInvites = this.state.selfSetupInvites ?? [];
    const idx = this.state.selfSetupInvites.findIndex((row) => row.id === invite.id);
    if (idx >= 0) this.state.selfSetupInvites[idx] = invite;
    else this.state.selfSetupInvites.unshift(invite);
    this.persist();
    return invite;
  }

  revokeInvitesForClient(clientId: string, nowIso: string): void {
    this.state.selfSetupInvites = (this.state.selfSetupInvites ?? []).map((invite) =>
      invite.clientId === clientId && !invite.revokedAt ? { ...invite, revokedAt: nowIso } : invite
    );
    this.persist();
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
