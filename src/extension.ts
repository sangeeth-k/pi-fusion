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
  loadConfig,
  saveConfig,
  toggleRoleTool,
  validateConfig,
  type ActiveConfig,
  type Effort,
  type Favorite,
  type FusionConfig,
  type ModelRef,
  type RoleConfig,
} from "./config.ts";
import { allowedTools, childSessionFile } from "./agents.ts";
import {
  getArgumentCompletions,
  HANDOFF_TIMEOUT_OPTIONS,
  parseEffortCommand,
  swapFusion,
  timeoutForOption,
  toggleModeState,
} from "./commands.ts";
import { JobManager, type JobRecord } from "./jobs.ts";
import { WriterLock } from "./lock.ts";
import { appendLog } from "./log.ts";
import { clampEffort, parseModelRef, resolveRef, type ModelLike } from "./models.ts";
import { loadedEntryPath, resolveAgentDir, fusionPaths } from "./paths.ts";
import { LEAD_FUSION_PROMPT, SUBAGENT_LEAD_PROMPT, ROLE_PROMPTS, CUSTOM_ROLE_PROMPT } from "./prompts.ts";
import { createPiAdapter } from "./pi-adapter.ts";
import { SidekickManager } from "./sidekick.ts";
import type { ChildAgentSpec, FusionToolInvocation, UsageTotals } from "./runtime-types.ts";
import { formatCost, formatDuration, formatFooter, formatJobDetails, formatJobLine } from "./status.ts";
import { LEAD_ROLE, SIDEKICK_ROLE, SOLO_MODE } from "./ui-text.ts";

