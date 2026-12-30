import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  ModelSelectEvent,
  SessionEntry,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import {
  defaultConfig,
  loadConfig,
  saveConfig,
  setChatGptProvider,
  validateConfig,
  type ActiveConfig,
  type Effort,
  type FusionConfig,
  type ModelRef,
  type PairPreset,
  type RoleConfig,
  type SoloPreset,
} from "./config.ts";
import { allowedTools, childSessionFile } from "./agents.ts";
import { parseEffortCommand } from "./commands.ts";
import { JobManager, type JobRecord } from "./jobs.ts";
import { WriterLock } from "./lock.ts";
import { appendLog } from "./log.ts";
import { clampEffort, formatModel, parseModelRef, resolveRef, type ModelLike } from "./models.ts";
import { loadedEntryPath, resolveAgentDir, fusionPaths } from "./paths.ts";
import { LEAD_FUSION_PROMPT, SUBAGENT_LEAD_PROMPT, ROLE_PROMPTS, CUSTOM_ROLE_PROMPT } from "./prompts.ts";
import { createPiAdapter } from "./pi-adapter.ts";
import { SidekickManager } from "./sidekick.ts";
import type { ChildAgentSpec, FusionToolInvocation, UsageTotals } from "./runtime-types.ts";
import { formatFooter } from "./status.ts";

const TOOL_NAMES = new Set(["fusion_sidekick", "fusion_subagent", "fusion_jobs"]);
const LEAD_WRITE_TOOLS = new Set(["edit", "write", "bash", "powershell"]);

interface JobSpec {
  model: ModelLike;
  modelRef: ModelRef;
  tools: string[];
  systemPromptAppend: string;
  trustedProject: boolean;
  agentDir: string;
  cwd: string;
  context: ExtensionToolContext;
}

function toPiUsage(usage: UsageTotals): Usage {
  const totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: usage.costUsd,
    },
  };
}

function currentModelRef(ctx: ExtensionContext, effort?: Effort): ModelRef | undefined {
  if (!ctx.model) return undefined;
  return {
    provider: ctx.model.provider,
    id: ctx.model.id,
    effort: effort ?? (ctx.thinkingLevel as Effort | undefined) ?? "medium",
  };
}

function modelLabel(model: ModelLike, effort: Effort): string {
  return formatModel(model, effort);
}

function isModelLike(value: unknown): value is ModelLike {
  return value !== null && typeof value === "object"
    && typeof (value as ModelLike).provider === "string"
    && typeof (value as ModelLike).id === "string";
}

function jobLine(job: JobRecord): string {
  const progress = job.progress ? ` — ${job.progress}` : "";
  return `${job.id} · ${job.role} · ${job.status}${progress}`;
}

