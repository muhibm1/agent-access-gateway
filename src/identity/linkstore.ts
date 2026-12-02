import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { decodeKey, readSecretFile } from "../secretfile.js";
import { IdentityError } from "./types.js";

/** Where each person's refresh token is kept between requests. */
export interface LinkStore {
  /** Returns the person's refresh token, or undefined when they have not linked an account. */
  get(subject: string): Promise<string | undefined>;
  /** Stores a refresh token for the person, replacing any earlier one. */
  put(subject: string, refreshToken: string): Promise<void>;
  /** Removes the person's refresh token and says whether there was one. */
  delete(subject: string): Promise<boolean>;
}

/** Reads the 32 byte AES-256 key from a secret file named by path. The file must not be accessible to other users. */
export function loadLinkKey(path: string): Buffer {
  return decodeKey(readSecretFile(path, "link key file"), 32, "link key file");
}

interface Sealed { iv: string; tag: string; ct: string }
interface FileShape { v: 1; links: Record<string, Sealed> }

const AAD_PREFIX = "aag-link-v1:";

/**
 * Refresh tokens in one JSON file, each encrypted with AES-256-GCM under a key held in another file. The person's
 * id is bound into each entry as additional authenticated data, so an entry copied under another person's name
 * does not decrypt. Writes are atomic (a temporary file, then a rename) and the file is private to its owner.
 */
export class EncryptedFileLinkStore implements LinkStore {
  private queue: Promise<unknown> = Promise.resolve();

  /** The key must be 32 bytes. */
  constructor(private readonly path: string, private readonly key: Buffer) {
    if (key.length !== 32) throw new Error("The link key must be 32 bytes.");
  }

  /** Decrypts and returns the person's refresh token. */
  async get(subject: string): Promise<string | undefined> {
    return this.serial(async () => {
      const sealed = this.read().links[subject];
      return sealed ? this.open(subject, sealed) : undefined;
    });
  }

  /** Encrypts and stores the person's refresh token. */
  async put(subject: string, refreshToken: string): Promise<void> {
    await this.serial(async () => {
      const f = this.read();
      f.links[subject] = this.seal(subject, refreshToken);
      this.write(f);
    });
  }

  /** Removes the person's entry. */
  async delete(subject: string): Promise<boolean> {
    return this.serial(async () => {
      const f = this.read();
      if (!(subject in f.links)) return false;
      delete f.links[subject];
      this.write(f);
      return true;
    });
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private read(): FileShape {
    if (!existsSync(this.path)) return { v: 1, links: Object.create(null) as Record<string, Sealed> };
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as FileShape;
      if (parsed.v !== 1 || typeof parsed.links !== "object" || parsed.links === null) throw new Error("shape");
      return { v: 1, links: Object.assign(Object.create(null) as Record<string, Sealed>, parsed.links) };
    } catch {
      throw new IdentityError("store_unreadable", "The linked account store cannot be read.");
    }
  }

  private write(f: FileShape): void {
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: 1, links: { ...f.links } }), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  private seal(subject: string, plain: string): Sealed {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(AAD_PREFIX + subject));
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") };
  }

  private open(subject: string, s: Sealed): string {
    try {
      const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(s.iv, "base64"));
      d.setAAD(Buffer.from(AAD_PREFIX + subject));
      d.setAuthTag(Buffer.from(s.tag, "base64"));
      return Buffer.concat([d.update(Buffer.from(s.ct, "base64")), d.final()]).toString("utf8");
    } catch {
      throw new IdentityError("store_unreadable", "A linked account entry cannot be decrypted.");
    }
  }
}
