import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface FusionPaths {
  root: string;
  config: string;
  sessions: string;
  logs: string;
  locks: string;
}

export interface PathApi {
  sep: string;
  resolve(...paths: string[]): string;
  join(...paths: string[]): string;
  basename(path: string): string;
}

function flagAgentDir(argv: string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--agent-dir") return argv[index + 1];
    if (value.startsWith("--agent-dir=")) return value.slice("--agent-dir=".length);
  }
  return undefined;
}

function expandHome(value: string, home: string, pathApi: PathApi): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return pathApi.resolve(home, value.slice(2));
  }
  return value;
}

export function resolveAgentDir(
  argv: string[],
  env: Record<string, string | undefined>,
  home: string,
  pathApi: PathApi = path,
): string {
  const requested = flagAgentDir(argv) || env.PI_CODING_AGENT_DIR || pathApi.join(home, ".pi", "agent");
  return pathApi.resolve(expandHome(requested, home, pathApi));
}

export function fusionPaths(agentDir: string, pathApi: PathApi = path): FusionPaths {
  const root = pathApi.join(agentDir, "fusion");
  return {
    root,
    config: pathApi.join(root, "config.json"),
    sessions: pathApi.join(root, "sessions"),
    logs: pathApi.join(root, "logs"),
    locks: pathApi.join(root, "locks"),
  };
}

export function loadedEntryPath(metaUrl = import.meta.url, fallbackFilename?: string): string {
  try {
    return path.resolve(fileURLToPath(new URL("../index.ts", metaUrl)));
  } catch {
    const filename = fallbackFilename ?? (typeof __filename === "string" ? __filename : undefined);
    if (!filename) throw new Error("Cannot resolve the loaded pi-fusion entry path");
    return path.resolve(path.dirname(filename), "../index.ts");
  }
}

export function sanitizePathSegment(value: string): string {
  const cleaned = value.normalize("NFKC").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "agent";
}

export function projectKey(cwd: string): string {
  const realCwd = realpathSync.native(cwd);
  const digest = createHash("sha256").update(realCwd).digest("hex").slice(0, 16);
  return `${sanitizePathSegment(path.basename(realCwd))}-${digest}`;
}
