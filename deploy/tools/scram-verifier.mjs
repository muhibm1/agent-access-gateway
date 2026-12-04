// Turns a database password into a SCRAM-SHA-256 verifier, the form Postgres stores, so that
// `ALTER ROLE ... PASSWORD '<verifier>'` sets the password without ever sending it to the server. A statement that
// carries the password in clear can end up in the server's log (log_statement, a failed statement's error line)
// and in pg_stat_activity; a verifier cannot be used to log in.
//
//   node deploy/tools/scram-verifier.mjs < password-file          (from the repository)
//   node /app/tools/scram-verifier.mjs < password-file            (inside the gateway image)
//
// Reads the password from standard input, never from the command line, and drops one trailing newline, as the
// gateway does when it reads GATEWAY_DATABASE_PASSWORD_FILE. Prints only the verifier. Postgres normalises a
// password with SASLprep before hashing it; this tool takes printable ASCII only, where that changes nothing, and
// refuses anything else rather than make a verifier the server would not match.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Postgres's own iteration count (scram_iterations, default 4096). */
export const ITERATIONS = 4096;

/** Builds the SCRAM-SHA-256 verifier for a password: SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>. */
export function scramVerifier(password, salt = randomBytes(16), iterations = ITERATIONS) {
  if (typeof password !== "string" || password.length === 0) throw new Error("The password is empty.");
  if (!/^[\x20-\x7e]+$/.test(password)) throw new Error("The password must be printable ASCII.");
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** Reads all of standard input as text. */
async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const password = (await readStdin()).replace(/\r?\n$/, "");
    process.stdout.write(`${scramVerifier(password)}\n`);
  } catch (e) {
    process.stderr.write(`scram-verifier: ${e.message}\n`);
    process.exit(2);
  }
}