const LEAD_WRITE_TOOLS = new Set(["edit", "write", "bash", "powershell"]);
const FUSION_TOOL_NAMES = new Set(["fusion_sidekick", "fusion_subagent", "fusion_jobs"]);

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
  let handoffCount = 0;
  let handoffStartedAt = 0;
  let handoffProgress = "working";
  let activityTimer: ReturnType<typeof setInterval> | undefined;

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
      if (ctx) notify(ctx, `Could not save pi-fusion settings: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  const resolve = async (ref: ModelRef, ctx: ExtensionContext) => resolveRef(
    ref,
    (provider, id) => adapter.findModel(ctx, provider, id),
    (provider) => adapter.hasAuth(ctx, provider),
    (model) => adapter.supportedEfforts(model),
  );

  const selectModel = async (ctx: ExtensionContext, title: string): Promise<ModelLike | undefined> => {
    if (!ctx.hasUI) return undefined;
    const ready = adapter.listAvailableModels(ctx).sort((left, right) => (
      left.provider.localeCompare(right.provider)
      || (left.name ?? left.id).localeCompare(right.name ?? right.id)
    ));
    const all = adapter.listAllModels(ctx);
    const providers = [...new Set(all.map((model) => model.provider))].sort();
    const needsLogin = (await Promise.all(providers.map(async (provider) => (
      await adapter.hasAuth(ctx, provider) ? undefined : provider
    )))).filter((provider): provider is string => Boolean(provider));
    const options = ready.map((model) => `${model.name ?? model.id} · ${model.provider}/${model.id}`);
    const loginOption = "Show providers that need login…";
    if (needsLogin.length) options.push(loginOption);
    if (options.length === 0) {
      notify(ctx, "No models are available. Run /login to sign in to a provider.", "warning");
      return undefined;
    }
    while (true) {
      const selected = await ctx.ui.select(title, options);
      if (!selected) return undefined;
      if (selected === loginOption) {
        const loginChoices = needsLogin.map((provider) => `${provider} — run /login ${provider}`);
        const loginSelected = await ctx.ui.select("Providers that need login", loginChoices);
        const provider = loginChoices.indexOf(loginSelected ?? "");
        if (provider >= 0) {
          const name = needsLogin[provider];
          notify(ctx, `Run /login ${name} to sign in, then return here.`);
        }
        continue;
      }
      const index = options.indexOf(selected);
      if (index >= 0 && index < ready.length) return ready[index];
    }
  };

  const selectEffort = async (ctx: ExtensionContext, model: ModelLike, current: Effort): Promise<Effort | undefined> => {
    const levels = adapter.supportedEfforts(model);
    const clamped = clampEffort(model, current, (candidate) => adapter.supportedEfforts(candidate));
    if (!ctx.hasUI || levels.length < 2) return clamped;
    const selected = await ctx.ui.select(`Thinking effort for ${model.name ?? model.id}`, levels);
    return selected && levels.includes(selected as Effort) ? selected as Effort : undefined;
  };

  const displayModel = (ref: ModelRef, ctx: ExtensionContext): string => {
    const model = adapter.findModel(ctx, ref.provider, ref.id);
    return model?.name ?? ref.id;
  };

  const statusText = (ctx: ExtensionContext): string => {
    const running = jobs.list().filter((job) => job.status === "running").length;
    if (config.active?.mode === "fusion") {
      const lead = adapter.findModel(ctx, config.active.lead.provider, config.active.lead.id)
        ?? { provider: config.active.lead.provider, id: config.active.lead.id };
      const sidekickModel = adapter.findModel(ctx, config.active.sidekick.provider, config.active.sidekick.id)
        ?? { provider: config.active.sidekick.provider, id: config.active.sidekick.id };
      return formatFooter({
        mode: "fusion",
        lead: { model: lead, effort: config.active.lead.effort },
        sidekick: { model: sidekickModel, effort: config.active.sidekick.effort },
        jobsRunning: running,
        maxConcurrent: config.subagents.maxConcurrent,
      });
    }
    const active = config.active?.mode === "solo" ? config.active.model : currentModelRef(ctx);
    const soloModel = active
      ? adapter.findModel(ctx, active.provider, active.id) ?? { provider: active.provider, id: active.id }
      : undefined;
    return formatFooter({
      mode: "solo",
      solo: soloModel && active ? { model: soloModel, effort: active.effort } : undefined,
      jobsRunning: running,
      maxConcurrent: config.subagents.maxConcurrent,
    });
  };

  const jobLine = (job: JobRecord, now = Date.now()): string => (
    formatJobLine(job, jobSpecs.get(job.id)?.model.name ?? jobSpecs.get(job.id)?.model.id ?? "model", now)
  );

  const refreshActivity = (ctx: ExtensionContext) => {
    const now = Date.now();
    const runningJobs = jobs.list().filter((job) => job.status === "running");
    const lines: string[] = [];
    if (handoffCount > 0) {
      const ref = config.active?.mode === "fusion" ? config.active.sidekick : undefined;
      const modelName = ref ? displayModel(ref, ctx) : "model";
      const progress = handoffProgress.replace(/\s+/g, " ").slice(0, 60);
      lines.push(`Sidekick · ${modelName} · ${progress} · ${formatDuration(now - handoffStartedAt)}`);
    }
    const roleIndexes = new Map<string, number>();
    for (const job of runningJobs) {
      const index = roleIndexes.get(job.role) ?? 0;
      roleIndexes.set(job.role, index + 1);
      const spec = jobSpecs.get(job.id);
      const modelName = spec?.model.name ?? spec?.model.id ?? "model";
      const roleName = `${job.role.slice(0, 1).toUpperCase()}${job.role.slice(1)} #${index + 1}`;
      const progress = job.progress.replace(/\s+/g, " ").slice(0, 60);
      lines.push(`${roleName} · ${modelName} · ${progress} · ${formatDuration(now - job.createdAt)}`);
    }
    ctx.ui.setWidget("fusion-activity", lines.length ? lines : undefined);
    if (lines.length && !activityTimer) {
      activityTimer = setInterval(() => {
        if (currentContext) refreshActivity(currentContext);
      }, 1000);
      activityTimer.unref?.();
    } else if (!lines.length && activityTimer) {
      clearInterval(activityTimer);
      activityTimer = undefined;
    }
  };

  const refreshUi = (ctx: ExtensionContext) => {
    ctx.ui.setStatus("fusion", statusText(ctx));
    refreshActivity(ctx);
  };

  const captureBaseTools = () => {
    if (baseToolsCaptured) return;
    baseTools = pi.getActiveTools().filter((name) => !FUSION_TOOL_NAMES.has(name));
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
    options: { record?: boolean; persist?: boolean } = {},
  ): Promise<boolean> => {
    const choice = await resolve(ref, ctx);
    if (!choice.ok) {
      notify(ctx, choice.hint, "warning");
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
      notify(ctx, `This model is unavailable. Run /login ${ref.provider} to sign in.`, "warning");
      return false;
    }
    const effort = choice.effort;
    pi.setThinkingLevel(effort as never);
    const selectedRef = { ...ref, effort };
    config.active = { mode: "solo", model: selectedRef };
    config.lastSolo = { ...selectedRef };
    config.onboarded = true;
    if (options.persist !== false) save(ctx);
    if (options.record !== false) appendState(config.active);
    updateTools(ctx);
    return true;
  };

  const applyFusion = async (
    leadRef: ModelRef,
    sidekickRef: ModelRef,
    ctx: ExtensionContext,
    options: { record?: boolean; persist?: boolean } = {},
  ): Promise<boolean> => {
    const leadChoice = await resolve(leadRef, ctx);
    if (!leadChoice.ok) {
      notify(ctx, leadChoice.hint, "warning");
      return false;
    }
    const sidekickChoice = await resolve(sidekickRef, ctx);
    if (!sidekickChoice.ok) {
      notify(ctx, sidekickChoice.hint, "warning");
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
      notify(ctx, `This model is unavailable. Run /login ${leadRef.provider} to sign in.`, "warning");
      return false;
    }
    pi.setThinkingLevel(leadChoice.effort as never);
    config.active = {
      mode: "fusion",
      lead: { ...leadRef, effort: leadChoice.effort },
      sidekick: { ...sidekickRef, effort: sidekickChoice.effort },
    };
    config.onboarded = true;
    config.lastFusion = { lead: { ...config.active.lead }, sidekick: { ...config.active.sidekick } };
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

  const refFor = (model: ModelLike, effort: Effort): ModelRef => ({
    provider: model.provider,
    id: model.id,
    effort,
  });

  const defaultSoloLabel = (ref: ModelRef, ctx: ExtensionContext) => displayModel(ref, ctx);
  const defaultFusionLabel = (lead: ModelRef, sidekickModel: ModelRef, ctx: ExtensionContext) => (
    `${displayModel(lead, ctx)} + ${displayModel(sidekickModel, ctx)}`
  );

  const askFavorite = async (
    kind: "solo" | "fusion",
    labelDefault: string,
    ctx: ExtensionContext,
  ): Promise<{ key: string; label: string; kind: "solo" | "fusion" } | null | undefined> => {
    if (!ctx.hasUI) return null;
    const decision = await ctx.ui.select("Save this as a favorite?", ["Yes", "No"]);
    if (decision === undefined) return undefined;
    if (decision !== "Yes") return null;
    const entered = await ctx.ui.input("Favorite label:", labelDefault);
    if (entered === undefined) return undefined;
    const label = entered.trim() || labelDefault;
    return { key: `favorite-${randomBytes(4).toString("hex")}`, label, kind };
  };

  const addFavorite = (favorite: Favorite, ctx: ExtensionContext) => {
    config.favorites.push(favorite);
    save(ctx);
    notify(ctx, `Saved ${favorite.label} as a favorite.`);
  };

  const pickSolo = async (ctx: ExtensionContext): Promise<ModelRef | undefined> => {
    const model = await selectModel(ctx, "Choose a Solo model");
    if (!model) return undefined;
    const effort = await selectEffort(ctx, model, "high");
    return effort ? refFor(model, effort) : undefined;
  };

  const soloPicker = async (ctx: ExtensionContext) => {
    const ref = await pickSolo(ctx);
    if (!ref) return;
    if (!await applySolo(ref, ctx)) return;
    config.lastSolo = { ...ref };
    const saveChoice = await askFavorite("solo", defaultSoloLabel(ref, ctx), ctx);
    if (saveChoice) addFavorite({ ...saveChoice, kind: "solo", model: ref }, ctx);
  };

  const pickFusion = async (ctx: ExtensionContext): Promise<{ lead: ModelRef; sidekick: ModelRef } | undefined> => {
    const leadModel = await selectModel(ctx, "Choose the lead model — talks with you, plans, reviews");
    if (!leadModel) return undefined;
    const leadEffort = await selectEffort(ctx, leadModel, "high");
    if (!leadEffort) return undefined;
    const sidekickModel = await selectModel(ctx, "Choose the sidekick model");
    if (!sidekickModel) return undefined;
    const sidekickEffort = await selectEffort(ctx, sidekickModel, "high");
    if (!sidekickEffort) return undefined;
    return { lead: refFor(leadModel, leadEffort), sidekick: refFor(sidekickModel, sidekickEffort) };
  };

  const pairPicker = async (ctx: ExtensionContext) => {
    const pair = await pickFusion(ctx);
    if (!pair) return;
    if (!await applyFusion(pair.lead, pair.sidekick, ctx)) return;
    const saveChoice = await askFavorite("fusion", defaultFusionLabel(pair.lead, pair.sidekick, ctx), ctx);
    if (saveChoice) addFavorite({ ...saveChoice, kind: "fusion", lead: pair.lead, sidekick: pair.sidekick }, ctx);
  };

  const onboard = async (ctx: ExtensionContext) => {
    if (adapter.listAvailableModels(ctx).length === 0) {
      notify(ctx, "No signed-in models yet. Run /login to sign in to a provider, then run /fusion again.", "warning");
      return;
    }
    const intro = await ctx.ui.select(
      "Welcome to pi-fusion",
      [`${LEAD_ROLE} ${SIDEKICK_ROLE}`, "Continue"],
    );
    if (!intro) return;
    const pair = await pickFusion(ctx);
    if (!pair) return;
    const saveChoice = await askFavorite("fusion", defaultFusionLabel(pair.lead, pair.sidekick, ctx), ctx);
    if (saveChoice === undefined) return;
    if (!await applyFusion(pair.lead, pair.sidekick, ctx, { persist: false, record: false })) return;
    if (saveChoice) config.favorites.push({ ...saveChoice, kind: "fusion", lead: pair.lead, sidekick: pair.sidekick });
    config.onboarded = true;
    save(ctx);
    if (config.active) appendState(config.active);
  };

  const favoriteReadiness = async (favorite: Favorite, ctx: ExtensionContext): Promise<string> => {
    const refs = favorite.kind === "solo" ? [favorite.model] : [favorite.lead, favorite.sidekick];
    for (const ref of refs) {
      if (!await adapter.hasAuth(ctx, ref.provider)) return `needs /login ${ref.provider}`;
      if (!adapter.findModel(ctx, ref.provider, ref.id)) return "model unavailable";
    }
    return "ready";
  };

  const favoritePicker = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      const labels = await Promise.all(config.favorites.map(async (favorite) => (
        `${favorite.label} — ${await favoriteReadiness(favorite, ctx)}`
      )));
      notify(ctx, labels.join("\n") || "No favorites yet.");
      return;
    }
    const labels = await Promise.all(config.favorites.map(async (favorite) => (
      `${favorite.label} — ${await favoriteReadiness(favorite, ctx)}`
    )));
    const removeOption = "Remove a favorite";
    const selected = await ctx.ui.select("Favorites", [...labels, removeOption]);
    if (!selected) return;
    if (selected === removeOption) {
      if (!config.favorites.length) {
        notify(ctx, "No favorites to remove.");
        return;
      }
      const removeLabels = config.favorites.map((favorite) => `${favorite.label} · ${favorite.key}`);
      const removeSelected = await ctx.ui.select("Choose a favorite to remove", removeLabels);
      const index = removeLabels.indexOf(removeSelected ?? "");
      if (index < 0) return;
      const [removed] = config.favorites.splice(index, 1);
      save(ctx);
      notify(ctx, `Removed ${removed.label}.`);
      return;
    }
    const index = labels.indexOf(selected);
    if (index < 0) return;
    const favorite = config.favorites[index];
    if (favorite.kind === "solo") await applySolo(favorite.model, ctx);
    else await applyFusion(favorite.lead, favorite.sidekick, ctx);
  };

  const toggleMode = async (ctx: ExtensionContext) => {
    currentContext = ctx;
    const transition = toggleModeState(config.active, config.lastFusion, currentModelRef(ctx));
    if (transition.needsPair) {
      if (!ctx.hasUI) {
        notify(ctx, "Choose a lead and sidekick with /fusion pair before switching to Fusion.");
      } else if (!config.onboarded) {
        await onboard(ctx);
      } else {
        await pairPicker(ctx);
      }
      return;
    }
    if (transition.active?.mode === "solo") {
      const priorPair = transition.lastFusion;
      if (await applySolo(transition.active.model, ctx)) {
        config.lastFusion = priorPair;
        save(ctx);
      }
    } else if (transition.active?.mode === "fusion") {
      await applyFusion(transition.active.lead, transition.active.sidekick, ctx);
    }
  };

  const swapRoles = async (ctx: ExtensionContext) => {
    if (handoffCount > 0) {
      notify(ctx, "Cannot swap roles while the sidekick is working.", "warning");
      return;
    }
    const swapped = swapFusion(config.active);
    if (!swapped) {
      notify(ctx, "Swap lead and sidekick is available only in Fusion mode.", "warning");
      return;
    }
    if (await applyFusion(swapped.lead, swapped.sidekick, ctx)) {
      notify(ctx, `Lead is now ${displayModel(swapped.lead, ctx)}, sidekick is now ${displayModel(swapped.sidekick, ctx)}.`);
    }
  };

  const subagentSettings = async (args: string[], ctx: ExtensionCommandContext) => {
    if (args[0] === "max") {
      const value = Number(args[1]);
      if (!Number.isInteger(value) || value < 1 || value > 16) {
        notify(ctx, "Usage: /fusion subagents max <n>  e.g. /fusion subagents max 4", "warning");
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
    const roleName = selected;
    const current = config.subagents.roles[roleName];
    if (!current) return;
    const saveRole = (role: RoleConfig) => {
      config.subagents.roles[roleName] = role;
      config = validateConfig(config);
      save(ctx);
      updateTools(ctx);
    };
    const inheritedModel = () => config.active?.mode === "fusion"
      ? config.active.sidekick
      : config.active?.mode === "solo" ? config.active.model : currentModelRef(ctx);
    const toolDescriptions: Record<string, string> = {
      read: "read files",
      grep: "search text",
      find: "find files",
      ls: "list directories",
      edit: "edit files",
      write: "create files",
      bash: "run shell commands",
      powershell: "run shell commands",
    };
    while (true) {
      const role = config.subagents.roles[roleName];
      const enabledOption = `Enabled ${role.enabled ? "on" : "off"}`;
      const action = await ctx.ui.select(`${roleName} role`, ["Model", "Effort", "Tools", enabledOption, "Back"]);
      if (!action || action === "Back") return;
      if (action === "Model") {
        const defaultOption = config.active?.mode === "fusion"
          ? "Use the sidekick's model (default)"
          : "Use the current model";
        const choice = await ctx.ui.select(`${roleName} model`, [defaultOption, "Choose a model…"]);
        if (!choice) continue;
        if (choice === defaultOption) {
          saveRole({ ...role, model: null });
          continue;
        }
        const model = await selectModel(ctx, `Choose a model for ${roleName}`);
        if (!model) continue;
        const effort = role.model?.effort ?? inheritedModel()?.effort ?? "high";
        saveRole({ ...role, model: refFor(model, clampEffort(model, effort, (candidate) => adapter.supportedEfforts(candidate))) });
        continue;
      }
      if (action === "Effort") {
        const ref = role.model ?? inheritedModel();
        if (!ref) {
          notify(ctx, "Choose a model before setting its effort.", "warning");
          continue;
        }
        const model = adapter.findModel(ctx, ref.provider, ref.id);
        if (!model) {
          notify(ctx, `Run /login ${ref.provider} to sign in, then choose this model again.`, "warning");
          continue;
        }
        const effort = await selectEffort(ctx, model, ref.effort);
        if (effort) saveRole({ ...role, model: { ...ref, effort } });
        continue;
      }
      if (action === "Tools") {
        const tools = ["read", "grep", "find", "ls", "edit", "write", "bash", "powershell"];
        while (true) {
          const currentRole = config.subagents.roles[roleName];
          const toolOptions = tools.map((tool) => (
            `${currentRole.tools.includes(tool) ? "[x]" : "[ ]"} ${tool} — ${toolDescriptions[tool]}`
          ));
          const choice = await ctx.ui.select(`${roleName} tools`, [...toolOptions, "Done"]);
          if (!choice || choice === "Done") break;
          const index = toolOptions.indexOf(choice);
          if (index < 0) continue;
          const tool = tools[index];
          const enabling = !currentRole.tools.includes(tool);
          if (enabling && (tool === "edit" || tool === "write") && !currentRole.writable) {
            const confirmed = await ctx.ui.confirm(
              "Enable file changes?",
              "This role will be able to change files and must take the workspace writer lock",
            );
            if (!confirmed) continue;
          }
          if (enabling && (tool === "bash" || tool === "powershell")
            && (roleName === "explorer" || roleName === "reviewer")) {
            const confirmed = await ctx.ui.confirm(
              "Enable shell access?",
              "This role will be able to run shell commands and must take the workspace writer lock.",
            );
            if (!confirmed) continue;
          }
          saveRole(toggleRoleTool(roleName, currentRole, tool, enabling));
        }
        continue;
      }
      if (action === enabledOption) {
        saveRole({ ...role, enabled: !role.enabled });
      }
    }
  };

  const showFavorites = async (ctx: ExtensionCommandContext) => {
    await favoritePicker(ctx);
  };

  const agentUsageLines = (ctx: ExtensionContext): string[] => {
    const entries = ctx.sessionManager.getEntries();
    const totals = new Map<string, { input: number; output: number; cost: number }>();
    for (const entry of entries) {
      if (entry.type === "message" && entry.message.role === "assistant") {
        const agent = config.active?.mode === "fusion" ? "lead" : "solo";
        const total = totals.get(agent) ?? { input: 0, output: 0, cost: 0 };
        total.input += entry.message.usage.input;
        total.output += entry.message.usage.output;
        total.cost += entry.message.usage.cost.total;
        totals.set(agent, total);
        continue;
      }
      if (entry.type !== "usage" || !entry.kind.startsWith("fusion-")) continue;
      const agent = `${entry.kind.replace("fusion-", "")}${entry.note ? ` (${entry.note})` : ""}`;
      const total = totals.get(agent) ?? { input: 0, output: 0, cost: 0 };
      total.input += entry.usage.input;
      total.output += entry.usage.output;
      total.cost += entry.usage.cost.total;
      totals.set(agent, total);
    }
    if (!totals.size) return ["Agent usage: none"];
    return [
      "Agent usage:",
      ...[...totals.entries()].map(([agent, total]) => (
        `${agent} · input ${total.input} · output ${total.output} · ${formatCost(total.cost)}`
      )),
    ];
  };

  const statusLines = (ctx: ExtensionContext): string[] => {
    const lines = [`Mode: ${config.active?.mode === "fusion" ? "Fusion" : "Solo"}`];
    if (config.active?.mode === "fusion") {
      const lead = adapter.findModel(ctx, config.active.lead.provider, config.active.lead.id);
      const sidekickModel = adapter.findModel(ctx, config.active.sidekick.provider, config.active.sidekick.id);
      lines.push(
        `Lead: ${lead?.name ?? config.active.lead.id} · provider ${config.active.lead.provider} · effort ${config.active.lead.effort} · ${LEAD_ROLE}`,
        `Sidekick: ${sidekickModel?.name ?? config.active.sidekick.id} · provider ${config.active.sidekick.provider} · effort ${config.active.sidekick.effort} · ${SIDEKICK_ROLE}`,
      );
    } else {
      const ref = config.active?.mode === "solo" ? config.active.model : currentModelRef(ctx);
      if (ref) {
        const model = adapter.findModel(ctx, ref.provider, ref.id);
        lines.push(`Model: ${model?.name ?? ref.id} · provider ${ref.provider} · effort ${ref.effort} · ${SOLO_MODE}`);
      } else {
        lines.push(`Model: no model · ${SOLO_MODE}`);
      }
    }
    const providers = [...new Set(adapter.listAvailableModels(ctx).map((model) => model.provider))].sort();
    lines.push(`Signed-in providers: ${providers.join(", ") || "none"}`);
    const allJobs = jobs.list();
    lines.push("Jobs:");
    lines.push(...(allJobs.length
      ? allJobs.map((job) => `${jobLine(job)} · ${job.usage.input} in / ${job.usage.output} out tokens`)
      : ["No jobs"]));
    lines.push(...agentUsageLines(ctx));
    return lines;
  };

  const showJobDetails = async (initialJob: JobRecord, ctx: ExtensionContext) => {
    let job = initialJob;
    while (true) {
      const modelName = jobSpecs.get(job.id)?.model.name ?? jobSpecs.get(job.id)?.model.id ?? "model";
      const detailLines = formatJobDetails(job, modelName).split("\n");
      const action = await ctx.ui.select(`Job #${job.id}`, [...detailLines, "Cancel", "Resume", "View full result", "Back"]);
      if (!action || action === "Back") return;
      if (action === "Cancel") {
        const cancelled = await jobs.cancel(job.id);
        notify(ctx, cancelled ? `Cancelled job #${job.id}.` : `Job #${job.id} cannot be cancelled.`);
      } else if (action === "Resume") {
        const message = await ctx.ui.input("Resume message:", "Continue from where you stopped.");
        if (message === undefined) continue;
        const resumed = await jobs.resume(job.id, message || undefined);
        notify(ctx, resumed ? `Queued job #${job.id} for resume.` : `Job #${job.id} cannot be resumed.`);
      } else if (action === "View full result") {
        notify(ctx, job.result ?? job.error ?? "No result is available yet.");
      }
      job = jobs.get(job.id) ?? job;
      refreshUi(ctx);
    }
  };

  const showJobs = async (ctx: ExtensionCommandContext) => {
    const availableJobs = jobs.list();
    if (!availableJobs.length) {
      notify(ctx, "No subagent jobs in this session.");
      return;
    }
    const labels = availableJobs.map((job) => jobLine(job));
    if (!ctx.hasUI) {
      notify(ctx, labels.join("\n"));
      return;
    }
    const selected = await ctx.ui.select("Subagent jobs", labels);
    const index = labels.indexOf(selected ?? "");
    if (index >= 0) await showJobDetails(availableJobs[index], ctx);
  };

  const showStatus = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      notify(ctx, statusLines(ctx).join("\n"));
      return;
    }
    const swapOption = "Swap lead and sidekick";
    while (true) {
      const currentLines = statusLines(ctx);
      const currentJobs = jobs.list();
      const jobLabels = currentJobs.map((job) => jobLine(job));
      const actions = [...(config.active?.mode === "fusion" ? [swapOption] : []), "Close"];
      const selected = await ctx.ui.select("pi-fusion status", [...currentLines, ...jobLabels, ...actions]);
      if (!selected || selected === "Close") return;
      if (selected === swapOption) {
        await swapRoles(ctx);
        continue;
      }
      const jobIndex = jobLabels.indexOf(selected);
      if (jobIndex >= 0) {
        await showJobDetails(currentJobs[jobIndex], ctx);
        continue;
      }
    }
  };

  const showStats = async (ctx: ExtensionContext) => {
    await showStatus(ctx);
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
      if (!config.onboarded) {
        await onboard(ctx);
        return;
      }
      const fusionOption = `Fusion — lead + sidekick — ${LEAD_ROLE} ${SIDEKICK_ROLE}`;
      const soloOption = `Solo — one model — ${SOLO_MODE}`;
      const swapOption = "Swap lead and sidekick";
      const options = [fusionOption, soloOption];
      if (config.active?.mode === "fusion") options.push(swapOption);
      options.push("Favorites", "Subagents", "Settings", "Status");
      const choice = await ctx.ui.select("pi-fusion", options);
      if (choice === fusionOption) await pairPicker(ctx);
      else if (choice === soloOption) await soloPicker(ctx);
      else if (choice === swapOption) await swapRoles(ctx);
      else if (choice === "Favorites") await favoritePicker(ctx);
      else if (choice === "Subagents") await subagentSettings([], ctx);
      else if (choice === "Status") await showStatus(ctx);
      else if (choice === "Settings") {
        const setting = await ctx.ui.select("pi-fusion settings", ["Lead tools", "Handoff timeout", "Keyboard shortcuts", "Back"]);
        if (setting === "Lead tools") {
          const selectedTools = await ctx.ui.select("Lead tools", ["full", "read-only"]);
          if (selectedTools === "full" || selectedTools === "read-only") {
            config.leadTools = selectedTools;
            save(ctx);
            updateTools(ctx);
          }
        } else if (setting === "Handoff timeout") {
          const labels = [...HANDOFF_TIMEOUT_OPTIONS.map((option) => option.label), "Custom…"];
          const selected = await ctx.ui.select("Handoff timeout", labels);
          if (!selected) return;
          let seconds = timeoutForOption(selected);
          if (selected === "Custom…") {
            const value = await ctx.ui.input("Handoff timeout in minutes:", String(config.handoffTimeoutSec / 60));
            if (value === undefined) return;
            const minutes = Number(value);
            if (Number.isFinite(minutes) && minutes > 0) seconds = Math.round(minutes * 60);
            else notify(ctx, "Enter a timeout greater than zero minutes.", "warning");
          }
          if (seconds) {
            config.handoffTimeoutSec = seconds;
            save(ctx);
          }
        } else if (setting === "Keyboard shortcuts") {
          const toggleModeKey = await ctx.ui.input("Toggle mode shortcut:", config.shortcuts.toggleMode);
          if (toggleModeKey === undefined || !toggleModeKey.trim()) {
            if (toggleModeKey !== undefined) notify(ctx, "Shortcut keys cannot be empty.", "warning");
            return;
          }
          const swapRolesKey = await ctx.ui.input("Swap roles shortcut:", config.shortcuts.swapRoles);
          if (swapRolesKey === undefined || !swapRolesKey.trim()) {
            if (swapRolesKey !== undefined) notify(ctx, "Shortcut keys cannot be empty.", "warning");
            return;
          }
          config.shortcuts = { toggleMode: toggleModeKey.trim(), swapRoles: swapRolesKey.trim() };
          save(ctx);
          notify(ctx, "Keyboard shortcuts saved. Run /reload to activate them.");
        }
      }
      return;
    }

    if (command === "status") {
      await showStatus(ctx);
      return;
    }
    if (command === "path") {
      notify(ctx, entryPath);
      pi.sendMessage({ customType: "pi-fusion-path", content: entryPath, display: true }, { triggerTurn: false });
      if (!ctx.hasUI) process.stdout.write(`${entryPath}\n`);
      return;
    }
    if (command === "stats") {
      await showStats(ctx);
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
        notify(ctx, "Usage: /fusion lead-tools <full|read-only>  e.g. /fusion lead-tools read-only", "warning");
        return;
      }
      config.leadTools = value;
      save(ctx);
      updateTools(ctx);
      notify(ctx, `Lead tools set to ${value}.`);
      return;
    }
    if (command === "swap") {
      await swapRoles(ctx);
      return;
    }
    if (command === "mode") {
      await toggleMode(ctx);
      return;
    }
    if (command === "timeout") {
      const minutes = Number(args[1]);
      if (args.length !== 2 || !Number.isFinite(minutes) || minutes <= 0) {
        notify(ctx, "Usage: /fusion timeout <minutes>  e.g. /fusion timeout 30", "warning");
        return;
      }
      config.handoffTimeoutSec = Math.round(minutes * 60);
      save(ctx);
      notify(ctx, `Handoff timeout set to ${formatDuration(config.handoffTimeoutSec * 1000)}.`);
      return;
    }
    if (command === "effort") {
      const effortCommand = parseEffortCommand(args[1], args[2]);
      if (!effortCommand || args.length !== 3) {
        notify(ctx, "Usage: /fusion effort <lead|sidekick|role> <level>  e.g. /fusion effort lead high", "warning");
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
    if (command === "solo") {
      const key = args[1];
      if (!key) {
        await soloPicker(ctx);
        return;
      }
      const favorite = config.favorites.find((item) => item.key === key && item.kind === "solo");
      const ref = favorite?.kind === "solo" ? favorite.model : parseModelRef(key);
      if (!ref) {
        notify(ctx, "Usage: /fusion solo <favorite|provider/model[:effort]>  e.g. /fusion solo provider/model:high", "warning");
        return;
      }
      if (favorite) {
        await applySolo(ref, ctx);
        return;
      }
      if (!await applySolo(ref, ctx)) return;
      const saveChoice = await askFavorite("solo", defaultSoloLabel(ref, ctx), ctx);
      if (saveChoice) addFavorite({ ...saveChoice, kind: "solo", model: ref }, ctx);
      return;
    }
    if (command === "pair") {
      if (args.length === 1) {
        await pairPicker(ctx);
        return;
      }
      const key = args[1];
      const favorite = config.favorites.find((item) => item.key === key && item.kind === "fusion");
      if (favorite?.kind === "fusion" && args.length === 2) {
        await applyFusion(favorite.lead, favorite.sidekick, ctx);
        return;
      }
      const lead = parseModelRef(args[1]);
      const sidekickRef = parseModelRef(args[2] ?? "");
      if (!lead || !sidekickRef || args.length !== 3) {
        notify(ctx, "Usage: /fusion pair <favorite> or <lead> <sidekick>  e.g. /fusion pair provider/lead:high provider/helper:medium", "warning");
        return;
      }
      if (!await applyFusion(lead, sidekickRef, ctx)) return;
      const saveChoice = await askFavorite("fusion", defaultFusionLabel(lead, sidekickRef, ctx), ctx);
      if (saveChoice) {
        addFavorite({ ...saveChoice, kind: "fusion", lead, sidekick: sidekickRef }, ctx);
      }
      return;
    }
    notify(ctx, "Unknown pi-fusion command. Try /fusion for the menu or /fusion status.", "warning");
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
      handoffCount += 1;
      if (handoffCount === 1) {
        handoffStartedAt = Date.now();
        handoffProgress = "working";
        ctx.ui.setWorkingMessage("Sidekick working…");
      }
      refreshUi(ctx);
      try {
        return await sidekick.run({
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
            handoffProgress = message;
            refreshUi(ctx);
            invocation.onUpdate?.({ content: [{ type: "text", text: message }], details: undefined });
          },
          adapterContext: ctx,
        });
      } finally {
        handoffCount = Math.max(0, handoffCount - 1);
        if (handoffCount === 0) ctx.ui.setWorkingMessage("");
        refreshUi(ctx);
      }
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
        onProgress: (message) => {
          refreshUi(ctx);
          if (!background) invocation.onUpdate?.({ content: [{ type: "text", text: message }], details: undefined });
        },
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
    description: "Set up pi-fusion, choose models, and manage subagents and jobs",
    handler: runCommand,
    getArgumentCompletions: (prefix) => getArgumentCompletions(
      prefix,
      config.favorites,
      Object.keys(config.subagents.roles),
    ),
  });

  pi.registerShortcut(config.shortcuts.toggleMode as never, {
    description: "Toggle between Solo and Fusion",
    handler: async (ctx: ExtensionContext) => toggleMode(ctx),
  });
  pi.registerShortcut(config.shortcuts.swapRoles as never, {
    description: "Swap lead and sidekick",
    handler: async (ctx: ExtensionContext) => swapRoles(ctx),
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
    config.lastSolo = { ...next };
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

  pi.on("session_shutdown", async (_event, ctx) => {
    if (activityTimer) clearInterval(activityTimer);
    activityTimer = undefined;
    ctx.ui.setWidget("fusion-activity", undefined);
    ctx.ui.setStatus("fusion", undefined);
    await jobs.dispose();
    await sidekick.dispose();
  });
}
