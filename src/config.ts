import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

export type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRef {
  provider: string;
  id: string;
  effort: Effort;
}

export interface SoloFavorite {
  key: string;
  label: string;
  kind: "solo";
  model: ModelRef;
}

export interface FusionFavorite {
  key: string;
  label: string;
  kind: "fusion";
  lead: ModelRef;
  sidekick: ModelRef;
}

export type Favorite = SoloFavorite | FusionFavorite;

export interface RoleConfig {
  enabled: boolean;
  model: ModelRef | null;
  tools: string[];
  writable: boolean;
}

export type ActiveConfig =
  | { mode: "solo"; model: ModelRef }
  | { mode: "fusion"; lead: ModelRef; sidekick: ModelRef }
  | null;

export interface FusionConfig {
  version: 3;
  active: ActiveConfig;
  favorites: Favorite[];
  lastFusion: { lead: ModelRef; sidekick: ModelRef } | null;
  lastSolo: ModelRef | null;
  onboarded: boolean;
  shortcuts: { toggleMode: string; swapRoles: string };
  leadTools: "full" | "read-only";
  handoffTimeoutSec: number;
  subagents: {
    maxConcurrent: number;
    roles: Record<string, RoleConfig>;
  };
}

export interface ConfigLoadResult {
  config: FusionConfig;
  warning?: string;
  backupPath?: string;
}

const EFFORTS: readonly Effort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const SAFE_ROLE_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "powershell", "edit", "write"]);
const DANGEROUS_READ_ONLY_TOOLS = new Set(["edit", "write", "bash", "powershell"]);

