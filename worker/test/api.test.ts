import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker, { newId, visitorKey } from "../src/index";
import { call, create, newVisitor, post, read } from "./helpers";

const valid = { ciphertext: "ciphertext-value", iv: "iv-value", ttl_secs: 60 };

describe("creating and reading", () => {
  it("returns the secret once, then 404", async () => {
    const id = await create();
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);

    const first = await read(id);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ id, ...valid });

    const second = await read(id);
    expect(second.status).toBe(404);
    expect(await second.json()).toEqual({ error: "secret not found" });
  });

  it("keeps secrets separate", async () => {
    const [a, b] = await Promise.all([create({ ciphertext: "a" }), create({ ciphertext: "b" })]);
    expect(await (await read(b)).json()).toMatchObject({ ciphertext: "b" });
    expect(await (await read(a)).json()).toMatchObject({ ciphertext: "a" });
  });

  it("ignores extra fields and accepts the longest TTL", async () => {
    const res = await post({ ...valid, ttl_secs: 86400, extra: 1 });
    expect(res.status).toBe(200);
  });

  it("does not burn the secret on HEAD or other methods", async () => {
    const id = await create();
    for (const method of ["HEAD", "DELETE", "POST"]) {
      const res = await call(`/api/secret/${id}`, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
    }
    expect((await read(id)).status).toBe(200);
  });
});

describe("rejected requests", () => {
  const nonEmpty = "ciphertext and iv must be non-empty strings";
  const ttlRange = "ttl_secs must be between 1 and 86400 seconds";

  it.each([
    [{ ...valid, ciphertext: "" }, nonEmpty],
    [{ ...valid, ciphertext: " " }, nonEmpty],
    [{ ...valid, iv: "\t\n" }, nonEmpty],
    [{ ...valid, ttl_secs: 0 }, ttlRange],
    [{ ...valid, ttl_secs: 86401 }, ttlRange],
  ])("400 for %j", async (body, message) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: message });
  });

  it.each([
    [{ ...valid, ttl_secs: -1 }],
    [{ ...valid, ttl_secs: 1.5 }],
    [{ ...valid, ttl_secs: "60" }],
    [{ ...valid, ttl_secs: 2 ** 32 }],
    [{ ciphertext: "c", ttl_secs: 60 }],
    [{ ...valid, iv: 1 }],
    [[]],
    [null],
  ])("422 for %j", async (body) => {
    const res = await post(body);
    expect(res.status).toBe(422);
    expect(await res.text()).toMatch(/^Failed to deserialize the JSON body into the target type/);
  });

  it("400 for invalid JSON", async () => {
    const res = await post("{nope");
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/^Failed to parse the request body as JSON/);
  });

  it("400 for invalid UTF-8, instead of storing altered text", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(valid));
    bytes[bytes.indexOf("ciphertext-value".charCodeAt(0), 15)] = 0xff;
    const res = await call("/api/secrets", { method: "POST", headers: { "content-type": "application/json" }, body: bytes });
    expect(res.status).toBe(400);
  });

  it("415 without a JSON content type", async () => {
    const res = await post(valid, { "content-type": "text/plain" });
    expect(res.status).toBe(415);
    expect(await res.text()).toBe("Expected request with `Content-Type: application/json`");
  });

  it("404 for malformed ids and unknown routes, 405 for the wrong method", async () => {
    for (const id of ["short", "a".repeat(23), "!".repeat(22), "a".repeat(21) + "B"]) {
      const res = await read(id);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "secret not found" });
    }
    expect((await read(newId())).status).toBe(404);
    expect((await call("/api/nope")).status).toBe(404);
    expect((await call("/api/secret/")).status).toBe(404);
    const wrong = await call("/api/secrets");
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("POST");
  });
});

