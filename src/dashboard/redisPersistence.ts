import { Redis } from "ioredis";
import type { ReceptionistStore } from "./store.js";
import {
  readStoreFileSnapshot,
  snapshotHasData,
  type StorePersistenceState,
} from "./storeSnapshot.js";

export const STORE_REDIS_KEY = "uark:store:v1";

export type PersistenceMode = "redis" | "file";

export interface RedisLikeClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  quit?(): Promise<unknown>;
}

export interface PersistenceLogger {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface InitializeStorePersistenceOptions {
  store: ReceptionistStore;
  filePath?: string;
  redisUrl?: string;
  redisClient?: RedisLikeClient;
  connect?: (url: string) => Promise<RedisLikeClient>;
  env?: NodeJS.ProcessEnv;
  log?: PersistenceLogger;
}

export interface InitializeStorePersistenceResult {
  mode: PersistenceMode;
  migrated: boolean;
}

export function resolveRedisUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const redisUrl = env.REDIS_URL?.trim();
  if (redisUrl) return redisUrl;
  const keyValueUrl = env.KEY_VALUE_URL?.trim();
  if (keyValueUrl) return keyValueUrl;
  return undefined;
}

export async function connectRedisClient(url: string): Promise<RedisLikeClient> {
  const client = new Redis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
    lazyConnect: true,
    enableOfflineQueue: false,
  });

  try {
    await client.connect();
    await client.ping();
  } catch (err) {
    client.disconnect();
    throw err;
  }

  return {
    get: (key) => client.get(key),
    set: (key, value) => client.set(key, value),
    quit: async () => {
      await client.quit();
    },
  };
}

function parseSnapshot(raw: string): StorePersistenceState | undefined {
  try {
    const parsed = JSON.parse(raw) as StorePersistenceState;
    if (!parsed || typeof parsed !== "object") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function closeQuietly(client: RedisLikeClient | undefined): Promise<void> {
  if (!client?.quit) return;
  try {
    await client.quit();
  } catch {
    // ignore close errors during fallback
  }
}

/**
 * Load durable state from Redis when REDIS_URL / KEY_VALUE_URL is set.
 * Falls back to the JSON file store if Redis is missing or unreachable.
 */
export async function initializeStorePersistence(
  opts: InitializeStorePersistenceOptions
): Promise<InitializeStorePersistenceResult> {
  const log = opts.log ?? console;
  const redisUrl = opts.redisUrl ?? resolveRedisUrl(opts.env);
  if (!opts.redisClient && !redisUrl) {
    return { mode: "file", migrated: false };
  }

  let client = opts.redisClient;
  try {
    if (!client) {
      client = await (opts.connect ?? connectRedisClient)(redisUrl!);
    }

    const raw = await client.get(STORE_REDIS_KEY);
    if (raw && raw.trim()) {
      const parsed = parseSnapshot(raw);
      if (!parsed) {
        log.error(
          "[persistence] Redis snapshot at uark:store:v1 is unreadable; falling back to the JSON file store."
        );
        await closeQuietly(client);
        return { mode: "file", migrated: false };
      }
      opts.store.applySnapshot(parsed);
      opts.store.attachRedis(client);
      log.log("[persistence] Loaded store snapshot from Redis (uark:store:v1).");
      return { mode: "redis", migrated: false };
    }

    const fileSnapshot = opts.filePath ? readStoreFileSnapshot(opts.filePath) : undefined;
    if (fileSnapshot && snapshotHasData(fileSnapshot)) {
      opts.store.applySnapshot(fileSnapshot);
    }

    opts.store.attachRedis(client);
    if (opts.store.hasPersistedData() || (fileSnapshot && snapshotHasData(fileSnapshot))) {
      await opts.store.flush();
      log.log("[persistence] Redis was empty; seeded Redis from the JSON file store.");
      return { mode: "redis", migrated: true };
    }

    log.log("[persistence] Redis is empty; starting with a fresh durable store.");
    return { mode: "redis", migrated: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error(
      `[persistence] Redis is unreachable at startup (${message}); falling back to the JSON file store.`
    );
    await closeQuietly(client);
    return { mode: "file", migrated: false };
  }
}
