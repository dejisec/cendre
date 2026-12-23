import { exports } from "cloudflare:workers";

let visitor = 0;

/** A fresh visitor address, so tests never share a rate limit. */
export const newVisitor = () => `198.51.100.${++visitor}`;

export function call(path: string, init: RequestInit = {}, ip = newVisitor()): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", ip);
  return exports.default.fetch(new Request(`https://cendre.test${path}`, { ...init, headers }));
}

export function post(body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) {
  return call("/api/secrets", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

export async function create(overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await post({ ciphertext: "ciphertext-value", iv: "iv-value", ttl_secs: 60, ...overrides });
  if (res.status !== 200) throw new Error(`create failed: ${res.status}`);
  return ((await res.json()) as { id: string }).id;
}

export const read = (id: string) => call(`/api/secret/${id}`);
