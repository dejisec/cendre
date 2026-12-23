import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { newId } from "../src/index";
import type { SecretStore, StoredSecret } from "../src/store";
import { create, read } from "./helpers";

const stubFor = (id: string) => env.SECRETS.getByName(id);

const storedKeys = (id: string) =>
  runInDurableObject<SecretStore, number>(stubFor(id), (_, state) => [...state.storage.kv.list()].length);

describe("one-time reads", () => {
  it("gives a secret to exactly one of many simultaneous readers", async () => {
    for (let round = 0; round < 5; round++) {
      const id = await create();
      const statuses = (await Promise.all(Array.from({ length: 10 }, () => read(id)))).map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect(statuses.filter((s) => s === 404)).toHaveLength(9);
    }
  });

  it("leaves nothing stored and no alarm after a read", async () => {
    const id = await create();
    expect(await storedKeys(id)).toBe(1);
    await read(id);
    expect(await storedKeys(id)).toBe(0);
    expect(await runDurableObjectAlarm(stubFor(id))).toBe(false);
  });

  it("keeps the secret readable if deleting it fails", async () => {
    const id = await create();
    await runInDurableObject<SecretStore, void>(stubFor(id), async (store, state) => {
      const spy = vi.spyOn(state.storage, "deleteAll").mockRejectedValueOnce(new Error("disk"));
      await expect(store.take()).rejects.toThrow("disk");
      spy.mockRestore();
    });
    expect((await read(id)).status).toBe(200);
    expect((await read(id)).status).toBe(404);
  });

  it("refuses to overwrite an existing secret", async () => {
    const id = await create();
    // Called inside the object so the rejection isn't also reported as an uncaught RPC error.
    await runInDurableObject<SecretStore, void>(stubFor(id), async (store) => {
      await expect(store.put("other", "iv", 60)).rejects.toThrow("already in use");
    });
    expect(await (await read(id)).json()).toMatchObject({ ciphertext: "ciphertext-value" });
  });
});

describe("expiry", () => {
  it("sets the alarm and expiry to creation time plus TTL", async () => {
    const before = Date.now();
    const id = await create({ ttl_secs: 120 });
    const after = Date.now();
    await runInDurableObject<SecretStore, void>(stubFor(id), async (_, state) => {
      const { expiresAt } = state.storage.kv.get<StoredSecret>("secret")!;
      expect(expiresAt).toBeGreaterThanOrEqual(before + 120_000);
      expect(expiresAt).toBeLessThanOrEqual(after + 120_000);
      expect(await state.storage.getAlarm()).toBe(expiresAt);
    });
  });

  it("refuses and deletes an expired secret even if the alarm hasn't run", async () => {
    const id = await create();
    await runInDurableObject<SecretStore, void>(stubFor(id), (_, state) => {
      const secret = state.storage.kv.get<StoredSecret>("secret")!;
      state.storage.kv.put("secret", { ...secret, expiresAt: Date.now() });
    });
    expect((await read(id)).status).toBe(404);
    expect(await storedKeys(id)).toBe(0);
  });

  it("deletes an unread secret when the alarm fires", async () => {
    const id = await create();
    expect(await runDurableObjectAlarm(stubFor(id))).toBe(true);
    expect(await storedKeys(id)).toBe(0);
    expect((await read(id)).status).toBe(404);
  });

  it("schedules another try if the alarm can't delete", async () => {
    const id = await create();
    await runInDurableObject<SecretStore, void>(stubFor(id), async (store, state) => {
      const spy = vi.spyOn(state.storage, "deleteAll").mockRejectedValueOnce(new Error("disk"));
      await state.storage.deleteAlarm();
      await store.alarm();
      spy.mockRestore();
      expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
    });
    expect(await runDurableObjectAlarm(stubFor(id))).toBe(true);
    expect(await storedKeys(id)).toBe(0);
  });

  it("expires on its own after a short TTL", async () => {
    const id = await create({ ttl_secs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await storedKeys(id)).toBe(0);
    expect((await read(id)).status).toBe(404);
  });
});

it("stores nothing when an unknown id is looked up", async () => {
  const id = newId();
  await read(id);
  expect(await storedKeys(id)).toBe(0);
});
