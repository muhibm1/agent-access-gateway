import { readFileSync, statSync } from "node:fs";

/** Raised when a setting or a secret file is missing or unsafe. Messages never contain secret values. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Reads a secret from a file. The file must exist, be a regular file, hold something, and not be accessible to
 * "other" users (any permission bit in the world class refuses it). Group access is allowed, because mounted
 * secrets are often group readable. The text is returned without its trailing newline. The error names the
 * setting and never the content.
 */
export function readSecretFile(path: string, setting: string): string {
  let st;
  try {
    st = statSync(path);
  } catch {
    throw new ConfigError(`${setting}: the secret file ${path} does not exist or cannot be read.`);
  }
  if (!st.isFile()) throw new ConfigError(`${setting}: ${path} is not a regular file.`);
  if ((st.mode & 0o007) !== 0) {
    throw new ConfigError(`${setting}: the secret file ${path} is accessible to other users (mode ${(st.mode & 0o777).toString(8)}). Remove the world permissions, for example chmod o-rwx.`);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ConfigError(`${setting}: the secret file ${path} cannot be read.`);
  }
  const value = text.replace(/\r?\n$/, "");
  if (value.trim().length === 0) throw new ConfigError(`${setting}: the secret file ${path} is empty.`);
  return value;
}

/** Decodes a key written as 64 hex characters or as base64, and requires exactly the given number of bytes. */
export function decodeKey(text: string, bytes: number, setting: string): Buffer {
  const t = text.trim();
  const key = /^[0-9a-fA-F]+$/.test(t) && t.length % 2 === 0 ? Buffer.from(t, "hex") : Buffer.from(t, "base64");
  if (key.length !== bytes) throw new ConfigError(`${setting}: the key must be exactly ${bytes} bytes, written as hex or base64.`);
  return key;
}
