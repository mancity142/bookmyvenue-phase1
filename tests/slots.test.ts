import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MemoryCacheClient,
  RedisCacheClient,
  availabilityKey,
  createSlotLocker,
  slotLockKeys,
} from "../src/lib/slots";

const DATE = "2030-05-14";

describe("lock keys", () => {
  it("names a lock per venue, date and slot", async () => {
    assert.deepEqual(slotLockKeys(7, DATE, ["morning", "evening"]), [
      `lock:7:${DATE}:morning`,
      `lock:7:${DATE}:evening`,
    ]);
    assert.equal(availabilityKey(7, DATE), `avail:7:${DATE}`);
  });
});

describe("slot locking", () => {
  it("stops a second request from holding the same slots", async () => {
    const locker = createSlotLocker({ client: new MemoryCacheClient() });
    const keys = slotLockKeys(1, DATE, ["evening"]);

    const first = await locker.acquire(keys);
    assert.ok(first);
    assert.equal(await locker.acquire(keys), null);

    await locker.release(first);
    const retry = await locker.acquire(keys);
    assert.ok(retry, "the slot should be lockable again after release");
    await locker.release(retry);
  });

  it("releases everything it already holds when one slot is busy", async () => {
    const client = new MemoryCacheClient();
    const locker = createSlotLocker({ client });
    const held = await locker.acquire(slotLockKeys(1, DATE, ["afternoon"]));
    assert.ok(held);

    const partial = await locker.acquire(slotLockKeys(1, DATE, ["morning", "afternoon"]));
    assert.equal(partial, null);

    const morningAfter = await locker.acquire(slotLockKeys(1, DATE, ["morning"]));
    assert.ok(morningAfter, "the first slot of the failed attempt must not stay locked");
    await locker.release(morningAfter);
    await locker.release(held);
  });

  it("never releases a lock owned by another token", async () => {
    const client = new MemoryCacheClient();
    const locker = createSlotLocker({ client });
    const keys = slotLockKeys(1, DATE, ["morning"]);

    const first = await locker.acquire(keys);
    assert.ok(first);
    await client.unlock("bmv:" + keys[0], "someone-else");
    assert.equal(await locker.acquire(keys), null, "a foreign token must not free the lock");

    await locker.release(first);
    assert.ok(await locker.acquire(keys));
  });

  it("expires a lock after its TTL", async () => {
    let now = 1_000;
    const client = new MemoryCacheClient(() => now);
    const locker = createSlotLocker({ client });
    const keys = slotLockKeys(2, DATE, ["evening"]);

    const lock = await locker.acquire(keys, 5_000);
    assert.ok(lock);
    assert.equal(await locker.acquire(keys), null);

    now += 5_001;
    const later = await locker.acquire(keys);
    assert.ok(later, "an expired lock should free the slot");
    await locker.release(later);
  });

  it("prefixes keys so several apps can share one Redis", async () => {
    const client = new MemoryCacheClient();
    const locker = createSlotLocker({ client, prefix: "bmv-test" });
    const lock = await locker.acquire(slotLockKeys(3, DATE, ["morning"]));
    assert.ok(lock);
    assert.equal(await client.read("bmv-test:avail:3:" + DATE), null);
    assert.equal(await client.tryLock("bmv:lock:3:" + DATE + ":morning", "other", 1000), true);
    await locker.release(lock);
  });
});

describe("availability cache", () => {
  it("serves a cached value until it is forgotten", async () => {
    const locker = createSlotLocker({ client: new MemoryCacheClient(() => 0) });
    let loads = 0;
    const load = async () => {
      loads += 1;
      return { slots: ["morning"], version: loads };
    };

    const first = await locker.cached(availabilityKey(1, DATE), 15, load);
    const second = await locker.cached(availabilityKey(1, DATE), 15, load);
    assert.deepEqual(first, second);
    assert.equal(loads, 1);

    await locker.forget(availabilityKey(1, DATE));
    const third = await locker.cached(availabilityKey(1, DATE), 15, load);
    assert.equal(loads, 2);
    assert.deepEqual(third, { slots: ["morning"], version: 2 });
  });

  it("treats an unreadable entry as a miss", async () => {
    const client = new MemoryCacheClient();
    await client.write("bmv:avail:9:" + DATE, "{not json", 15);
    const locker = createSlotLocker({ client });
    let loads = 0;
    const value = await locker.cached(availabilityKey(9, DATE), 15, async () => {
      loads += 1;
      return "fresh";
    });
    assert.equal(value, "fresh");
    assert.equal(loads, 1);
  });
});

describe("redis client wiring", () => {
  function stubRedis(options: { setResult?: string | null } = {}) {
    const calls: { name: string; args: unknown[] }[] = [];
    const redis = {
      set: async (...args: (string | number)[]) => {
        calls.push({ name: "set", args });
        return options.setResult === undefined ? "OK" : options.setResult;
      },
      get: async (key: string) => {
        calls.push({ name: "get", args: [key] });
        return "value";
      },
      del: async (key: string) => {
        calls.push({ name: "del", args: [key] });
        return 1;
      },
      eval: async (script: string, numKeys: number, ...args: (string | number)[]) => {
        calls.push({ name: "eval", args: [script, numKeys, ...args] });
        return 1;
      },
    };
    return { redis, calls };
  }

  const argsOf = (calls: { name: string; args: unknown[] }[], name: string) =>
    calls.find((call) => call.name === name)?.args as (string | number)[] | undefined;

  it("uses SET NX PX for a lock", async () => {
    const { redis, calls } = stubRedis();
    const client = new RedisCacheClient("redis://unused", redis);
    assert.equal(await client.tryLock("bmv:lock", "token", 5000), true);

    assert.deepEqual(argsOf(calls, "set"), ["bmv:lock", "token", "PX", 5000, "NX"]);
  });

  it("reports a failed lock when Redis refuses SET NX", async () => {
    const { redis } = stubRedis({ setResult: null });
    const client = new RedisCacheClient("redis://unused", redis);
    assert.equal(await client.tryLock("bmv:lock", "token", 5000), false);
  });

  it("releases with a compare-and-delete script", async () => {
    const { redis, calls } = stubRedis();
    const client = new RedisCacheClient("redis://unused", redis);
    await client.unlock("bmv:lock", "token");

    const args = argsOf(calls, "eval");
    assert.ok(args);
    assert.equal(args[1], 1);
    assert.equal(args[2], "bmv:lock");
    assert.equal(args[3], "token");
    assert.match(String(args[0]), /redis\.call\("get", KEYS\[1\]\) == ARGV\[1\]/);
  });

  it("stores cached values with a TTL", async () => {
    const { redis, calls } = stubRedis();
    const client = new RedisCacheClient("redis://unused", redis);
    await client.write("bmv:avail", "{}", 15);
    assert.deepEqual(argsOf(calls, "set"), ["bmv:avail", "{}", "EX", 15]);
  });
});
