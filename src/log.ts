import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const CONTENT_KEYS = /^(?:brief|task|prompt|message|text|content)$/i;
const CREDENTIAL_KEYS = /^(?:api[_-]?key|key|.*token|.*secret|password|authorization)$/i;
const DIGEST_KEYS = /^(?:sha256|briefSha256|taskSha256)$/i;

export function textDigest(value: string): { length: number; sha256: string } {
  return {
    length: value.length,
    sha256: createHash("sha256").update(value).digest("hex"),
  };
}

export function redact(value: string, env: Record<string, string | undefined> = process.env): string {
  let result = value
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/\b[a-fA-F0-9]{32,}\b/g, "[REDACTED]")
    .replace(/\b(?=[A-Za-z0-9+/_=-]{32,}\b)(?=.*[A-Z])(?=.*[a-z])(?=.*\d)[A-Za-z0-9+/_=-]{32,}\b/g, "[REDACTED]");
  const secrets = Object.entries(env)
    .filter(([name, secret]) => /_(?:KEY|TOKEN|SECRET)$/i.test(name) && Boolean(secret))
    .map(([, secret]) => secret as string)
    .sort((left, right) => right.length - left.length);
  for (const secret of secrets) {
    result = result.split(secret).join("[REDACTED]");
  }
  return result;
}

function safeLogValue(value: unknown, key: string, env: Record<string, string | undefined>): unknown {
  if (typeof value === "string") {
    if (CREDENTIAL_KEYS.test(key)) return "[REDACTED]";
    if (CONTENT_KEYS.test(key)) return { ...textDigest(value) };
    if (DIGEST_KEYS.test(key) && /^[a-f0-9]{64}$/i.test(value)) return value;
    return redact(value, env);
  }
  if (Array.isArray(value)) return value.map((item) => safeLogValue(item, key, env));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([childKey, child]) => (
      [childKey, safeLogValue(child, childKey, env)]
    )));
  }
  return value;
}

export function appendLog(
  logsDir: string,
  record: Record<string, unknown>,
  now = new Date(),
  env: Record<string, string | undefined> = process.env,
): string {
  mkdirSync(logsDir, { recursive: true });
  const date = now.toISOString().slice(0, 10);
  const logPath = path.join(logsDir, `fusion-${date}.log`);
  const safe = safeLogValue({ at: now.toISOString(), ...record }, "", env);
  appendFileSync(logPath, `${JSON.stringify(safe)}\n`, { encoding: "utf8", mode: 0o600 });
  return logPath;
}
