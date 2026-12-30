import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfigFromDisk } from "../src/config/loader.js";
import {
  STORE_REDIS_KEY,
  initializeStorePersistence,
  resolveRedisUrl,
  type RedisLikeClient,
} from "../src/dashboard/redisPersistence.js";
import { ReceptionistStore, type StorePersistenceState } from "../src/dashboard/store.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";

const config = loadConfigFromDisk(path.resolve("config/firm-config.json"));
const tempFiles: string[] = [];

class MemoryRedisClient implements RedisLikeClient {
  readonly data = new Map<string, string>();
  failGet = false;
  failSet = false;
  quitCalls = 0;

  async get(key: string): Promise<string | null> {
    if (this.failGet) throw new Error("ECONNREFUSED");
    return this.data.has(key) ? this.data.get(key)! : null;
  }

  async set(key: string, value: string): Promise<"OK"> {
    if (this.failSet) throw new Error("READONLY");
    this.data.set(key, value);
    return "OK";
  }

  async quit(): Promise<"OK"> {
    this.quitCalls += 1;
    return "OK";
  }
}

function tempStorePath(): string {
  const filePath = path.join(os.tmpdir(), `uark-redis-store-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  tempFiles.push(filePath);
  return filePath;
}

function sampleState(companyName: string): StorePersistenceState {
  const now = "2026-12-30T09:00:00.000Z";
  return {
    calls: [
      {
        callSid: "CA_redis_1",
        callerPhone: "+447700900111",
        startedAt: now,
        durationSeconds: 42,
        category: "Booked",
        safetyAlerts: [],
        extractedFields: { service: "Boiler service" },
        booked: true,
        transcript: [],
        smsSentIds: [],
        fsmSynced: false,
        estimatedCostGbp: 0.12,
      },
    ],
    spendByMonthGbp: { "2026-12": 1.25 },
    spendWarningAlertedMonth: {},
    clients: [
      {
        id: "client_salon",
        productTier: "ai_receptionist",
        isDefault: true,
        createdAt: now,
        updatedAt: now,
        config: {
          ...config,
          companyName,
        } as StorePersistenceState["clients"][number]["config"],
      },
    ],
    activeDemoClientId: "client_salon",
  };
}

afterEach(() => {
  for (const filePath of tempFiles.splice(0)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore missing temp files
    }
  }
});

describe("Redis durable persistence", () => {
  it("prefers REDIS_URL over KEY_VALUE_URL and ignores blanks", () => {
    expect(resolveRedisUrl({ REDIS_URL: " redis://redis-host:6379 ", KEY_VALUE_URL: "redis://kv:6379" })).toBe(
      "redis://redis-host:6379"
    );
    expect(resolveRedisUrl({ KEY_VALUE_URL: "redis://kv-host:6379" })).toBe("redis://kv-host:6379");
    expect(resolveRedisUrl({ REDIS_URL: "  ", KEY_VALUE_URL: "" })).toBeUndefined();
  });

  it("loads the full store snapshot from Redis on startup", async () => {
    const redis = new MemoryRedisClient();
    redis.data.set(STORE_REDIS_KEY, JSON.stringify(sampleState("Redis Salon")));
    const store = new ReceptionistStore(config, { redisDebounceMs: 10 });

    const result = await initializeStorePersistence({ store, redisClient: redis });

    expect(result).toEqual({ mode: "redis", migrated: false });
    expect(store.getPersistenceMode()).toBe("redis");
    expect(store.listClients()[0]?.config.companyName).toBe("Redis Salon");
    expect(store.getCall("CA_redis_1")?.booked).toBe(true);
    expect(store.getActiveDemoClientId()).toBe("client_salon");
    expect(store.getSpendStatus(new Date("2026-12-30T12:00:00Z")).totalGbp).toBe(1.25);
  });

  it("writes through mutations to Redis after debounce and on flush", async () => {
    const redis = new MemoryRedisClient();
    const store = new ReceptionistStore(config, { redisDebounceMs: 20 });
    await initializeStorePersistence({ store, redisClient: redis });
    store.seedDefaultClientIfEmpty();
    store.setActiveDemoClientId("default");
    await store.flush();

    const saved = JSON.parse(redis.data.get(STORE_REDIS_KEY) ?? "{}") as StorePersistenceState;
    expect(saved.clients.some((client) => client.id === "default")).toBe(true);
    expect(saved.activeDemoClientId).toBe("default");

    store.upsertCall({
      callSid: "CA_write_through",
      callerPhone: "+447700900222",
      startedAt: "2026-12-30T10:00:00.000Z",
      durationSeconds: 12,
      category: "Callback Needed",
      safetyAlerts: [],
      extractedFields: {},
      booked: false,
      transcript: [],
      smsSentIds: [],
      fsmSynced: false,
      estimatedCostGbp: 0,
    });
    await vi.waitFor(() => {
      const next = JSON.parse(redis.data.get(STORE_REDIS_KEY) ?? "{}") as StorePersistenceState;
      expect(next.calls.some((call) => call.callSid === "CA_write_through")).toBe(true);
    });
  });

  it("migrates file-store data into empty Redis once", async () => {
    const filePath = tempStorePath();
    fs.writeFileSync(filePath, JSON.stringify(sampleState("File Salon"), null, 2), "utf8");
    const redis = new MemoryRedisClient();
    const store = new ReceptionistStore(config, { filePath, redisDebounceMs: 10 });

    expect(store.listClients()[0]?.config.companyName).toBe("File Salon");

    const result = await initializeStorePersistence({ store, filePath, redisClient: redis });
    expect(result).toEqual({ mode: "redis", migrated: true });

    const migrated = JSON.parse(redis.data.get(STORE_REDIS_KEY) ?? "{}") as StorePersistenceState;
    expect(migrated.clients[0]?.config.companyName).toBe("File Salon");
    expect(migrated.calls[0]?.callSid).toBe("CA_redis_1");
    expect(migrated.activeDemoClientId).toBe("client_salon");

    const secondRedis = new MemoryRedisClient();
    secondRedis.data.set(STORE_REDIS_KEY, redis.data.get(STORE_REDIS_KEY)!);
    fs.writeFileSync(filePath, JSON.stringify(sampleState("Stale File Salon"), null, 2), "utf8");
    const restarted = new ReceptionistStore(config, { filePath });
    const second = await initializeStorePersistence({
      store: restarted,
      filePath,
      redisClient: secondRedis,
    });
    expect(second.migrated).toBe(false);
    expect(restarted.listClients()[0]?.config.companyName).toBe("File Salon");
  });

  it("falls back to the JSON file store when Redis is unreachable at startup", async () => {
    const filePath = tempStorePath();
    fs.writeFileSync(filePath, JSON.stringify(sampleState("Fallback Salon"), null, 2), "utf8");
    const store = new ReceptionistStore(config, { filePath });
    const errors: string[] = [];

    const result = await initializeStorePersistence({
      store,
      filePath,
      redisUrl: "redis://127.0.0.1:1",
      connect: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:1");
      },
      log: {
        log: () => undefined,
        warn: () => undefined,
        error: (...args) => errors.push(args.map(String).join(" ")),
      },
    });

    expect(result).toEqual({ mode: "file", migrated: false });
    expect(store.getPersistenceMode()).toBe("file");
    expect(store.listClients()[0]?.config.companyName).toBe("Fallback Salon");
    expect(errors.some((line) => line.includes("falling back to the JSON file store"))).toBe(true);
  });

  it("exposes persistence mode on /health without leaking the Redis URL", async () => {
    const redis = new MemoryRedisClient();
    redis.data.set(STORE_REDIS_KEY, JSON.stringify(sampleState("Health Salon")));
    const bundle: ReceptionistServerBundle = createReceptionistServer(config, { dryRun: true });
    await initializeStorePersistence({ store: bundle.store, redisClient: redis });
    await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = bundle.httpServer.address() as AddressInfo;

    try {
      const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json()) as {
        ok: boolean;
        storage: string;
      };
      expect(health.ok).toBe(true);
      expect(health.storage).toBe("redis");
      expect(JSON.stringify(health)).not.toContain("redis://");
      expect(JSON.stringify(health)).not.toContain("REDIS_URL");
    } finally {
      await bundle.store.closePersistence();
      await new Promise<void>((resolve, reject) => bundle.httpServer.close((err) => (err ? reject(err) : resolve())));
    }

    const fileBundle = createReceptionistServer(config, { dryRun: true });
    await new Promise<void>((resolve) => fileBundle.httpServer.listen(0, "127.0.0.1", resolve));
    const filePort = (fileBundle.httpServer.address() as AddressInfo).port;
    try {
      const health = await fetch(`http://127.0.0.1:${filePort}/health`).then((r) => r.json()) as { storage: string };
      expect(health.storage).toBe("file");
    } finally {
      await new Promise<void>((resolve, reject) =>
        fileBundle.httpServer.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