export function defaultConfig(): FusionConfig {
  return {
    version: 3,
    active: null,
    favorites: [],
    lastFusion: null,
    lastSolo: null,
    onboarded: false,
    shortcuts: { toggleMode: "alt+f", swapRoles: "alt+s" },
    leadTools: "full",
    handoffTimeoutSec: 1800,
    subagents: {
      maxConcurrent: 5,
      roles: {
        explorer: { enabled: true, model: null, tools: ["read", "grep", "find", "ls"], writable: false },
        tester: { enabled: true, model: null, tools: ["read", "grep", "find", "ls", "bash"], writable: false },
        reviewer: { enabled: true, model: null, tools: ["read", "grep", "find", "ls"], writable: false },
      },
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEffort(value: unknown): value is Effort {
  return typeof value === "string" && EFFORTS.includes(value as Effort);
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function safePresetKeyPath(pathParts: string[]): boolean {
  return pathParts.length === 3
    && (pathParts[0] === "soloPresets" || pathParts[0] === "pairPresets" || pathParts[0] === "favorites")
    && pathParts[2] === "key";
}

function isCredentialProperty(key: string): boolean {
  return /^(?:api[_-]?key|key|.*token|.*secret|password|authorization)$/i.test(key);
}

export function stripCredentialProperties(value: unknown): { value: unknown; stripped: boolean } {
  let stripped = false;

  function walk(item: unknown, parts: string[]): unknown {
    if (Array.isArray(item)) return item.map((child, index) => walk(child, [...parts, String(index)]));
    if (!isRecord(item)) return item;
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(item)) {
      if (isCredentialProperty(key) && !(key === "key" && safePresetKeyPath([...parts, key]))) {
        stripped = true;
        continue;
      }
      result[key] = walk(child, [...parts, key]);
    }
    return result;
  }

  return { value: walk(value, []), stripped };
}

function parseModelRef(value: unknown, fallback?: ModelRef): ModelRef | undefined {
  if (!isRecord(value)) return fallback ? { ...fallback } : undefined;
  const provider = text(value.provider, fallback?.provider ?? "");
  const id = text(value.id, fallback?.id ?? "");
  if (!provider || !id) return fallback ? { ...fallback } : undefined;
  return {
    provider,
    id,
    effort: isEffort(value.effort) ? value.effort : fallback?.effort ?? "medium",
  };
}

function parseFavorite(value: unknown): Favorite | undefined {
  if (!isRecord(value)) return undefined;
  const key = text(value.key, "");
  const label = text(value.label, "");
  if (!key || !label) return undefined;
  if (value.kind === "solo") {
    const model = parseModelRef(value.model);
    return model ? { key, label, kind: "solo", model } : undefined;
  }
  if (value.kind === "fusion") {
    const lead = parseModelRef(value.lead);
    const sidekick = parseModelRef(value.sidekick);
    return lead && sidekick ? { key, label, kind: "fusion", lead, sidekick } : undefined;
  }
  return undefined;
}

function parseRole(name: string, value: unknown, fallback: RoleConfig): RoleConfig | undefined {
  if (!isRecord(value)) return undefined;
  const writable = typeof value.writable === "boolean" ? value.writable : fallback.writable;
  const suppliedTools = Array.isArray(value.tools) ? value.tools : fallback.tools;
  let tools = [...new Set(suppliedTools.filter((entry): entry is string => (
    typeof entry === "string" && SAFE_ROLE_TOOLS.has(entry)
  )))];
  if (!writable) {
    tools = tools.filter((tool) => {
      if (tool === "edit" || tool === "write") return false;
      return name === "tester" || !DANGEROUS_READ_ONLY_TOOLS.has(tool);
    });
  }
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : fallback.enabled,
    model: value.model === null ? null : value.model === undefined ? fallback.model : parseModelRef(value.model) ?? null,
    tools,
    writable,
  };
}

function parseActive(value: unknown): ActiveConfig {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return null;
  if (value.mode === "solo") {
    const model = parseModelRef(value.model);
    return model ? { mode: "solo", model } : null;
  }
  if (value.mode === "fusion") {
    const lead = parseModelRef(value.lead);
    const sidekick = parseModelRef(value.sidekick);
    return lead && sidekick ? { mode: "fusion", lead, sidekick } : null;
  }
  return null;
}

function migrateLegacyFavorites(raw: Record<string, unknown>): Favorite[] {
  const savedKeys = new Set(
    Array.isArray(raw.favorites)
      ? raw.favorites.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const favorites: Favorite[] = [];
  const seen = new Set<string>();
  const add = (favorite: Favorite | undefined) => {
    if (!favorite || !savedKeys.has(favorite.key) || seen.has(favorite.key)) return;
    favorites.push(favorite);
    seen.add(favorite.key);
  };
  if (Array.isArray(raw.soloPresets)) {
    for (const preset of raw.soloPresets) {
      if (!isRecord(preset)) continue;
      const model = parseModelRef(preset.model);
      add(model ? {
        key: text(preset.key, ""),
        label: text(preset.label, text(preset.key, "")),
        kind: "solo",
        model,
      } : undefined);
    }
  }
  if (Array.isArray(raw.pairPresets)) {
    for (const preset of raw.pairPresets) {
      if (!isRecord(preset)) continue;
      const lead = parseModelRef(preset.lead);
      const sidekick = parseModelRef(preset.sidekick);
      add(lead && sidekick ? {
        key: text(preset.key, ""),
        label: text(preset.label, text(preset.key, "")),
        kind: "fusion",
        lead,
        sidekick,
      } : undefined);
    }
  }
  return favorites;
}

export function validateConfig(input: unknown): FusionConfig {
  const clean = stripCredentialProperties(input).value;
  const raw = isRecord(clean) ? clean : {};
  const defaults = defaultConfig();
  const legacy = raw.version !== 3;
  const active = parseActive(raw.active);
  const favorites = legacy
    ? migrateLegacyFavorites(raw)
    : Array.isArray(raw.favorites)
      ? [...new Map(raw.favorites.map(parseFavorite).filter((item): item is Favorite => Boolean(item)).map((item) => [item.key, item])).values()]
      : [];
  const roles: Record<string, RoleConfig> = { ...defaults.subagents.roles };

  if (isRecord(raw.subagents) && isRecord(raw.subagents.roles)) {
    for (const [name, candidate] of Object.entries(raw.subagents.roles)) {
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) continue;
      const prior = roles[name] ?? { enabled: false, model: null, tools: ["read", "grep", "find", "ls"], writable: false };
      const parsed = parseRole(name, candidate, prior);
      if (parsed) roles[name] = parsed;
    }
  }

  const numericLimit = isRecord(raw.subagents) ? Number(raw.subagents.maxConcurrent) : Number.NaN;
  const maxConcurrent = Number.isFinite(numericLimit)
    ? Math.max(1, Math.min(16, Math.trunc(numericLimit)))
    : defaults.subagents.maxConcurrent;
  const timeout = Number(raw.handoffTimeoutSec);
  const rawLastFusion = isRecord(raw.lastFusion) ? {
    lead: parseModelRef(raw.lastFusion.lead),
    sidekick: parseModelRef(raw.lastFusion.sidekick),
  } : undefined;
  const lastFusion = rawLastFusion?.lead && rawLastFusion.sidekick
    ? { lead: rawLastFusion.lead, sidekick: rawLastFusion.sidekick }
    : !legacy && active?.mode === "fusion"
      ? { lead: { ...active.lead }, sidekick: { ...active.sidekick } }
      : legacy && active?.mode === "fusion"
        ? { lead: { ...active.lead }, sidekick: { ...active.sidekick } }
        : null;

  return {
    version: 3,
    active,
    favorites,
    lastFusion,
    lastSolo: parseModelRef(raw.lastSolo) ?? (active?.mode === "solo" ? { ...active.model } : null),
    onboarded: typeof raw.onboarded === "boolean" && !legacy
      ? raw.onboarded
      : raw.active !== undefined && raw.active !== null,
    shortcuts: {
      toggleMode: text(isRecord(raw.shortcuts) ? raw.shortcuts.toggleMode : undefined, defaults.shortcuts.toggleMode),
      swapRoles: text(isRecord(raw.shortcuts) ? raw.shortcuts.swapRoles : undefined, defaults.shortcuts.swapRoles),
    },
    leadTools: raw.leadTools === "read-only" ? "read-only" : "full",
    handoffTimeoutSec: Number.isFinite(timeout) && timeout > 0 ? Math.trunc(timeout) : defaults.handoffTimeoutSec,
    subagents: { maxConcurrent, roles },
  };
}

export function toggleRoleTool(name: string, role: RoleConfig, tool: string, enabled: boolean): RoleConfig {
  if (!SAFE_ROLE_TOOLS.has(tool)) return { ...role, tools: [...role.tools] };
  const tools = new Set(role.tools);
  if (enabled) tools.add(tool);
  else tools.delete(tool);
  let writable = role.writable;
  if (enabled && (tool === "edit" || tool === "write" || ((tool === "bash" || tool === "powershell") && (name === "explorer" || name === "reviewer")))) {
    writable = true;
  } else if (
    !tools.has("edit")
    && !tools.has("write")
    && !((name === "explorer" || name === "reviewer") && (tools.has("bash") || tools.has("powershell")))
  ) {
    writable = false;
  }
  return { ...role, tools: [...tools], writable };
}

export function loadConfig(configPath: string, now = Date.now()): ConfigLoadResult {
  if (!existsSync(configPath)) return { config: defaultConfig() };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
  } catch (error) {
    const backupPath = `${configPath}.bak-${now}`;
    try {
      copyFileSync(configPath, backupPath);
      return {
        config: defaultConfig(),
        backupPath,
        warning: `pi-fusion settings were invalid and have been backed up to ${backupPath}; defaults are active.`,
      };
    } catch {
      const reason = error instanceof Error ? error.message : "unknown parse error";
      return {
        config: defaultConfig(),
        warning: `pi-fusion settings were invalid (${reason}); defaults are active and the backup could not be created.`,
      };
    }
  }

  const cleaned = stripCredentialProperties(raw);
  const config = validateConfig(cleaned.value);
  return cleaned.stripped
    ? { config, warning: "Credential-like fields were removed from pi-fusion settings." }
    : { config };
}

export function saveConfig(configPath: string, config: FusionConfig): void {
  mkdirSync(path.dirname(configPath), { recursive: true });
  const normalized = validateConfig(config);
  const temporaryPath = `${configPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(temporaryPath, configPath);
  } finally {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
  }
}
