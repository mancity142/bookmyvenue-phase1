import { randomUUID } from "node:crypto";
import Redis from "ioredis";

/**
 * Slot infrastructure: distributed locks and a short-lived availability cache.
 *
 * Two processes can read "slot is free" at the same time, so the database unique
 * index alone would turn a race into an error page. The booking path takes a short
 * Redis lock per (venue, date, slot) first, which serialises the competing requests;
 * the unique index stays the final authority. Availability reads are cached for a
 * few seconds because every venue page render otherwise asks the same question.
 *
 * `REDIS_URL` selects Redis. Without it the app uses an in-process client with the
 * same interface, so local development and tests need no server — but that
 * fallback only coordinates inside one process.
 */
export const LOCK_TTL_MS = 10_000;
export const AVAILABILITY_TTL_SECONDS = 15;

export type CacheClient = {
  tryLock(key: string, token: string, ttlMs: number): Promise<boolean>;
  unlock(key: string, token: string): Promise<void>;
  read(key: string): Promise<string | null>;
  write(key: string, value: string, ttlSeconds: number): Promise<void>;
  remove(key: string): Promise<void>;
};

export type SlotLock = { keys: string[]; token: string };

export type SlotLocker = {
  backend: "redis" | "memory";
  acquire(keys: string[], ttlMs?: number): Promise<SlotLock | null>;
  release(lock: SlotLock): Promise<void>;
  cached<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T>;
  forget(key: string): Promise<void>;
};

/** Lock identity is per venue, day and slot block. */
export function slotLockKeys(venueId: number, date: string, slots: string[]): string[] {
  return slots.map((slot) => `lock:${venueId}:${date}:${slot}`);
}

export function availabilityKey(venueId: number, date: string): string {
  return `avail:${venueId}:${date}`;
}

export function createSlotLocker(options: { client: CacheClient; prefix?: string }): SlotLocker {
  const prefix = options.prefix?.trim() || "bmv";
  const { client } = options;
  const keyFor = (key: string) => `${prefix}:${key}`;

  const locker: SlotLocker = {
    backend: client instanceof RedisCacheClient ? "redis" : "memory",

    async acquire(keys, ttlMs = LOCK_TTL_MS) {
      const token = randomUUID();
      const acquired: string[] = [];

      for (const key of keys) {
        const ok = await client.tryLock(keyFor(key), token, ttlMs);
        if (!ok) {
          await Promise.all(acquired.map((held) => client.unlock(keyFor(held), token)));
          return null;
        }
        acquired.push(key);
      }

      return { keys: acquired, token };
    },

    async release(lock) {
      await Promise.all(lock.keys.map((key) => client.unlock(keyFor(key), lock.token)));
    },

    async cached<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
      const cached = await client.read(keyFor(key));
      if (cached !== null) {
        try {
          return JSON.parse(cached) as T;
        } catch {
          // A corrupt entry is just a miss.
        }
      }

      const value = await load();
      await client.write(keyFor(key), JSON.stringify(value), ttlSeconds);
      return value;
    },

    async forget(key) {
      await client.remove(keyFor(key));
    },
  };

  return locker;
}

/** Process-local Redis stand-in. Locks are token-owned and expire like Redis SET PX. */
export class MemoryCacheClient implements CacheClient {
  private locks = new Map<string, { token: string; expiresAt: number }>();
  private values = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async tryLock(key: string, token: string, ttlMs: number): Promise<boolean> {
    const current = this.locks.get(key);
    if (current && current.expiresAt > this.now()) return false;
    this.locks.set(key, { token, expiresAt: this.now() + ttlMs });
    return true;
  }

  async unlock(key: string, token: string): Promise<void> {
    const current = this.locks.get(key);
    if (current && current.token === token) this.locks.delete(key);
  }

  async read(key: string): Promise<string | null> {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.values.delete(key);
      return null;
    }
    return entry.value;
  }

  async write(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.values.set(key, { value, expiresAt: this.now() + ttlSeconds * 1000 });
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }
}

type RedisCommands = {
  set(...args: (string | number)[]): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
};

const RELEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end`;

/** Redis implementation using SET NX PX and a compare-and-delete release. */
export class RedisCacheClient implements CacheClient {
  private readonly redis: RedisCommands;

  constructor(url: string, redis?: RedisCommands) {
    if (redis) {
      this.redis = redis;
      return;
    }
    const client = new Redis(url, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 2000,
      lazyConnect: false,
    });
    // Connection problems surface as a failed lock, not an unhandled error event.
    client.on("error", () => {});
    this.redis = client as unknown as RedisCommands;
  }

  async tryLock(key: string, token: string, ttlMs: number): Promise<boolean> {
    const result = await this.redis.set(key, token, "PX", ttlMs, "NX");
    return result === "OK";
  }

  async unlock(key: string, token: string): Promise<void> {
    await this.redis.eval(RELEASE_SCRIPT, 1, key, token);
  }

  async read(key: string): Promise<string | null> {
    return this.redis.get(key);
  }

  async write(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(key, value, "EX", ttlSeconds);
  }

  async remove(key: string): Promise<void> {
    await this.redis.del(key);
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __bmvSlotLocker: SlotLocker | undefined;
}

/** One locker per process, wired to Redis when REDIS_URL is set. */
export function slotLocker(env: Record<string, string | undefined> = process.env): SlotLocker {
  if (globalThis.__bmvSlotLocker) return globalThis.__bmvSlotLocker;

  const url = env.REDIS_URL?.trim();
  const locker = createSlotLocker({
    client: url
      ? new RedisCacheClient(url)
      : new MemoryCacheClient(),
    prefix: env.REDIS_PREFIX,
  });

  globalThis.__bmvSlotLocker = locker;
  return locker;
}
