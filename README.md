# Cendre: burn after reading

Cendre is a zero-knowledge secret sharing service. You paste a secret, your browser encrypts it, and you get a one-time link. The first person to open the link reads the secret once, and then it's gone.

![Cendre UI Screenshot](cendre-ui.png)

The secret is encrypted in your browser with AES-256-GCM before anything leaves the page. The server only ever receives ciphertext and an IV. The decryption key lives in the URL fragment (`#key`), so it never reaches the server and never lands in a log. The first successful read deletes the stored secret, so a second read returns `404`. If nobody reads it, it's deleted when its TTL runs out.

Deleted doesn't mean unrecoverable straight away. Cloudflare keeps 30 days of recovery history for this kind of storage, and it can't be turned off. Someone who can deploy to the Cloudflare account could restore the ciphertext in that time, but decrypting it still takes the full link, because the key was never sent to the server.

## Running it

You need Node 22 or newer. No Cloudflare account is needed to run it locally.

```
make install   # install dependencies
make run       # build and serve everything at http://127.0.0.1:8787
make verify    # types, lint, unit tests and build
make test_e2e  # browser tests, with `make run` in another terminal
```

`frontend/` reads two optional build settings: `VITE_CENDRE_BASE_URL` (the base of generated links, by default the page's own address) and `VITE_DEFAULT_TTL_SECS` (by default 3600).

## Layout

Cendre is one Cloudflare Worker, configured in `wrangler.jsonc`.

The frontend (`frontend/`) is a React and Vite SPA with two routes: `/` creates a secret and `/s/:id` reveals one. It does the key generation, encryption, decryption, and link building. Its build is served as the Worker's static assets.

The API (`worker/`) is a small TypeScript Worker behind `/api/*`:

| Request | Result |
|---|---|
| `POST /api/secrets` with `ciphertext`, `iv` and `ttl_secs` (1 to 86400) | `{"id": "..."}` |
| `GET /api/secret/:id` | the secret, once, then `404` |

Each secret lives in its own Durable Object. Reading and deleting happen in one step inside that object, so two people opening a link at the same moment can't both get the secret. Expiry is checked on every read, and an alarm deletes secrets nobody opened. Requests are limited to 2 MB and about 60 a minute per visitor.

## Deploying your own

Run `npx wrangler login`, then `make deploy`. If you use your own domain, change or remove `routes` in `wrangler.jsonc`.

To check a deployment's behaviour from the outside: `npm run compare -- --base https://your-address`.
