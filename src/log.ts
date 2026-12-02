export type LogSink = (line: string) => void;

const JWT_LIKE = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const SECRET_KEY = /token|authorization|secret|password|credential|bearer/i;

/** Strips anything that looks like a token from a string. */
export function scrub(text: string): string {
  return text.replace(JWT_LIKE, "[redacted]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
}

/** Describes an error without ever echoing request content: its class name and a scrubbed, shortened message. */
export function describeError(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${scrub(e.message).slice(0, 200)}`;
  return "non-error thrown";
}

/** A tiny structured logger. Values under secret-looking keys, and anything that looks like a token, are replaced. */
export class Logger {
  constructor(private readonly sink: LogSink = (l) => { process.stderr.write(`${l}\n`); }) {}

  /** Logs an informational event. */
  info(event: string, fields: Record<string, unknown> = {}): void {
    this.emit("info", event, fields);
  }

  /** Logs an error event. */
  error(event: string, fields: Record<string, unknown> = {}): void {
    this.emit("error", event, fields);
  }

  private emit(level: string, event: string, fields: Record<string, unknown>): void {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      clean[k] = SECRET_KEY.test(k) ? "[redacted]" : typeof v === "string" ? scrub(v) : v;
    }
    this.sink(JSON.stringify({ level, event, ...clean }));
  }
}