describe("size limit", () => {
  const bodyOf = (bytes: number) => {
    const shell = JSON.stringify({ ...valid, ciphertext: "" });
    return JSON.stringify({ ...valid, ciphertext: "a".repeat(bytes - shell.length) });
  };

  it("stores and returns a secret of exactly 2 MB", async () => {
    const body = bodyOf(2 * 1024 * 1024);
    const res = await post(body);
    expect(res.status).toBe(200);
    const { id } = (await res.json()) as { id: string };
    const secret = (await (await read(id)).json()) as { ciphertext: string };
    expect(secret.ciphertext === (JSON.parse(body) as { ciphertext: string }).ciphertext).toBe(true);
  });

  it("refuses one byte more, with or without a declared length", async () => {
    const body = bodyOf(2 * 1024 * 1024 + 1);
    expect((await post(body)).status).toBe(413);
    const stream = new Response(body).body!;
    const res = await call("/api/secrets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
    });
    expect(res.status).toBe(413);
  });
});

describe("rate limit", () => {
  it("allows 60 requests a minute per visitor, without affecting others", async () => {
    const ip = newVisitor();
    let allowed = 0;
    let blocked: Response | undefined;
    while (!blocked && allowed <= 120) {
      const res = await call(`/api/secret/${newId()}`, {}, ip);
      if (res.status === 429) blocked = res;
      else allowed++;
    }
    // The local limiter counts per clock minute. A run that crosses into the
    // next minute gets a second allowance, so up to 120 can pass.
    expect(allowed).toBeGreaterThanOrEqual(60);
    expect(allowed).toBeLessThanOrEqual(120);
    expect(await blocked!.json()).toEqual({ error: "too many requests" });
    expect((await call(`/api/secret/${newId()}`)).status).toBe(404);
  });

  it("neither reads nor creates when the visitor is over the limit", async () => {
    const id = await create();
    const keys: string[] = [];
    const blockedEnv = {
      ...env,
      RATE_LIMITER: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) },
    } as unknown as Env;
    const send = (path: string, init: { method?: string; body?: string } = {}) =>
      worker.fetch(
        new Request<unknown, IncomingRequestCfProperties>(`https://cendre.test${path}`, {
          ...init,
          headers: { "cf-connecting-ip": "203.0.113.7", "content-type": "application/json" },
        }),
        blockedEnv,
      );
    expect((await send(`/api/secret/${id}`)).status).toBe(429);
    expect((await send("/api/secrets", { method: "POST", body: JSON.stringify(valid) })).status).toBe(429);
    expect(keys).toEqual(["203.0.113.7", "203.0.113.7"]);
    expect((await read(id)).status).toBe(200);
  });

  it("answers a normal 500 if the limiter itself fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenEnv = { ...env, RATE_LIMITER: { limit: async () => { throw new Error("down"); } } } as unknown as Env;
    const res = await worker.fetch(new Request<unknown, IncomingRequestCfProperties>("https://cendre.test/api/secrets"), brokenEnv);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal storage error" });
    vi.restoreAllMocks();
  });

  it("groups IPv6 visitors by /64", () => {
    expect(visitorKey("203.0.113.7")).toBe("203.0.113.7");
    expect(visitorKey(null)).toBe("unknown");
    const key = "2001:db8:1:2::/64";
    expect(visitorKey("2001:db8:1:2:3:4:5:6")).toBe(key);
    expect(visitorKey("2001:0db8:0001:0002::1")).toBe(key);
    expect(visitorKey("2001:DB8:1:2::")).toBe(key);
    expect(visitorKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(visitorKey("2001:db8:1:3::1")).not.toBe(key);
  });
});

describe("headers and logs", () => {
  it("sends the security headers on every kind of response", async () => {
    const id = await create();
    const responses = await Promise.all([
      post(valid), read(id), read(newId()), post("{nope"), call("/api/nope"), call("/api/secrets"),
    ]);
    for (const res of responses) {
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("strict-transport-security")).toBe("max-age=63072000; includeSubDomains; preload");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("never logs ciphertext, IVs or ids", async () => {
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" "))),
    );
    const id = await create({ ciphertext: "SECRET_CIPHERTEXT", iv: "SECRET_IV" });
    await read(id);
    await post('{"ciphertext":"SECRET_CIPHERTEXT","iv":"SECRET_IV",');
    await post({ ciphertext: "SECRET_CIPHERTEXT", iv: 5 });
    spies.forEach((s) => s.mockRestore());

    const logged = lines.join("\n");
    expect(logged).toContain("created secret");
    expect(logged).toContain("read secret");
    for (const value of ["SECRET_CIPHERTEXT", "SECRET_IV", id]) expect(logged).not.toContain(value);
  });
});
