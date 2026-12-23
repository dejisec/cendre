// Check that a deployment behaves like the original Rust backend.
//
//   npm run compare -- --base https://cendre.dejisec.com
//
// The expected values were recorded from the live Rust and nginx stack before
// the move to Workers. Makes about 20 API requests, under the 60 a minute limit.
import assert from "node:assert/strict";

const i = process.argv.indexOf("--base");
const base = i === -1 ? undefined : process.argv[i + 1]?.replace(/\/$/, "");
if (!base) {
  console.error("usage: compare.mjs --base <url>");
  process.exit(2);
}

const JSON_TYPE = { "content-type": "application/json" };
const good = { ciphertext: "c", iv: "i", ttl_secs: 60 };
const post = (body, headers = JSON_TYPE) =>
  fetch(`${base}/api/secrets`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
const type = (res) => (res.headers.get("content-type") ?? "").split(";")[0];

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name}: ${err.message}`);
  }
}

function apiHeaders(res) {
  const has = (h, v) => assert.ok((res.headers.get(h) ?? "").includes(v), `${h} is "${res.headers.get(h)}"`);
  has("x-content-type-options", "nosniff");
  has("x-frame-options", "DENY");
  has("referrer-policy", "no-referrer");
  has("strict-transport-security", "max-age=63072000; includeSubDomains; preload");
}

async function expectJson(res, status, body) {
  assert.equal(res.status, status);
  assert.equal(type(res), "application/json");
  assert.deepEqual(await res.json(), body);
  apiHeaders(res);
}

await check("create, read once, then 404", async () => {
  const created = await post({ ciphertext: "c1", iv: "i1", ttl_secs: 60 });
  assert.equal(created.status, 200);
  apiHeaders(created);
  const { id } = await created.json();
  assert.match(id, /^[A-Za-z0-9_-]{22}$/);
  await expectJson(await fetch(`${base}/api/secret/${id}`), 200, { id, ciphertext: "c1", iv: "i1", ttl_secs: 60 });
  await expectJson(await fetch(`${base}/api/secret/${id}`), 404, { error: "secret not found" });
});

await check("5 simultaneous readers, exactly one gets it", async () => {
  const { id } = await (await post(good)).json();
  const statuses = await Promise.all(Array.from({ length: 5 }, async () => (await fetch(`${base}/api/secret/${id}`)).status));
  assert.deepEqual(statuses.sort(), [200, 404, 404, 404, 404]);
});

await check("a secret expires", async () => {
  const { id } = await (await post({ ...good, ttl_secs: 1 })).json();
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal((await fetch(`${base}/api/secret/${id}`)).status, 404);
});

await check("malformed id is 404", async () =>
  expectJson(await fetch(`${base}/api/secret/short`), 404, { error: "secret not found" }));

const nonEmpty = { error: "ciphertext and iv must be non-empty strings" };
const ttlRange = { error: "ttl_secs must be between 1 and 86400 seconds" };
await check("empty ciphertext is 400", async () => expectJson(await post({ ...good, ciphertext: " " }), 400, nonEmpty));
await check("ttl 0 is 400", async () => expectJson(await post({ ...good, ttl_secs: 0 }), 400, ttlRange));
await check("ttl 86401 is 400", async () => expectJson(await post({ ...good, ttl_secs: 86401 }), 400, ttlRange));

for (const [name, body, headers, status, start] of [
  ["negative ttl", { ...good, ttl_secs: -1 }, JSON_TYPE, 422, "Failed to deserialize the JSON body into the target type"],
  ["fractional ttl", { ...good, ttl_secs: 1.5 }, JSON_TYPE, 422, "Failed to deserialize the JSON body into the target type"],
  ["missing iv", { ciphertext: "c", ttl_secs: 60 }, JSON_TYPE, 422, "Failed to deserialize the JSON body into the target type"],
  ["invalid JSON", "{nope", JSON_TYPE, 400, "Failed to parse the request body as JSON"],
  ["wrong content type", good, { "content-type": "text/plain" }, 415, "Expected request with `Content-Type: application/json`"],
]) {
  await check(`${name} is ${status}`, async () => {
    const res = await post(body, headers);
    assert.equal(res.status, status);
    assert.equal(type(res), "text/plain");
    assert.ok((await res.text()).startsWith(start));
  });
}

await check("wrong method is 405, unknown API path is 404", async () => {
  const wrong = await fetch(`${base}/api/secrets`);
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get("allow"), "POST");
  const unknown = await fetch(`${base}/api/nope`);
  assert.equal(unknown.status, 404);
  assert.equal(await unknown.text(), "");
});

await check("app pages return the single-page app with security headers", async () => {
  for (const path of ["/", "/s/some-id", "/nope"]) {
    const res = await fetch(base + path, { headers: { accept: "text/html" } });
    assert.equal(res.status, 200, path);
    assert.equal(type(res), "text/html", path);
    assert.match(await res.text(), /<div id="root">/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains; preload");
  }
});

await check("the page's script and stylesheet load", async () => {
  const html = await (await fetch(`${base}/`)).text();
  const assets = [...html.matchAll(/"(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  assert.equal(assets.length, 2);
  for (const asset of assets) {
    const res = await fetch(base + asset);
    assert.equal(res.status, 200, asset);
    assert.match(type(res), asset.endsWith(".js") ? /javascript/ : /css/);
  }
});

console.log(failures ? `\n${failures} failed on ${base}` : `\nall match on ${base}`);
process.exit(failures ? 1 : 0);