export default function fusionExtension(pi: ExtensionAPI): void {
  const adapter = createPiAdapter(pi);
  const agentDir = adapter.getAgentDir()
    || resolveAgentDir(process.argv, process.env, homedir());
  const paths = fusionPaths(agentDir);
  const entryPath = loadedEntryPath();
  const loadedConfig = loadConfig(paths.config);
  let config = loadedConfig.config;
  let currentContext: ExtensionContext | undefined;
  let ownModelChange = false;
  let baseToolsCaptured = false;
  let baseTools: string[] = [];
  let lastWarning = loadedConfig.warning;
  const lock = new WriterLock(paths.locks);
  const jobSpecs = new Map<string, JobSpec>();

  const recordUsage = (kind: string, model: ModelLike, usage: UsageTotals, note?: string) => {
    const record: UsageRecord = {
      kind,
      provider: model.provider,
      model: model.id,
      usage: toPiUsage(usage),
      note,
    };
    pi.appendUsage(record);
  };

  const sidekick = new SidekickManager({
    factory: adapter,
    lock,
    logDir: paths.logs,
    onUsage(model, usage) {
      recordUsage("fusion-sidekick", model, usage, "handoff");
    },
  });

  const jobs = new JobManager({
    maxConcurrent: config.subagents.maxConcurrent,
    lock,
    logDir: paths.logs,
    async createRunner(job) {
      const spec = jobSpecs.get(job.id);
      if (!spec) throw new Error(`Missing runtime configuration for job ${job.id}.`);
      const childSpec: ChildAgentSpec = {
        cwd: spec.cwd,
        agentDir: spec.agentDir,
        model: spec.model,
        effort: spec.modelRef.effort,
        tools: spec.tools,
        systemPromptAppend: spec.systemPromptAppend,
        sessionFile: job.sessionFile,
        trustedProject: spec.trustedProject,
      };
      return adapter.createChildAgent(childSpec, spec.context);
    },
    async deliver(job) {
      const result = job.result ?? "(no text)";
      const context = jobSpecs.get(job.id)?.context;
      const options = context && !context.isIdle() ? { deliverAs: "followUp" as const } : undefined;
      await pi.sendUserMessage(`Subagent job ${job.id} (${job.role}) completed:\n\n${result}`, options);
    },
    onUsage(job, usage) {
      const spec = jobSpecs.get(job.id);
      if (spec) recordUsage("fusion-subagent", spec.model, usage, `${job.role}:${job.id}`);
    },
  });

  const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
    ctx.ui.notify(message, level);
  };

  const save = (ctx?: ExtensionContext) => {
    try {
      config = validateConfig(config);
      saveConfig(paths.config, config);
    } catch (error) {
      if (ctx) notify(ctx, `Could not save Fusion config: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  const resolve = async (ref: ModelRef, ctx: ExtensionContext) => resolveRef(
    ref,
    (provider, id) => adapter.findModel(ctx, provider, id),
    (provider) => adapter.hasAuth(ctx, provider),
    (model) => adapter.supportedEfforts(model),
  );

  const resolveOpenAiChoice = async (
    ref: ModelRef,
    ctx: ExtensionContext,
  ): Promise<{ ref: ModelRef; model?: ModelLike; hint?: string }> => {
    const first = await resolve(ref, ctx);
    if (first.ok) return { ref: { ...ref, effort: first.effort }, model: first.model };
    if (
      first.reason !== "no-auth"
      || (ref.provider !== "openai" && ref.provider !== "openai-codex")
      || !ctx.hasUI
    ) {
      return { ref, hint: first.hint };
    }
    const otherProvider = ref.provider === "openai" ? "openai-codex" : "openai";
    if (!(await adapter.hasAuth(ctx, otherProvider))) return { ref, hint: first.hint };
    const otherModels = adapter.listAvailableModels(ctx).filter((model) => model.provider === otherProvider);
    if (otherModels.length === 0) return { ref, hint: first.hint };
    const confirmed = await ctx.ui.confirm(
      `${ref.provider} has no credentials. Choose a ${otherProvider} provider model explicitly instead?`,
      "The provider choice will be saved to the selected preset when applicable.",
    );
    if (!confirmed) return { ref, hint: first.hint };
    const selected = await selectModel(ctx, `Choose an ${otherProvider} model`, otherModels);
    if (!selected) return { ref, hint: first.hint };
    return {
      ref: { provider: selected.provider, id: selected.id, effort: ref.effort },
      model: selected,
    };
  };

  const applyChatGptProvider = (provider: "openai" | "openai-codex", ctx: ExtensionContext) => {
    config = setChatGptProvider(config, provider);
    save(ctx);
    const activeRefs = config.active?.mode === "solo"
      ? [config.active.model]
      : config.active?.mode === "fusion"
        ? [config.active.lead, config.active.sidekick]
        : [];
    const activeOtherProvider = activeRefs.find((ref) =>
      (ref.provider === "openai" || ref.provider === "openai-codex") && ref.provider !== provider
    );
    if (activeOtherProvider) {
      notify(
        ctx,
        `ChatGPT provider set to ${provider}. Active model ${activeOtherProvider.provider}/${activeOtherProvider.id} was not changed; reselect it from /fusion to switch.`,
      );
    } else {
      notify(ctx, `ChatGPT provider set to ${provider}.`);
    }
  };

  const chooseChatGptProvider = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      notify(ctx, "Usage: /fusion chatgpt-provider <openai|openai-codex>", "warning");
      return;
    }
    const currentProvider = config.soloPresets.find((preset) => preset.key === "astra")?.model.provider;
    const choices = [
      {
        provider: "openai" as const,
        label: `openai (Sign in with ChatGPT)${currentProvider === "openai" ? " · current" : ""}`,
      },
      {
        provider: "openai-codex" as const,
        label: `openai-codex (Codex, ChatGPT Plus/Pro)${currentProvider === "openai-codex" ? " · current" : ""}`,
      },
    ];
    const selected = await ctx.ui.select("ChatGPT provider", choices.map((choice) => choice.label));
    const choice = choices.find((candidate) => candidate.label === selected);
    if (choice) applyChatGptProvider(choice.provider, ctx);
  };

  const selectModel = async (
    ctx: ExtensionContext,
    title: string,
    modelOptions = adapter.listAvailableModels(ctx),
  ): Promise<ModelLike | undefined> => {
    if (!ctx.hasUI || modelOptions.length === 0) return undefined;
    const options = modelOptions.map((model) => `${model.provider}/${model.id} · ${model.name ?? model.id}`);
    const selected = await ctx.ui.select(title, options);
    if (!selected) return undefined;
    const index = options.indexOf(selected);
    return index >= 0 ? modelOptions[index] : undefined;
  };

  const selectEffort = async (ctx: ExtensionContext, model: ModelLike, current: Effort): Promise<Effort> => {
    const levels = adapter.supportedEfforts(model);
    const clamped = clampEffort(model, current, (candidate) => adapter.supportedEfforts(candidate));
    if (!ctx.hasUI || levels.length < 2) return clamped;
    const selected = await ctx.ui.select(`Thinking effort for ${model.name ?? model.id}`, levels);
    return selected && levels.includes(selected as Effort) ? selected as Effort : clamped;
  };

  const displayModel = (ref: ModelRef, ctx: ExtensionContext): string => {
    const model = adapter.findModel(ctx, ref.provider, ref.id);
    return model ? modelLabel(model, ref.effort) : `${ref.id} (${ref.effort}) @${ref.provider}`;
  };

  const statusText = (ctx: ExtensionContext): string => {
    const running = jobs.list().filter((job) => job.status === "running").length;
    if (config.active?.mode === "fusion") {
      const lead = adapter.findModel(ctx, config.active.lead.provider, config.active.lead.id);
      const sidekickModel = adapter.findModel(ctx, config.active.sidekick.provider, config.active.sidekick.id);
      if (lead && sidekickModel) {
        return formatFooter({
          mode: "fusion",
          lead: { model: lead, effort: config.active.lead.effort },
          sidekick: { model: sidekickModel, effort: config.active.sidekick.effort },
          jobsRunning: running,
          maxConcurrent: config.subagents.maxConcurrent,
        });
      }
      return `Fusion · ${displayModel(config.active.lead, ctx)} + ${displayModel(config.active.sidekick, ctx)} · jobs ${running}/${config.subagents.maxConcurrent}`;
    }
    const active = config.active?.mode === "solo" ? config.active.model : currentModelRef(ctx);
    const soloModel = active ? adapter.findModel(ctx, active.provider, active.id) : undefined;
    return formatFooter({
      mode: "solo",
      solo: soloModel && active ? { model: soloModel, effort: active.effort } : undefined,
      jobsRunning: running,
      maxConcurrent: config.subagents.maxConcurrent,
    });
  };

  const refreshUi = (ctx: ExtensionContext) => {
    ctx.ui.setStatus("fusion", statusText(ctx));
    const running = jobs.list().filter((job) => job.status === "running" || job.status === "queued");
    ctx.ui.setWidget("fusion-jobs", running.length ? running.map(jobLine) : undefined);
  };

  const captureBaseTools = () => {
    if (baseToolsCaptured) return;
    baseTools = pi.getActiveTools().filter((name) => !TOOL_NAMES.has(name));
    baseToolsCaptured = true;
  };

  const updateTools = (ctx: ExtensionContext) => {
    captureBaseTools();
    const names = new Set(baseTools);
    if (config.leadTools === "read-only") {
      for (const tool of LEAD_WRITE_TOOLS) names.delete(tool);
    }
    if (config.active?.mode === "fusion") names.add("fusion_sidekick");
    if (Object.values(config.subagents.roles).some((role) => role.enabled)) {
      names.add("fusion_subagent");
      names.add("fusion_jobs");
    }
    const available = new Set(pi.getAllTools().map((tool) => tool.name));
    pi.setActiveTools([...names].filter((name) => available.has(name)));
    refreshUi(ctx);
  };

  const appendState = (active: ActiveConfig) => {
    pi.appendEntry("pi-fusion-state", active);
  };

  const applySolo = async (
    ref: ModelRef,
    ctx: ExtensionContext,
    options: { savePreset?: string; record?: boolean; persist?: boolean } = {},
  ): Promise<boolean> => {
    const choice = await resolveOpenAiChoice(ref, ctx);
    if (!choice.model) {
      notify(ctx, choice.hint ?? `Model ${ref.provider}/${ref.id} is unavailable.`, "warning");
      return false;
    }
    ownModelChange = true;
    let selected: boolean;
    try {
      selected = await pi.setModel(choice.model as never);
    } finally {
      ownModelChange = false;
    }
    if (!selected) {
      notify(ctx, `Provider ${choice.ref.provider} has no usable credentials; run /login ${choice.ref.provider}.`, "warning");
      return false;
    }
    const effort = clampEffort(choice.model, choice.ref.effort, (model) => adapter.supportedEfforts(model));
    pi.setThinkingLevel(effort as never);
    config.active = { mode: "solo", model: { ...choice.ref, effort } };
    if (options.savePreset) {
      const preset = config.soloPresets.find((item) => item.key === options.savePreset);
      if (preset) preset.model = { ...choice.ref, effort };
    }
    if (options.persist !== false) save(ctx);
    if (options.record !== false) appendState(config.active);
    updateTools(ctx);
    return true;
  };

  const applyFusion = async (
    leadRef: ModelRef,
    sidekickRef: ModelRef,
    ctx: ExtensionContext,
    options: { savePreset?: string; record?: boolean; persist?: boolean } = {},
  ): Promise<boolean> => {
    const leadChoice = await resolveOpenAiChoice(leadRef, ctx);
    if (!leadChoice.model) {
      notify(ctx, leadChoice.hint ?? `Lead model ${leadRef.provider}/${leadRef.id} is unavailable.`, "warning");
      return false;
    }
    const sidekickChoice = await resolveOpenAiChoice(sidekickRef, ctx);
    if (!sidekickChoice.model) {
      notify(ctx, sidekickChoice.hint ?? `Sidekick model ${sidekickRef.provider}/${sidekickRef.id} is unavailable.`, "warning");
      return false;
    }
    ownModelChange = true;
    let selected: boolean;
    try {
      selected = await pi.setModel(leadChoice.model as never);
    } finally {
      ownModelChange = false;
    }
    if (!selected) {
      notify(ctx, `Provider ${leadChoice.ref.provider} has no usable credentials; run /login ${leadChoice.ref.provider}.`, "warning");
      return false;
    }
    const leadEffort = clampEffort(leadChoice.model, leadChoice.ref.effort, (model) => adapter.supportedEfforts(model));
    const sidekickEffort = clampEffort(sidekickChoice.model, sidekickChoice.ref.effort, (model) => adapter.supportedEfforts(model));
    pi.setThinkingLevel(leadEffort as never);
    config.active = {
      mode: "fusion",
      lead: { ...leadChoice.ref, effort: leadEffort },
      sidekick: { ...sidekickChoice.ref, effort: sidekickEffort },
    };
    if (options.savePreset) {
      const preset = config.pairPresets.find((item) => item.key === options.savePreset);
      if (preset) {
        preset.lead = { ...leadChoice.ref, effort: leadEffort };
        preset.sidekick = { ...sidekickChoice.ref, effort: sidekickEffort };
      }
    }
    if (options.persist !== false) save(ctx);
    if (options.record !== false) appendState(config.active);
    updateTools(ctx);
    return true;
  };

  const activeFromSession = (ctx: ExtensionContext): ActiveConfig | undefined => {
    const entries = ctx.sessionManager.getEntries();
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index] as SessionEntry & { customType?: string; data?: unknown };
      if (entry.type === "custom" && entry.customType === "pi-fusion-state") {
        return validateConfig({ active: entry.data }).active;
      }
    }
    return undefined;
  };

  const applyRestoredState = async (ctx: ExtensionContext) => {
    const state = activeFromSession(ctx) ?? config.active;
    if (!state) {
      updateTools(ctx);
      return;
    }
    const ok = state.mode === "solo"
      ? await applySolo(state.model, ctx, { record: false, persist: false })
      : await applyFusion(state.lead, state.sidekick, ctx, { record: false, persist: false });
    if (!ok) {
      const fallback = currentModelRef(ctx);
      config.active = null;
      if (fallback) await applySolo(fallback, ctx, { record: false, persist: true });
      notify(ctx, "The saved Fusion model is unavailable; restored Solo mode on the current model.", "warning");
    }
  };

  const chooseSoloPreset = async (preset: SoloPreset, ctx: ExtensionContext): Promise<ModelRef | undefined> => {
    const choice = await resolveOpenAiChoice(preset.model, ctx);
    if (!choice.model) {
      notify(ctx, choice.hint ?? `${preset.label} is unavailable.`, "warning");
      return undefined;
    }
    const effort = await selectEffort(ctx, choice.model, choice.ref.effort);
    if (choice.ref.provider !== preset.model.provider || choice.ref.id !== preset.model.id) {
      preset.model = { ...choice.ref, effort };
      save(ctx);
    }
    return { ...choice.ref, effort };
  };

  const choosePairPreset = async (preset: PairPreset, ctx: ExtensionContext): Promise<{ lead: ModelRef; sidekick: ModelRef } | undefined> => {
    const leadChoice = await resolveOpenAiChoice(preset.lead, ctx);
    if (!leadChoice.model) {
      notify(ctx, leadChoice.hint ?? `${preset.label} lead is unavailable.`, "warning");
      return undefined;
    }
    const sidekickChoice = await resolveOpenAiChoice(preset.sidekick, ctx);
    if (!sidekickChoice.model) {
      notify(ctx, sidekickChoice.hint ?? `${preset.label} sidekick is unavailable.`, "warning");
      return undefined;
    }
    const lead = await selectEffort(ctx, leadChoice.model, leadChoice.ref.effort);
    const sidekickEffort = await selectEffort(ctx, sidekickChoice.model, sidekickChoice.ref.effort);
    preset.lead = { ...leadChoice.ref, effort: lead };
    preset.sidekick = { ...sidekickChoice.ref, effort: sidekickEffort };
    save(ctx);
    return { lead: preset.lead, sidekick: preset.sidekick };
  };

  const saveSoloFavorite = async (ref: ModelRef, ctx: ExtensionContext) => {
    if (!ctx.hasUI || !(await ctx.ui.confirm("Save this custom model as a favorite?", ref.provider))) return;
    const label = await ctx.ui.input("Favorite label:", `${ref.provider}/${ref.id}`);
    if (!label) return;
    const key = `custom-${randomBytes(3).toString("hex")}`;
    config.soloPresets.push({ key, label, model: ref });
    config.favorites.push(key);
    save(ctx);
    notify(ctx, `Saved ${label} as a Fusion favorite.`);
  };

  const savePairFavorite = async (lead: ModelRef, sidekickRef: ModelRef, ctx: ExtensionContext) => {
    if (!ctx.hasUI || !(await ctx.ui.confirm("Save this custom pair as a favorite?", `${lead.provider} + ${sidekickRef.provider}`))) return;
    const label = await ctx.ui.input("Favorite label:", `${lead.provider}/${lead.id} + ${sidekickRef.provider}/${sidekickRef.id}`);
    if (!label) return;
    const key = `custom-${randomBytes(3).toString("hex")}`;
    config.pairPresets.push({ key, label, lead, sidekick: sidekickRef });
    config.favorites.push(key);
    save(ctx);
    notify(ctx, `Saved ${label} as a Fusion favorite.`);
  };

  const soloPicker = async (ctx: ExtensionContext) => {
    const options = [
      ...await Promise.all(config.soloPresets.map(async (preset) => {
        const resolution = await resolve(preset.model, ctx);
        return `${preset.key} · ${preset.label}${resolution.ok ? "" : ` (unavailable: ${resolution.reason})`}`;
      })),
      "Custom model…",
    ];
    const selected = await ctx.ui.select("Choose a Solo preset", options);
    if (!selected) return;
    if (selected === "Custom model…") {
      const model = await selectModel(ctx, "Choose a model");
      if (!model) return;
      const effort = await selectEffort(ctx, model, "high");
      const ref = { provider: model.provider, id: model.id, effort };
      if (await applySolo(ref, ctx)) await saveSoloFavorite(ref, ctx);
      return;
    }
    const preset = config.soloPresets.find((item) => selected.startsWith(`${item.key} · `));
    if (!preset) return;
    const ref = await chooseSoloPreset(preset, ctx);
    if (ref) await applySolo(ref, ctx, { savePreset: preset.key });
  };

  const pairPicker = async (ctx: ExtensionContext) => {
    const options = [
      ...await Promise.all(config.pairPresets.map(async (preset) => {
        const lead = await resolve(preset.lead, ctx);
        const sidekickModel = await resolve(preset.sidekick, ctx);
        const unavailable = [lead, sidekickModel].filter((result) => !result.ok);
        return `${preset.key} · ${preset.label}${unavailable.length ? ` (unavailable: ${unavailable.map((result) => result.reason).join(", ")})` : ""}`;
      })),
      "Custom pair…",
    ];
    const selected = await ctx.ui.select("Choose a Fusion pair", options);
    if (!selected) return;
    if (selected === "Custom pair…") {
      const leadModel = await selectModel(ctx, "Choose a lead model");
      if (!leadModel) return;
      const leadEffort = await selectEffort(ctx, leadModel, "high");
      const sidekickModel = await selectModel(ctx, "Choose a sidekick model");
      if (!sidekickModel) return;
      const sidekickEffort = await selectEffort(ctx, sidekickModel, "high");
      const lead = { provider: leadModel.provider, id: leadModel.id, effort: leadEffort };
      const sidekickRef = { provider: sidekickModel.provider, id: sidekickModel.id, effort: sidekickEffort };
      if (await applyFusion(lead, sidekickRef, ctx)) await savePairFavorite(lead, sidekickRef, ctx);
      return;
    }
    const preset = config.pairPresets.find((item) => selected.startsWith(`${item.key} · `));
    if (!preset) return;
    const pair = await choosePairPreset(preset, ctx);
    if (pair) await applyFusion(pair.lead, pair.sidekick, ctx, { savePreset: preset.key });
  };

  const favoritePicker = async (ctx: ExtensionContext) => {
    const presets = [
      ...config.soloPresets.filter((preset) => config.favorites.includes(preset.key)).map((preset) => ({ type: "solo" as const, preset })),
      ...config.pairPresets.filter((preset) => config.favorites.includes(preset.key)).map((preset) => ({ type: "pair" as const, preset })),
    ];
    if (presets.length === 0) {
      notify(ctx, "No Fusion favorites yet.");
      return;
    }
    const options = presets.map(({ preset }) => `${preset.key} · ${preset.label}`);
    const selected = await ctx.ui.select("Choose a Fusion favorite", options);
    const index = selected ? options.indexOf(selected) : -1;
    if (index < 0) return;
    const item = presets[index];
    if (item.type === "solo") {
      const ref = await chooseSoloPreset(item.preset, ctx);
      if (ref) await applySolo(ref, ctx, { savePreset: item.preset.key });
    } else {
      const pair = await choosePairPreset(item.preset, ctx);
      if (pair) await applyFusion(pair.lead, pair.sidekick, ctx, { savePreset: item.preset.key });
    }
  };

  const subagentSettings = async (args: string[], ctx: ExtensionCommandContext) => {
    if (args[0] === "max" && args[1]) {
      const value = Number(args[1]);
      if (!Number.isInteger(value) || value < 1 || value > 16) {
        notify(ctx, "Subagent concurrency must be an integer from 1 to 16.", "warning");
        return;
      }
      config.subagents.maxConcurrent = value;
      jobs.setMaxConcurrent(value);
      save(ctx);
      updateTools(ctx);
      return;
    }

    if (!ctx.hasUI) {
      const roleText = Object.entries(config.subagents.roles)
        .map(([name, role]) => `${name}: ${role.enabled ? "on" : "off"}${role.writable ? ", writable" : ", read-only"} [${role.tools.join(", ")}]`)
        .join("\n");
      notify(ctx, `Max concurrent: ${config.subagents.maxConcurrent}\n${roleText}`);
      return;
    }

    const roleNames = Object.keys(config.subagents.roles);
    const selected = await ctx.ui.select("Subagent settings", ["Maximum concurrency", ...roleNames, "Back"]);
    if (!selected || selected === "Back") return;
    if (selected === "Maximum concurrency") {
      const value = await ctx.ui.input("Maximum concurrent jobs (1–16):", String(config.subagents.maxConcurrent));
      if (value === undefined) return;
      const number = Number(value);
      if (!Number.isInteger(number) || number < 1 || number > 16) {
        notify(ctx, "Subagent concurrency must be an integer from 1 to 16.", "warning");
        return;
      }
      config.subagents.maxConcurrent = number;
      jobs.setMaxConcurrent(number);
      save(ctx);
      updateTools(ctx);
      return;
    }
    const role = config.subagents.roles[selected];
    if (!role) return;
    const enabled = await ctx.ui.confirm(`${selected} enabled?`, role.enabled ? "Currently enabled" : "Currently disabled");
    const writable = await ctx.ui.confirm(`${selected} may write files?`, role.writable ? "Currently writable" : "Currently read-only");
    const modelValue = await ctx.ui.input(`${selected} model ref (empty = inherit):`, role.model ? `${role.model.provider}/${role.model.id}:${role.model.effort}` : "");
    const toolsValue = await ctx.ui.input(`${selected} tool allowlist:`, role.tools.join(","));
    if (modelValue === undefined || toolsValue === undefined) return;
    const chosenModel = modelValue.trim() ? parseModelRef(modelValue.trim(), "high") : undefined;
    if (modelValue.trim() && !chosenModel) {
      notify(ctx, "Model references use provider/model-id[:effort].", "warning");
      return;
    }
    config.subagents.roles[selected] = {
      enabled,
      writable,
      model: chosenModel ?? null,
      tools: toolsValue.split(",").map((name) => name.trim()).filter(Boolean),
    };
    config = validateConfig(config);
    save(ctx);
    updateTools(ctx);
  };

  const showFavorites = async (ctx: ExtensionCommandContext) => {
    await favoritePicker(ctx);
  };

  const showJobs = async (ctx: ExtensionCommandContext) => {
    const availableJobs = jobs.list();
    if (availableJobs.length === 0) {
      notify(ctx, "No subagent jobs in this session.");
      return;
    }
    if (!ctx.hasUI) {
      notify(ctx, availableJobs.map(jobLine).join("\n"));
      return;
    }
    const selected = await ctx.ui.select("Fusion jobs", availableJobs.map(jobLine));
    const job = availableJobs.find((item) => jobLine(item) === selected);
    if (!job) return;
    const action = await ctx.ui.select(`Job ${job.id}: ${job.status}`, ["View details", "Cancel", "Resume", "Back"]);
    if (!action || action === "Back") return;
    if (action === "Cancel") {
      await jobs.cancel(job.id);
      notify(ctx, `Cancelled job ${job.id}.`);
    } else if (action === "Resume") {
      const message = await ctx.ui.input("Resume message:", "Continue from where you stopped.");
      const resumed = await jobs.resume(job.id, message ?? undefined);
      notify(ctx, resumed ? `Queued job ${job.id} for resume.` : `Job ${job.id} cannot be resumed.`);
    } else {
      notify(ctx, `${jobLine(job)}\nTokens: ${job.usage.input + job.usage.output} · cost $${job.usage.costUsd.toFixed(6)}\n${job.result ?? job.error ?? ""}`);
    }
    refreshUi(ctx);
  };

  const showStats = (ctx: ExtensionContext) => {
    const entries = ctx.sessionManager.getEntries();
    const rows = entries.flatMap((entry) => {
      if (entry.type !== "usage" || !entry.kind.startsWith("fusion-")) return [];
      return [{
        agent: entry.kind.replace("fusion-", ""),
        note: entry.note ?? "",
        provider: entry.provider,
        model: entry.model,
        tokens: entry.usage.input + entry.usage.output,
        cost: entry.usage.cost.total,
      }];
    });
    if (rows.length === 0) {
      notify(ctx, "No Fusion usage recorded in this session.");
      return;
    }
    const text = rows.map((row) => (
      `${row.agent}${row.note ? ` (${row.note})` : ""} · ${row.provider}/${row.model} · ${row.tokens} tokens · $${row.cost.toFixed(6)}`
    )).join("\n");
    notify(ctx, text);
  };

  const runCommand = async (argsText: string, ctx: ExtensionCommandContext) => {
    currentContext = ctx;
    const args = argsText.trim().split(/\s+/).filter(Boolean);
    const command = args[0];
    if (!command) {
      if (!ctx.hasUI) {
        notify(ctx, statusText(ctx));
        return;
      }
      const choice = await ctx.ui.select("Fusion", [
        "Solo",
        "Fusion (lead + sidekick)",
        "Favorites",
        "Subagents",
        "Settings",
        "Status",
      ]);
      if (choice === "Solo") await soloPicker(ctx);
      else if (choice === "Fusion (lead + sidekick)") await pairPicker(ctx);
      else if (choice === "Favorites") await favoritePicker(ctx);
      else if (choice === "Subagents") await subagentSettings([], ctx);
      else if (choice === "Status") notify(ctx, statusText(ctx));
      else if (choice === "Settings") {
        const setting = await ctx.ui.select("Fusion settings", ["Lead tools", "Handoff timeout", "ChatGPT provider", "Back"]);
        if (setting === "Lead tools") {
          const selectedTools = await ctx.ui.select("Lead tools", ["full", "read-only"]);
          if (selectedTools === "full" || selectedTools === "read-only") config.leadTools = selectedTools;
          save(ctx);
          updateTools(ctx);
        } else if (setting === "Handoff timeout") {
          const value = await ctx.ui.input("Handoff timeout in seconds:", String(config.handoffTimeoutSec));
          const timeout = Number(value);
          if (Number.isFinite(timeout) && timeout > 0) {
            config.handoffTimeoutSec = Math.trunc(timeout);
            save(ctx);
          }
        } else if (setting === "ChatGPT provider") {
          await chooseChatGptProvider(ctx);
        }
      }
      return;
    }

    if (command === "status") {
      notify(ctx, statusText(ctx));
      return;
    }
    if (command === "path") {
      notify(ctx, entryPath);
      pi.sendMessage({ customType: "pi-fusion-path", content: entryPath, display: true }, { triggerTurn: false });
      if (!ctx.hasUI) process.stdout.write(`${entryPath}\n`);
      return;
    }
    if (command === "stats") {
      showStats(ctx);
      return;
    }
    if (command === "jobs") {
      await showJobs(ctx);
      return;
    }
    if (command === "favorites") {
      await showFavorites(ctx);
      return;
    }
    if (command === "subagents") {
      await subagentSettings(args.slice(1), ctx);
      return;
    }
    if (command === "lead-tools") {
      const value = args[1];
      if (value !== "full" && value !== "read-only") {
        notify(ctx, "Usage: /fusion lead-tools <full|read-only>", "warning");
        return;
      }
      config.leadTools = value;
      save(ctx);
      updateTools(ctx);
      notify(ctx, `Lead tools set to ${value}.`);
      return;
    }
    if (command === "chatgpt-provider") {
      const provider = args[1];
      if (args.length > 2 || (provider !== undefined && provider !== "openai" && provider !== "openai-codex")) {
        notify(ctx, "Usage: /fusion chatgpt-provider <openai|openai-codex>", "warning");
        return;
      }
      if (!provider) {
        await chooseChatGptProvider(ctx);
        return;
      }
      applyChatGptProvider(provider, ctx);
      return;
    }
    if (command === "effort") {
      const effortCommand = parseEffortCommand(args[1], args[2]);
      if (!effortCommand) {
        notify(ctx, "Usage: /fusion effort <lead|sidekick|roleName> <level>", "warning");
        return;
      }
      const { roleName, effort } = effortCommand;
      if (config.active?.mode === "fusion" && roleName === "lead") {
        config.active.lead.effort = effort;
        const resolved = await resolve(config.active.lead, ctx);
        if (!resolved.ok) {
          notify(ctx, resolved.hint, "warning");
          return;
        }
        pi.setThinkingLevel(resolved.effort as never);
        config.active.lead.effort = resolved.effort;
      } else if (config.active?.mode === "fusion" && roleName === "sidekick") {
        config.active.sidekick.effort = effort;
      } else if (config.active?.mode === "solo" && roleName === "lead") {
        config.active.model.effort = effort;
        const resolved = await resolve(config.active.model, ctx);
        if (!resolved.ok) {
          notify(ctx, resolved.hint, "warning");
          return;
        }
        pi.setThinkingLevel(resolved.effort as never);
        config.active.model.effort = resolved.effort;
      } else {
        const role = config.subagents.roles[roleName];
        if (!role) {
          notify(ctx, `Unknown role: ${roleName}`, "warning");
          return;
        }
        const modelRef = role.model ?? (
          config.active?.mode === "fusion" ? config.active.sidekick
            : config.active?.mode === "solo" ? config.active.model
              : currentModelRef(ctx)
        );
        if (modelRef) role.model = { ...modelRef, effort };
      }
      save(ctx);
      if (config.active?.mode === "fusion" && roleName === "lead") appendState(config.active);
      else if (config.active?.mode === "solo" && roleName === "lead") appendState(config.active);
      updateTools(ctx);
      return;
    }
    if (command === "off") {
      const current = currentModelRef(ctx);
      if (current) await applySolo(current, ctx);
      return;
    }
    if (command === "solo") {
      const key = args[1];
      if (!key) {
        await soloPicker(ctx);
        return;
      }
      const preset = config.soloPresets.find((item) => item.key === key);
      const ref = preset?.model ?? parseModelRef(key);
      if (!ref) {
        notify(ctx, "Usage: /fusion solo <presetKey|provider/model-id[:effort]>", "warning");
        return;
      }
      await applySolo(ref, ctx, preset ? { savePreset: preset.key } : {});
      return;
    }
    if (command === "pair") {
      if (args.length === 1) {
        await pairPicker(ctx);
        return;
      }
      const key = args[1];
      const preset = config.pairPresets.find((item) => item.key === key);
      if (preset && args.length === 2) {
        await applyFusion(preset.lead, preset.sidekick, ctx, { savePreset: preset.key });
        return;
      }
      const lead = parseModelRef(args[1]);
      const sidekickRef = parseModelRef(args[2] ?? "");
      if (!lead || !sidekickRef || args.length !== 3) {
        notify(ctx, "Usage: /fusion pair <pairKey> or /fusion pair <provider/model[:effort]> <provider/model[:effort]>", "warning");
        return;
      }
      await applyFusion(lead, sidekickRef, ctx);
      return;
    }
    notify(ctx, "Unknown Fusion command. Try /fusion for the selector or /fusion status.", "warning");
  };

  const tools = adapter.createTools({
    async sidekick(brief, invocation: FusionToolInvocation) {
      const ctx = invocation.ctx;
      currentContext = ctx;
      if (config.active?.mode !== "fusion") return { text: "Fusion mode is not active.", isError: true };
      const resolved = await resolve(config.active.sidekick, ctx);
      if (!resolved.ok) return { text: resolved.hint, isError: true };
      const names = pi.getAllTools().map((tool) => tool.name);
      const shell = names.includes("bash") ? "bash" : names.includes("powershell") ? "powershell" : undefined;
      const codingTools = allowedTools(["read", ...(shell ? [shell] : []), "edit", "write", "grep", "find", "ls"], names);
      return sidekick.run({
        cwd: ctx.cwd,
        piSessionId: ctx.sessionManager.getSessionId(),
        agentDir,
        sessionsDir: paths.sessions,
        model: resolved.model,
        modelRef: { ...config.active.sidekick, effort: resolved.effort },
        brief,
        tools: codingTools,
        trustedProject: ctx.isProjectTrusted(),
        timeoutSec: config.handoffTimeoutSec,
        signal: invocation.signal,
        onProgress: (message) => {
          ctx.ui.setStatus("fusion", `Fusion · sidekick ${message}`);
          invocation.onUpdate?.({ content: [{ type: "text", text: message }], details: undefined });
        },
        adapterContext: ctx,
      });
    },
    async subagent(roleName, task, background, invocation: FusionToolInvocation) {
      const ctx = invocation.ctx;
      currentContext = ctx;
      const role = config.subagents.roles[roleName];
      if (!role?.enabled) return { text: `Subagent role ${roleName} is not enabled.`, isError: true };
      const fallbackModel = config.active?.mode === "fusion"
        ? config.active.sidekick
        : config.active?.mode === "solo" ? config.active.model : currentModelRef(ctx);
      const modelRef = role.model ?? fallbackModel;
      if (!modelRef) return { text: "No model is selected for this subagent.", isError: true };
      const resolved = await resolve(modelRef, ctx);
      if (!resolved.ok) return { text: resolved.hint, isError: true };
      const available = pi.getAllTools().map((tool) => tool.name);
      const requested = [...role.tools];
      if (roleName === "tester") {
        if (!available.includes("bash") && available.includes("powershell")) {
          const index = requested.indexOf("bash");
          if (index >= 0) requested[index] = "powershell";
        }
      }
      const agentTools = allowedTools(requested, available);
      const id = randomBytes(5).toString("hex");
      const sessionFile = childSessionFile(
        paths.sessions,
        ctx.cwd,
        ctx.sessionManager.getSessionId(),
        `${roleName}-${id}`,
        resolved.model,
      );
      jobSpecs.set(id, {
        model: resolved.model,
        modelRef: { ...modelRef, effort: resolved.effort },
        tools: agentTools,
        systemPromptAppend: roleName in ROLE_PROMPTS ? ROLE_PROMPTS[roleName as keyof typeof ROLE_PROMPTS] : CUSTOM_ROLE_PROMPT,
        trustedProject: ctx.isProjectTrusted(),
        agentDir,
        cwd: ctx.cwd,
        context: ctx,
      });
      const result = await jobs.start({
        id,
        role: roleName,
        task,
        cwd: ctx.cwd,
        sessionFile,
        writable: role.writable,
        background,
        signal: invocation.signal,
        onProgress: background
          ? undefined
          : (message) => invocation.onUpdate?.({ content: [{ type: "text", text: message }], details: undefined }),
      });
      refreshUi(ctx);
      if (background) {
        return {
          text: `Subagent job ${result.job.id} is ${result.job.status}.`,
          details: { jobId: result.job.id, status: result.job.status },
        };
      }
      return {
        text: result.foregroundText ?? "",
        details: { jobId: result.job.id, usage: result.job.usage, status: result.job.status, tools: agentTools },
        isError: result.job.status === "failed" || result.job.status === "cancelled",
      };
    },
    async jobs(action, jobId, message, _invocation) {
      if (action === "list") {
        return {
          text: jobs.list().map((job) => `${job.id} ${job.role} ${job.status} ${job.progress}`).join("\n") || "No jobs.",
        };
      }
      if (!jobId) return { text: "A jobId is required for this action.", isError: true };
      if (action === "status") {
        const job = jobs.get(jobId);
        return job ? { text: `${jobLine(job)}\n${job.result ?? job.error ?? ""}`, details: job } : { text: `Unknown job ${jobId}.`, isError: true };
      }
      if (action === "cancel") {
        return { text: await jobs.cancel(jobId) ? `Cancelled job ${jobId}.` : `Job ${jobId} cannot be cancelled.` };
      }
      const resumed = await jobs.resume(jobId, message);
      return resumed ? { text: `Queued job ${jobId} for resume.` } : { text: `Job ${jobId} cannot be resumed.`, isError: true };
    },
  });
  for (const tool of tools) pi.registerTool(tool);

  pi.registerCommand("fusion", {
    description: "Configure Solo, Fusion, ChatGPT provider, subagents, and background jobs",
    handler: runCommand,
  });

  pi.on("session_start", async (_event, ctx) => {
    currentContext = ctx;
    if (lastWarning) {
      notify(ctx, lastWarning, "warning");
      lastWarning = undefined;
    }
    captureBaseTools();
    jobs.setMaxConcurrent(config.subagents.maxConcurrent);
    await applyRestoredState(ctx);
    updateTools(ctx);
  });

  pi.on("model_select", async (event: ModelSelectEvent, ctx) => {
    currentContext = ctx;
    if (ownModelChange || event.source === "restore") return;
    const next = {
      provider: event.model.provider,
      id: event.model.id,
      effort: (ctx.thinkingLevel as Effort | undefined) ?? "medium",
    };
    config.active = { mode: "solo", model: next };
    save(ctx);
    appendState(config.active);
    updateTools(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    currentContext = ctx;
    if (config.active?.mode === "fusion") {
      event.systemPromptOptions.sections["pi-fusion"] = LEAD_FUSION_PROMPT;
    }
    if (Object.values(config.subagents.roles).some((role) => role.enabled)) {
      event.systemPromptOptions.sections["pi-fusion-subagents"] = SUBAGENT_LEAD_PROMPT;
    }
  });

  pi.on("tool_call", (event, ctx) => {
    if (!LEAD_WRITE_TOOLS.has(event.toolName)) return;
    const holder = lock.inspect(ctx.cwd);
    if (holder && holder.agent !== "lead") {
      return {
        block: true,
        reason: `Workspace is locked by ${holder.agent}; wait for that agent to finish before writing.`,
      };
    }
  });

  pi.on("session_shutdown", async () => {
    await jobs.dispose();
    await sidekick.dispose();
  });
}
