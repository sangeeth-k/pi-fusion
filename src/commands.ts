import type { ActiveConfig, Effort, Favorite, ModelRef } from "./config.ts";

const EFFORTS: readonly Effort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface ParsedEffortCommand {
  roleName: string;
  effort: Effort;
}

export interface ArgumentCompletion {
  value: string;
  label: string;
  description?: string;
}

export interface ModeToggleState {
  active: ActiveConfig;
  lastFusion: { lead: ModelRef; sidekick: ModelRef } | null;
  lastSolo: ModelRef | null;
  needsPair: boolean;
}

const SUBCOMMANDS: readonly ArgumentCompletion[] = [
  { value: "status", label: "status", description: "Show roles, providers, jobs, and usage" },
  { value: "solo", label: "solo", description: "Choose a model for one-model mode" },
  { value: "pair", label: "pair", description: "Choose lead and sidekick models" },
  { value: "swap", label: "swap", description: "Exchange the lead and sidekick" },
  { value: "mode", label: "mode", description: "Toggle between Solo and Fusion" },
  { value: "favorites", label: "favorites", description: "Choose or remove a favorite" },
  { value: "jobs", label: "jobs", description: "Inspect background jobs" },
  { value: "subagents", label: "subagents", description: "Configure subagent roles" },
  { value: "effort", label: "effort", description: "Set a role's thinking effort" },
  { value: "lead-tools", label: "lead-tools", description: "Set tools available to the lead" },
  { value: "timeout", label: "timeout", description: "Set the handoff timeout" },
  { value: "path", label: "path", description: "Show the extension entry path" },
  { value: "stats", label: "stats", description: "Show session usage" },
];

function complete(items: readonly ArgumentCompletion[], partial: string): ArgumentCompletion[] | null {
  const matches = items.filter((item) => item.value.startsWith(partial));
  return matches.length ? matches.map((item) => ({ ...item })) : null;
}

export function getArgumentCompletions(
  prefix: string,
  favorites: readonly Favorite[] = [],
  roleNames: readonly string[] = [],
): ArgumentCompletion[] | null {
  const trimmed = prefix.trimEnd();
  const words = trimmed ? trimmed.split(/\s+/) : [];
  const trailingSpace = /\s$/.test(prefix);
  if (words.length === 0 || (words.length === 1 && !trailingSpace)) {
    return complete(SUBCOMMANDS, words[0] ?? "");
  }

  const command = words[0];
  if (command === "effort") {
    if (words.length === 1 || (words.length === 2 && !trailingSpace)) {
      const partial = words.length === 1 ? "" : words[1];
      return complete(roleNames.map((name) => ({ value: name, label: name })), partial);
    }
    const partial = words.length === 2 || trailingSpace ? "" : words[2];
    return complete(EFFORTS.map((effort) => ({ value: effort, label: effort })), partial);
  }
  if (command === "lead-tools" && words.length < 3) {
    const partial = trailingSpace || words.length === 1 ? "" : words[1];
    return complete(["full", "read-only"].map((value) => ({ value, label: value })), partial);
  }
  if ((command === "solo" || command === "pair") && words.length < 3) {
    const kind = command === "solo" ? "solo" : "fusion";
    const partial = trailingSpace || words.length === 1 ? "" : words[1];
    const keys = favorites.filter((favorite) => favorite.kind === kind).map((favorite) => ({
      value: favorite.key,
      label: favorite.key,
      description: favorite.label,
    }));
    return complete(keys, partial);
  }
  return null;
}

export function parseEffortCommand(roleName: string | undefined, effort: string | undefined): ParsedEffortCommand | undefined {
  if (!roleName || !effort || !EFFORTS.includes(effort as Effort)) return undefined;
  return { roleName, effort: effort as Effort };
}

function copyRef(ref: ModelRef): ModelRef {
  return { ...ref };
}

function copyFusion(pair: { lead: ModelRef; sidekick: ModelRef } | null) {
  return pair ? { lead: copyRef(pair.lead), sidekick: copyRef(pair.sidekick) } : null;
}

export function swapFusion(active: ActiveConfig): Extract<ActiveConfig, { mode: "fusion" }> | undefined {
  if (active?.mode !== "fusion") return undefined;
  return { mode: "fusion", lead: copyRef(active.sidekick), sidekick: copyRef(active.lead) };
}

export function toggleModeState(
  active: ActiveConfig,
  lastFusion: { lead: ModelRef; sidekick: ModelRef } | null,
  currentModel?: ModelRef,
): ModeToggleState {
  if (active?.mode === "fusion") {
    const pair = copyFusion(active);
    return {
      active: { mode: "solo", model: copyRef(active.lead) },
      lastFusion: pair,
      lastSolo: copyRef(active.lead),
      needsPair: false,
    };
  }
  const solo = active?.mode === "solo" ? active.model : currentModel;
  if (lastFusion) {
    return {
      active: { mode: "fusion", lead: copyRef(lastFusion.lead), sidekick: copyRef(lastFusion.sidekick) },
      lastFusion: copyFusion(lastFusion),
      lastSolo: solo ? copyRef(solo) : null,
      needsPair: false,
    };
  }
  return {
    active: active?.mode === "solo" ? { mode: "solo", model: copyRef(active.model) } : null,
    lastFusion: null,
    lastSolo: solo ? copyRef(solo) : null,
    needsPair: true,
  };
}

export const HANDOFF_TIMEOUT_OPTIONS = [
  { label: "10 min", seconds: 600 },
  { label: "30 min (default)", seconds: 1800 },
  { label: "1 h", seconds: 3600 },
  { label: "2 h", seconds: 7200 },
] as const;

export function timeoutForOption(label: string): number | undefined {
  return HANDOFF_TIMEOUT_OPTIONS.find((option) => option.label === label)?.seconds;
}
