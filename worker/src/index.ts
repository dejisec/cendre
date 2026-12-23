import { SecretStore } from "./store";

export { SecretStore };

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TTL_SECS = 24 * 60 * 60;
const U32_MAX = 0xffff_ffff;

// 16 random bytes as unpadded base64url. The last character carries only two
// bits, so it can only be one of these four.
const ID_PATTERN = /^[A-Za-z0-9_-]{21}[AQgw]$/;

const API_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Cache-Control": "no-store",
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: API_HEADERS });
const error = (status: number, message: string) => json({ error: message }, status);
const text = (status: number, message: string) => new Response(message, { status, headers: API_HEADERS });
const empty = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers: { ...API_HEADERS, ...headers } });

export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** One key per visitor. An IPv6 visitor controls a whole /64, so use its prefix. */
export function visitorKey(ip: string | null): string {
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(gap).fill("0"), ...right];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

/** Read the body, or return null as soon as it passes the size limit. Throws on invalid UTF-8. */
async function readBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  if (!request.body) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0;
  let out = "";
  for await (const chunk of request.body as ReadableStream<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    out += decoder.decode(chunk, { stream: true });
  }
  return out + decoder.decode();
}

function isJson(contentType: string | null): boolean {
  const type = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return type === "application/json" || /^application\/[^/]+\+json$/.test(type);
}

interface CreateRequest {
  ciphertext: string;
  iv: string;
  ttl_secs: number;
}

function isCreateRequest(value: unknown): value is CreateRequest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.ciphertext === "string" &&
    typeof v.iv === "string" &&
    Number.isInteger(v.ttl_secs) &&
    (v.ttl_secs as number) >= 0 &&
    (v.ttl_secs as number) <= U32_MAX
  );
}

async function createSecret(request: Request, env: Env): Promise<Response> {
  if (!isJson(request.headers.get("content-type"))) {
    return text(415, "Expected request with `Content-Type: application/json`");
  }
  let payload: unknown;
  try {
    const body = await readBody(request);
    if (body === null) return text(413, "Failed to buffer the request body: length limit exceeded");
    payload = JSON.parse(body);
  } catch {
    return text(400, "Failed to parse the request body as JSON");
  }
  if (!isCreateRequest(payload)) {
    return text(
      422,
      "Failed to deserialize the JSON body into the target type: expected string `ciphertext`, string `iv` and integer `ttl_secs`",
    );
  }

  const { ciphertext, iv, ttl_secs } = payload;
  if (!ciphertext.trim() || !iv.trim()) return error(400, "ciphertext and iv must be non-empty strings");
  if (ttl_secs === 0 || ttl_secs > MAX_TTL_SECS) return error(400, "ttl_secs must be between 1 and 86400 seconds");

  const id = newId();
  await env.SECRETS.getByName(id).put(ciphertext, iv, ttl_secs);
  console.log(JSON.stringify({ event: "created secret", ttl_secs }));
  return json({ id });
}

async function readSecret(id: string, env: Env): Promise<Response> {
  const secret = ID_PATTERN.test(id) ? await env.SECRETS.getByName(id).take() : null;
  if (!secret) return error(404, "secret not found");
  console.log(JSON.stringify({ event: "read secret" }));
  return json({ id, ciphertext: secret.ciphertext, iv: secret.iv, ttl_secs: secret.ttlSecs });
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    const readMatch = /^\/api\/secret\/([^/]+)$/.exec(pathname);
    if (pathname !== "/api/secrets" && !readMatch) return empty(404);

    try {
      const { success } = await env.RATE_LIMITER.limit({
        key: visitorKey(request.headers.get("cf-connecting-ip")),
      });
      if (!success) return error(429, "too many requests");

      if (readMatch) {
        // HEAD is refused on purpose: it would destroy the secret and return nothing.
        return request.method === "GET" ? await readSecret(readMatch[1]!, env) : empty(405, { Allow: "GET" });
      }
      return request.method === "POST" ? await createSecret(request, env) : empty(405, { Allow: "POST" });
    } catch (err) {
      // Log the kind of failure only; a message could quote request data.
      console.error(JSON.stringify({ event: "request failed", name: err instanceof Error ? err.name : "unknown" }));
      return error(500, "internal storage error");
    }
  },
} satisfies ExportedHandler<Env>;
