import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

function collectStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(collectStrings);
}

export function recordMentionsPath(record: unknown, target: string): boolean {
  const candidates = [target, path.resolve(target)];
  if (existsSync(target)) {
    try {
      candidates.push(realpathSync.native(target));
    } catch {}
  }
  const normalize = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const strings = collectStrings(record);
  return strings.some((value) => candidates.some((candidate) => normalize(value).includes(normalize(candidate))));
}
