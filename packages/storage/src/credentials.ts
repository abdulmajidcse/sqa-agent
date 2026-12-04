import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Secrets live only here. SQLite stores reference names, never values. */
export interface CredentialStore {
  get(ref: string): Promise<string | undefined>;
  set(ref: string, value: string): Promise<void>;
  delete(ref: string): Promise<void>;
  has(ref: string): Promise<boolean>;
  list(): Promise<string[]>;
}

export interface Cipher {
  encrypt(plain: string): Promise<Buffer>;
  decrypt(encrypted: Buffer): Promise<string>;
}

/**
 * OS-backed store: each value is encrypted by `cipher` (Electron safeStorage, i.e. Keychain/DPAPI/libsecret) and
 * written to a 0600 JSON file of base64 blobs.
 */
export class EncryptedFileCredentialStore implements CredentialStore {
  constructor(
    private readonly file: string,
    private readonly cipher: Cipher,
  ) {}

  private read(): Record<string, string> {
    if (!existsSync(this.file)) return {};
    return JSON.parse(readFileSync(this.file, "utf8")) as Record<string, string>;
  }

  private write(data: Record<string, string>): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  async get(ref: string) {
    const blob = this.read()[ref];
    return blob === undefined ? undefined : this.cipher.decrypt(Buffer.from(blob, "base64"));
  }
  async set(ref: string, value: string) {
    const data = this.read();
    data[ref] = (await this.cipher.encrypt(value)).toString("base64");
    this.write(data);
  }
  async delete(ref: string) {
    const data = this.read();
    delete data[ref];
    this.write(data);
  }
  async has(ref: string) {
    return ref in this.read();
  }
  async list() {
    return Object.keys(this.read());
  }
}

/** Development fallback: `SQA_SECRET_<REF>` env vars (ref upper-cased, non-alphanumerics → _), read-only. */
export class EnvCredentialStore implements CredentialStore {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}
  static varName(ref: string) {
    return `SQA_SECRET_${ref.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  }
  async get(ref: string) {
    return this.env[EnvCredentialStore.varName(ref)];
  }
  async set(): Promise<void> {
    throw new Error("environment credential store is read-only");
  }
  async delete(): Promise<void> {
    throw new Error("environment credential store is read-only");
  }
  async has(ref: string) {
    return EnvCredentialStore.varName(ref) in this.env;
  }
  async list() {
    return Object.keys(this.env)
      .filter((k) => k.startsWith("SQA_SECRET_"))
      .map((k) => k.slice("SQA_SECRET_".length).toLowerCase());
  }
}

export class MemoryCredentialStore implements CredentialStore {
  private readonly data = new Map<string, string>();
  async get(ref: string) {
    return this.data.get(ref);
  }
  async set(ref: string, value: string) {
    this.data.set(ref, value);
  }
  async delete(ref: string) {
    this.data.delete(ref);
  }
  async has(ref: string) {
    return this.data.has(ref);
  }
  async list() {
    return [...this.data.keys()];
  }
}

/** Primary first; reads fall back to the next store. Writes go to the primary only. */
export class LayeredCredentialStore implements CredentialStore {
  constructor(private readonly stores: CredentialStore[]) {}
  async get(ref: string) {
    for (const s of this.stores) {
      const v = await s.get(ref);
      if (v !== undefined) return v;
    }
    return undefined;
  }
  async set(ref: string, value: string) {
    await this.stores[0]!.set(ref, value);
  }
  async delete(ref: string) {
    await this.stores[0]!.delete(ref);
  }
  async has(ref: string) {
    for (const s of this.stores) if (await s.has(ref)) return true;
    return false;
  }
  async list() {
    return [...new Set((await Promise.all(this.stores.map((s) => s.list()))).flat())];
  }
}
