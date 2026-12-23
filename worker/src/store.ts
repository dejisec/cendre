import { DurableObject } from "cloudflare:workers";

export interface StoredSecret {
  ciphertext: string;
  iv: string;
  ttlSecs: number;
  expiresAt: number;
}

const KEY = "secret";

/**
 * Holds exactly one secret. The object's name is the secret's id.
 *
 * Nothing is written until `put`, so looking up an id that was never created
 * leaves no storage behind.
 */
export class SecretStore extends DurableObject<Env> {
  async put(ciphertext: string, iv: string, ttlSecs: number): Promise<void> {
    if (this.ctx.storage.kv.get(KEY) !== undefined) throw new Error("secret id already in use");
    const expiresAt = Date.now() + ttlSecs * 1000;
    this.ctx.storage.kv.put<StoredSecret>(KEY, { ciphertext, iv, ttlSecs, expiresAt });
    await this.ctx.storage.setAlarm(expiresAt);
  }

  /** Return the secret and destroy it. Every later call returns null. */
  async take(): Promise<Omit<StoredSecret, "expiresAt"> | null> {
    // These two calls are synchronous, so no other request can run between
    // them and two readers can never both get the secret.
    const secret = this.ctx.storage.kv.get<StoredSecret>(KEY);
    if (secret === undefined) return null;
    this.ctx.storage.kv.delete(KEY);

    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();

    if (Date.now() >= secret.expiresAt) return null;
    return { ciphertext: secret.ciphertext, iv: secret.iv, ttlSecs: secret.ttlSecs };
  }

  /** Runs at the expiry time if nobody read the secret. */
  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
