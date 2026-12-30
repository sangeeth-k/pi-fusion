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

export interface SoloPreset {
  key: string;
  label: string;
  model: ModelRef;
}

export interface PairPreset {
  key: string;
  label: string;
  lead: ModelRef;
  sidekick: ModelRef;
}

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
  version: 2;
  active: ActiveConfig;
  soloPresets: SoloPreset[];
  pairPresets: PairPreset[];
  favorites: string[];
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

function model(provider: string, id: string, effort: Effort): ModelRef {
  return { provider, id, effort };
}

export function defaultConfig(): FusionConfig {
  const astra = model("openai", "gpt-6.3-astra", "high");
  const sol = model("openai", "gpt-6.2-sol", "medium");
  const tokenPass = model("vercel-ai-gateway", "deepseek/deepseek-v4.1-flash", "high");
  const baseten = model("baseten", "deepseek-ai/DeepSeek-V4.1-Flash-1214", "high");
  const pairs: PairPreset[] = [
    { key: "astra+sol", label: "Astra + Sol", lead: astra, sidekick: sol },
    { key: "astra+deepseek-tokenpass", label: "Astra + DeepSeek · Token Pass", lead: astra, sidekick: tokenPass },
    { key: "astra+deepseek-baseten", label: "Astra + DeepSeek · Baseten", lead: astra, sidekick: baseten },
    { key: "sol+deepseek-tokenpass", label: "Sol + DeepSeek · Token Pass", lead: sol, sidekick: tokenPass },
    { key: "sol+deepseek-baseten", label: "Sol + DeepSeek · Baseten", lead: sol, sidekick: baseten },
  ];

  return {
    version: 2,
    active: null,
    soloPresets: [
      { key: "astra", label: "GPT-6.3 Astra", model: astra },
      { key: "sol", label: "GPT-6.2 Sol", model: sol },
      { key: "deepseek-tokenpass", label: "DeepSeek V4.1 Flash · Token Pass", model: tokenPass },
      { key: "deepseek-baseten", label: "DeepSeek V4.1 Flash · Baseten", model: baseten },
    ],
    pairPresets: pairs,
    favorites: [],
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

function setChatGptRefProvider(ref: ModelRef, provider: "openai" | "openai-codex"): ModelRef {
  return {
    ...ref,
    provider: ref.provider === "openai" || ref.provider === "openai-codex" ? provider : ref.provider,
  };
}

export function setChatGptProvider(
  config: FusionConfig,
  provider: "openai" | "openai-codex",
): FusionConfig {
  return {
    ...config,
    active: config.active?.mode === "solo"
      ? { mode: "solo", model: { ...config.active.model } }
      : config.active?.mode === "fusion"
        ? { mode: "fusion", lead: { ...config.active.lead }, sidekick: { ...config.active.sidekick } }
        : null,
    soloPresets: config.soloPresets.map((preset) => ({
      ...preset,
      model: setChatGptRefProvider(preset.model, provider),
    })),
    pairPresets: config.pairPresets.map((preset) => ({
      ...preset,
      lead: setChatGptRefProvider(preset.lead, provider),
      sidekick: setChatGptRefProvider(preset.sidekick, provider),
    })),
    favorites: [...config.favorites],
    subagents: {
      ...config.subagents,
      roles: Object.fromEntries(Object.entries(config.subagents.roles).map(([name, role]) => [
        name,
        {
          ...role,
          model: role.model ? setChatGptRefProvider(role.model, provider) : null,
          tools: [...role.tools],
        },
      ])),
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
    && (pathParts[0] === "soloPresets" || pathParts[0] === "pairPresets")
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

function parseModelRef(value: unknown, fallback: ModelRef): ModelRef {
  if (!isRecord(value)) return { ...fallback };
  return {
    provider: text(value.provider, fallback.provider),
    id: text(value.id, fallback.id),
    effort: isEffort(value.effort) ? value.effort : fallback.effort,
  };
}

function mergePresetList<T extends { key: string }>(
  defaults: T[],
  supplied: unknown,
  parse: (value: unknown, fallback: T) => T | undefined,
): T[] {
  if (!Array.isArray(supplied)) return defaults;
  const result = new Map(defaults.map((preset) => [preset.key, preset]));
  for (const candidate of supplied) {
    if (!isRecord(candidate)) continue;
    const key = text(candidate.key, "");
    if (!key) continue;
    const fallback = result.get(key) ?? defaults[0] ?? ({ key } as T);
    const updated = parse(candidate, fallback);
    if (updated) result.set(key, updated);
  }
  return [...result.values()];
}

function parseSoloPreset(value: unknown, fallback: SoloPreset): SoloPreset | undefined {
  if (!isRecord(value)) return undefined;
  return {
    key: text(value.key, fallback.key),
    label: text(value.label, fallback.label),
    model: parseModelRef(value.model, fallback.model),
  };
}

function parsePairPreset(value: unknown, fallback: PairPreset): PairPreset | undefined {
  if (!isRecord(value)) return undefined;
  const leadFallback = fallback.lead ?? model("openai", "gpt-6.3-astra", "high");
  const sidekickFallback = fallback.sidekick ?? model("openai", "gpt-6.2-sol", "medium");
  return {
    key: text(value.key, fallback.key),
    label: text(value.label, fallback.label),
    lead: parseModelRef(value.lead, leadFallback),
    sidekick: parseModelRef(value.sidekick, sidekickFallback),
  };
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
    model: value.model === null ? null : value.model === undefined ? fallback.model : parseModelRef(value.model, fallback.model ?? model("openai", "gpt-6.3-astra", "high")),
    tools,
    writable,
  };
}

function parseActive(value: unknown, fallback: ActiveConfig): ActiveConfig {
  if (value === null) return null;
  if (!isRecord(value)) return fallback;
  if (value.mode === "solo") {
    const defaultModel = fallback?.mode === "solo" ? fallback.model : model("openai", "gpt-6.3-astra", "high");
    return { mode: "solo", model: parseModelRef(value.model, defaultModel) };
  }
  if (value.mode === "fusion") {
    const defaultLead = fallback?.mode === "fusion" ? fallback.lead : model("openai", "gpt-6.3-astra", "high");
    const defaultSidekick = fallback?.mode === "fusion" ? fallback.sidekick : model("openai", "gpt-6.2-sol", "medium");
    return {
      mode: "fusion",
      lead: parseModelRef(value.lead, defaultLead),
      sidekick: parseModelRef(value.sidekick, defaultSidekick),
    };
  }
  return fallback;
}

function migrateLegacyPresetRef(value: unknown): unknown {
  if (
    !isRecord(value)
    || value.provider !== "openai-codex"
    || !["gpt-6.3-astra", "gpt-6.2-sol"].includes(typeof value.id === "string" ? value.id : "")
  ) return value;
  return { ...value, provider: "openai" };
}

function migrateLegacyPresetProviders(raw: Record<string, unknown>): {
  soloPresets: unknown;
  pairPresets: unknown;
} {
  return {
    soloPresets: Array.isArray(raw.soloPresets)
      ? raw.soloPresets.map((preset) => isRecord(preset)
        ? { ...preset, model: migrateLegacyPresetRef(preset.model) }
        : preset)
      : raw.soloPresets,
    pairPresets: Array.isArray(raw.pairPresets)
      ? raw.pairPresets.map((preset) => isRecord(preset)
        ? {
          ...preset,
          lead: migrateLegacyPresetRef(preset.lead),
          sidekick: migrateLegacyPresetRef(preset.sidekick),
        }
        : preset)
      : raw.pairPresets,
  };
}

export function validateConfig(input: unknown): FusionConfig {
  const clean = stripCredentialProperties(input).value;
  const raw = isRecord(clean) ? clean : {};
  const defaults = defaultConfig();
  const presetInput = raw.version === 2 ? raw : migrateLegacyPresetProviders(raw);
  const soloPresets = mergePresetList(defaults.soloPresets, presetInput.soloPresets, parseSoloPreset);
  const pairPresets = mergePresetList(defaults.pairPresets, presetInput.pairPresets, parsePairPreset);
  const roles: Record<string, RoleConfig> = { ...defaults.subagents.roles };

  if (isRecord(raw.subagents) && isRecord(raw.subagents.roles)) {
    for (const [name, candidate] of Object.entries(raw.subagents.roles)) {
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) continue;
      const prior = roles[name] ?? { enabled: false, model: null, tools: ["read", "grep", "find", "ls"], writable: false };
      const parsed = parseRole(name, candidate, prior);
      if (parsed) roles[name] = parsed;
    }
  }

  const favorites = Array.isArray(raw.favorites)
    ? [...new Set(raw.favorites.filter((entry): entry is string => typeof entry === "string"))]
    : defaults.favorites;
  const numericLimit = isRecord(raw.subagents) ? Number(raw.subagents.maxConcurrent) : Number.NaN;
  const maxConcurrent = Number.isFinite(numericLimit)
    ? Math.max(1, Math.min(16, Math.trunc(numericLimit)))
    : defaults.subagents.maxConcurrent;
  const timeout = Number(raw.handoffTimeoutSec);

  return {
    version: 2,
    active: parseActive(raw.active, defaults.active),
    soloPresets,
    pairPresets,
    favorites,
    leadTools: raw.leadTools === "read-only" ? "read-only" : "full",
    handoffTimeoutSec: Number.isFinite(timeout) && timeout > 0 ? Math.trunc(timeout) : defaults.handoffTimeoutSec,
    subagents: { maxConcurrent, roles },
  };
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
        warning: `Fusion config was invalid and has been backed up to ${backupPath}; defaults are active.`,
      };
    } catch {
      const reason = error instanceof Error ? error.message : "unknown parse error";
      return {
        config: defaultConfig(),
        warning: `Fusion config was invalid (${reason}); defaults are active and the backup could not be created.`,
      };
    }
  }

  const cleaned = stripCredentialProperties(raw);
  const config = validateConfig(cleaned.value);
  return cleaned.stripped
    ? { config, warning: "Credential-like fields were removed from the Fusion config." }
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
