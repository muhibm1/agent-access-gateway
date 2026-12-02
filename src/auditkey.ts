import { readFileSync } from "node:fs";

/** Raised when no usable audit key is configured. The message never contains key material. */
export class AuditKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditKeyError";
  }
}

const MIN_KEY_BYTES = 32;

/** Decodes a key written as hex or base64 text and refuses anything shorter than 32 bytes. */
export function parseAuditKey(text: string): Buffer {
  const t = text.trim();
  const bytes = /^[0-9a-fA-F]+$/.test(t) && t.length % 2 === 0 ? Buffer.from(t, "hex") : Buffer.from(t, "base64");
  if (bytes.length < MIN_KEY_BYTES) throw new AuditKeyError(`The audit key must be at least ${MIN_KEY_BYTES} bytes, written as hex or base64.`);
  return bytes;
}

/** Reads the audit key from the file named by GATEWAY_AUDIT_KEY_FILE, or else from GATEWAY_AUDIT_KEY, and throws when neither is set. */
export function loadAuditKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const file = env.GATEWAY_AUDIT_KEY_FILE;
  if (file) {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { throw new AuditKeyError("The audit key file could not be read."); }
    return parseAuditKey(text);
  }
  const inline = env.GATEWAY_AUDIT_KEY;
  if (inline) return parseAuditKey(inline);
  throw new AuditKeyError("No audit key is configured. Set GATEWAY_AUDIT_KEY_FILE to a file holding a key of at least 32 bytes.");
}
