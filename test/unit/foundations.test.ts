import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  defaultConfig,
  loadConfig,
  saveConfig,
  stripCredentialProperties,
  toggleRoleTool,
  validateConfig,
} from "../../src/config.ts";
import { clampEffort, parseModelRef, resolveRef, supportedEfforts } from "../../src/models.ts";
import { loadedEntryPath, projectKey, resolveAgentDir } from "../../src/paths.ts";
import { formatCost, formatFooter, formatJobDetails } from "../../src/status.ts";
import {
  getArgumentCompletions,
  HANDOFF_TIMEOUT_OPTIONS,
  parseEffortCommand,
  swapFusion,
  timeoutForOption,
  toggleModeState,
} from "../../src/commands.ts";
import { providerHasAuth } from "../../src/provider-auth.ts";
import { recordMentionsPath } from "../helpers/rpc-record.ts";

const catalogPath = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "catalog.json");

function withTempDirectory(run: (directory: string) => void): void {
  const directory = mkdtempSync(join(os.tmpdir(), "pi-fusion unit Prüfung "));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("agent directory precedence, tilde expansion, and Windows paths", () => {
  const home = join(os.tmpdir(), "pi-fusion home");
  const ignored = join(os.tmpdir(), "ignored agent dir");
  const custom = join(os.tmpdir(), "custom", "fusion");
  const absolute = join(os.tmpdir(), "Prüfung 测试 dir");
  assert.equal(
    resolveAgentDir(["--agent-dir", "~/Prüfung 测试 dir"], { PI_CODING_AGENT_DIR: ignored }, home),
    join(home, "Prüfung 测试 dir"),
  );
  assert.equal(
    resolveAgentDir([`--agent-dir=${custom}`], { PI_CODING_AGENT_DIR: ignored }, home),
    custom,
  );
  assert.equal(
    resolveAgentDir([], { PI_CODING_AGENT_DIR: "~/profile" }, home),
    join(home, "profile"),
  );
  assert.equal(resolveAgentDir([], {}, home), join(home, ".pi", "agent"));
  assert.equal(resolveAgentDir(["--agent-dir", absolute], {}, home), absolute);
  assert.equal(
    resolveAgentDir(["--agent-dir", String.raw`C:\Users\Zoë\Fusion dir`], {}, String.raw`C:\Home`, path.win32),
    String.raw`C:\Users\Zoë\Fusion dir`,
  );
  assert.equal(
    resolveAgentDir(["--agent-dir=~\\Prüfung 测试"], {}, String.raw`C:\Home`, path.win32),
    String.raw`C:\Home\Prüfung 测试`,
  );
});

test("RPC path matching handles escaped Windows paths", () => {
  const target = String.raw`C:\a b\index.ts`;
  const record = { data: { text: "C:\\a b\\index.ts" } };
  assert.equal(JSON.stringify(record).includes(target), false);
  assert.equal(recordMentionsPath(record, target), true);
});

test("loaded entry path and project key are absolute and stable", () => {
  const entry = loadedEntryPath();
  assert.equal(path.isAbsolute(entry), true);
  assert.equal(path.basename(entry), "index.ts");
  const key = projectKey(process.cwd());
  assert.match(key, /^[A-Za-z0-9._-]+-[a-f0-9]{16}$/);
});

test("provider auth treats unresolved registry keys as unavailable", async () => {
  const registry = {
    getProviderAuthStatus() {
      return { configured: true };
    },
    async getProviderAuth() {
      throw new Error("auth value could not be resolved");
    },
  };
  assert.equal(await providerHasAuth(registry, "fake"), false);
});

test("provider-neutral defaults and validation clamp role policy", () => {
  const defaults = defaultConfig();
  assert.equal(defaults.leadTools, "full");
  assert.equal(defaults.handoffTimeoutSec, 1800);
  assert.equal(defaults.subagents.maxConcurrent, 5);
  assert.equal(defaults.version, 3);
  assert.deepEqual(defaults.favorites, []);
  assert.equal(defaults.onboarded, false);
  assert.deepEqual(defaults.shortcuts, { toggleMode: "alt+f", swapRoles: "alt+s" });

  const config = validateConfig({
    subagents: {
      maxConcurrent: 100,
      roles: {
        explorer: { enabled: true, writable: false, tools: ["read", "bash", "edit", "write"] },
        tester: { enabled: true, writable: false, tools: ["read", "bash", "powershell", "edit", "write"] },
        custom: { enabled: true, writable: true, tools: ["read", "edit", "bash"] },
      },
    },
  });
  assert.equal(config.subagents.maxConcurrent, 16);
  assert.deepEqual(config.subagents.roles.explorer.tools, ["read"]);
  assert.deepEqual(config.subagents.roles.tester.tools, ["read", "bash", "powershell"]);
  assert.deepEqual(config.subagents.roles.custom.tools, ["read", "edit", "bash"]);
  assert.deepEqual(config.favorites, []);
  assert.equal(validateConfig({ subagents: { maxConcurrent: 0 } }).subagents.maxConcurrent, 1);
  assert.deepEqual(
    validateConfig({
      subagents: { roles: { reviewer: { enabled: true, model: null, writable: false, tools: ["read", "edit", "write", "bash", "powershell"] } } },
    }).subagents.roles.reviewer.tools,
    ["read"],
  );
});

test("v1 and v2 migration keeps only favorited presets and drops preset collections", () => {
  const legacy = {
    version: 1,
    soloPresets: [
      { key: "solo-one", label: "Solo One", model: { provider: "provider-a", id: "model-a", effort: "xhigh" } },
      { key: "solo-two", label: "Solo Two", model: { provider: "provider-b", id: "model-b", effort: "low" } },
    ],
    pairPresets: [{
      key: "pair-one",
      label: "Pair One",
      lead: { provider: "provider-a", id: "model-a", effort: "high" },
      sidekick: { provider: "provider-b", id: "model-b", effort: "medium" },
    }],
    favorites: ["solo-one", "pair-one"],
    active: { mode: "solo", model: { provider: "provider-c", id: "active-model", effort: "high" } },
    subagents: {
      roles: {
        custom: {
          enabled: true,
          writable: true,
          tools: ["read"],
          model: { provider: "provider-d", id: "role-model", effort: "low" },
        },
      },
    },
  };
  const migrated = validateConfig(legacy);
  assert.equal(migrated.version, 3);
  assert.deepEqual(migrated.favorites, [
    { key: "solo-one", label: "Solo One", kind: "solo", model: { provider: "provider-a", id: "model-a", effort: "xhigh" } },
    { key: "pair-one", label: "Pair One", kind: "fusion", lead: { provider: "provider-a", id: "model-a", effort: "high" }, sidekick: { provider: "provider-b", id: "model-b", effort: "medium" } },
  ]);
  assert.equal(migrated.onboarded, true);
  assert.deepEqual(migrated.active, { mode: "solo", model: { provider: "provider-c", id: "active-model", effort: "high" } });
  assert.equal(migrated.subagents.roles.custom.model?.provider, "provider-d");

  const { version: _version, ...unversioned } = legacy;
  const migratedUnversioned = validateConfig(unversioned);
  assert.deepEqual(migratedUnversioned.favorites, migrated.favorites);
});

test("version 2 migration keeps only explicitly favorited refs", () => {
  const config = validateConfig({
    version: 2,
    soloPresets: [
      { key: "saved", label: "Saved", model: { provider: "custom", id: "model", effort: "medium" } },
      { key: "not-saved", label: "Not saved", model: { provider: "other", id: "model", effort: "low" } },
    ],
    pairPresets: [{
      key: "pair",
      label: "Pair",
      lead: { provider: "custom", id: "lead", effort: "high" },
      sidekick: { provider: "custom", id: "sidekick", effort: "medium" },
    }],
    favorites: ["saved"],
  });
  assert.deepEqual(config.favorites, [
    { key: "saved", label: "Saved", kind: "solo", model: { provider: "custom", id: "model", effort: "medium" } },
  ]);
});

test("v2 migration preserves provider and effort on saved choices", () => {
  const config = validateConfig({
    version: 2,
    soloPresets: [{
      key: "saved",
      label: "Saved",
      model: { provider: "openai-codex", id: "model", effort: "xhigh" },
    }],
    favorites: ["saved"],
  });
  assert.deepEqual(config.favorites, [{
    key: "saved",
    label: "Saved",
    kind: "solo",
    model: { provider: "openai-codex", id: "model", effort: "xhigh" },
  }]);
});

test("config strips credential properties while preserving favorite keys", () => {
  const input = {
    key: "not allowed",
    apiKey: "should not persist",
    favorites: [{ key: "custom-key", label: "Custom", kind: "solo", apiKey: "no", model: { provider: "test", id: "model", token: "no", effort: "high" } }],
    subagents: { roles: { custom: { enabled: true, model: null, tools: ["read"], writable: false, password: "no" } } },
  };
  const cleaned = stripCredentialProperties(input);
  assert.equal(cleaned.stripped, true);
  const value = cleaned.value as typeof input;
  assert.equal("apiKey" in value, false);
  assert.equal(value.favorites[0].key, "custom-key");
  assert.equal("apiKey" in value.favorites[0], false);
  assert.equal("token" in value.favorites[0].model, false);
  assert.equal("password" in value.subagents.roles.custom, false);
});

test("role tool toggles enable and release writable mode", () => {
  const readOnly = defaultConfig().subagents.roles.explorer;
  const writable = toggleRoleTool("explorer", readOnly, "edit", true);
  assert.equal(writable.writable, true);
  assert.ok(writable.tools.includes("edit"));
  const readOnlyAgain = toggleRoleTool("explorer", writable, "edit", false);
  assert.equal(readOnlyAgain.writable, false);
  assert.equal(readOnlyAgain.tools.includes("edit"), false);
  const shell = toggleRoleTool("reviewer", readOnly, "powershell", true);
  assert.equal(shell.writable, true);
});

test("argument completions cover commands, roles, tools, favorites, and effort levels", () => {
  const favorites = [
    { key: "solo-key", label: "Solo model", kind: "solo" as const, model: { provider: "x", id: "m", effort: "high" as const } },
    { key: "pair-key", label: "Model pair", kind: "fusion" as const, lead: { provider: "x", id: "a", effort: "high" as const }, sidekick: { provider: "y", id: "b", effort: "medium" as const } },
  ];
  const commands = getArgumentCompletions("", favorites, ["tester"]);
  assert.equal(commands?.length, 13);
  assert.ok(commands?.every((item) => item.description));
  assert.deepEqual(getArgumentCompletions("effort ", favorites, ["lead", "sidekick", "tester"])?.map((item) => item.value), ["lead", "sidekick", "tester"]);
  assert.deepEqual(getArgumentCompletions("effort lead ", favorites, ["lead"])?.map((item) => item.value), ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(getArgumentCompletions("lead-tools "), ["full", "read-only"].map((value) => ({ value, label: value })));
  assert.equal(getArgumentCompletions("solo ", favorites)?.[0].value, "solo-key");
  assert.equal(getArgumentCompletions("pair ", favorites)?.[0].value, "pair-key");
});

test("footer, cost and job detail formatting are provider-neutral", () => {
  const model = { provider: "fixture", id: "m-1", name: "Example" };
  assert.equal(formatFooter({
    mode: "fusion",
    lead: { model, effort: "high" },
    sidekick: { model: { ...model, name: "Helper" }, effort: "medium" },
    jobsRunning: 0,
    maxConcurrent: 5,
  }), "Fusion · Lead Example·high · Sidekick Helper·medium · 0/5 jobs");
  assert.equal(formatFooter({ mode: "solo", jobsRunning: 0, maxConcurrent: 5 }), "Solo · no model · 0/5 jobs");
  assert.equal(formatCost(0), "$0.00");
  assert.equal(formatCost(0.001), "<$0.01");
  assert.equal(formatCost(0.125), "$0.13");
  assert.match(formatJobDetails({
    id: "job-1", role: "tester", status: "done", createdAt: 1000, updatedAt: 3000,
    usage: { input: 11, output: 7, costUsd: 0.001 },
    result: "first line\nsecond line",
  }, "Example"), /Input: 11 tokens\nOutput: 7 tokens\nDuration: 2s\nCost: <\$0\.01\nResult: first line second line/);
});

test("timeout options, swap, and mode transitions preserve role efforts", () => {
  assert.deepEqual(HANDOFF_TIMEOUT_OPTIONS.map((option) => timeoutForOption(option.label)), [600, 1800, 3600, 7200]);
  const active = {
    mode: "fusion" as const,
    lead: { provider: "a", id: "lead", effort: "high" as const },
    sidekick: { provider: "b", id: "helper", effort: "low" as const },
  };
  assert.deepEqual(swapFusion(active), {
    mode: "fusion",
    lead: { provider: "b", id: "helper", effort: "low" },
    sidekick: { provider: "a", id: "lead", effort: "high" },
  });
  const solo = toggleModeState(active, null);
  assert.deepEqual(solo.active, { mode: "solo", model: active.lead });
  assert.deepEqual(solo.lastFusion, { lead: active.lead, sidekick: active.sidekick });
  const restored = toggleModeState(solo.active, solo.lastFusion);
  assert.deepEqual(restored.active, active);
  const needsPair = toggleModeState(solo.active, null);
  assert.equal(needsPair.needsPair, true);
});

test("config corruption is backed up and save is atomic", () => {
  withTempDirectory((directory) => {
    const configPath = join(directory, "fusion", "config.json");
    const broken = "{ not json";
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, broken, "utf8");
    const loaded = loadConfig(configPath, 12345);
    assert.equal(loaded.warning?.includes("invalid"), true);
    assert.equal(readFileSync(`${configPath}.bak-12345`, "utf8"), broken);
    assert.equal(loaded.config.active, null);

    saveConfig(configPath, { ...loaded.config, active: { mode: "solo", model: { provider: "openai", id: "gpt-4.1", effort: "high" } } });
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { active: { mode: string } };
    assert.equal(parsed.active.mode, "solo");
    assert.equal(existsSync(configPath), true);
    assert.deepEqual(readdirSync(dirname(configPath)).sort(), ["config.json", "config.json.bak-12345"]);
  });
});

test("catalog model capabilities clamp effort without substituting providers", async () => {
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8")) as Record<string, Array<Record<string, unknown>>>;
  const get = (provider: string, id: string) => {
    const model = catalog[provider]?.find((candidate) => candidate.id === id);
    assert.ok(model, `missing catalog entry ${provider}/${id}`);
    return model;
  };
  const astra = get("openai", "gpt-6.3-astra");
  const baseten = get("baseten", "deepseek-ai/DeepSeek-V4.1-Flash-1214");
  const gateway = get("vercel-ai-gateway", "deepseek/deepseek-v4.1-flash");
  assert.ok(supportedEfforts(astra as never).includes("max"));
  assert.ok(supportedEfforts(baseten as never).includes("high"));
  assert.equal(supportedEfforts(baseten as never).includes("medium"), false);
  assert.equal(supportedEfforts(gateway as never).includes("max"), false);
  assert.deepEqual(supportedEfforts({ provider: "fixture", id: "no-reasoning", reasoning: false }), ["off"]);
  assert.equal(clampEffort(baseten as never, "medium"), "low");

  const resolution = await resolveRef(
    { provider: "openai-codex", id: "gpt-6.3-astra", effort: "high" },
    (provider, id) => provider === "openai" && id === "gpt-6.3-astra"
      ? { provider: "openai", id, reasoning: true }
      : undefined,
    (provider) => provider === "openai",
  );
  assert.equal(resolution.ok, false);
  if (!resolution.ok) assert.equal(resolution.reason, "no-auth");

  const notFound = await resolveRef(
    { provider: "openai", id: "missing", effort: "high" },
    () => undefined,
    () => true,
  );
  assert.equal(notFound.ok, false);
  if (!notFound.ok) assert.equal(notFound.reason, "not-found");
});

test("model reference parsing preserves nested IDs and effort", () => {
  assert.deepEqual(parseModelRef("vercel-ai-gateway/deepseek/deepseek-v4.1-flash:high"), {
    provider: "vercel-ai-gateway",
    id: "deepseek/deepseek-v4.1-flash",
    effort: "high",
  });
  assert.equal(parseModelRef("not-a-model"), undefined);
  assert.equal(parseModelRef("openai/model:unknown"), undefined);
});

test("footer formatting includes models, efforts, and job count", () => {
  assert.equal(
    formatFooter({
      mode: "fusion",
      lead: { model: { provider: "openai", id: "gpt-6.3-astra", name: "GPT-6.3 Astra" }, effort: "high" },
      sidekick: { model: { provider: "deepseek", id: "flash", name: "DeepSeek Flash" }, effort: "low" },
      jobsRunning: 1,
      maxConcurrent: 5,
    }),
    "Fusion · Lead GPT-6.3 Astra·high · Sidekick DeepSeek Flash·low · 1/5 jobs",
  );
});

test("effort command parser accepts per-agent levels and rejects invalid input", () => {
  assert.deepEqual(parseEffortCommand("explorer", "high"), { roleName: "explorer", effort: "high" });
  assert.deepEqual(parseEffortCommand("sidekick", "low"), { roleName: "sidekick", effort: "low" });
  assert.equal(parseEffortCommand(undefined, "high"), undefined);
  assert.equal(parseEffortCommand("lead", "fast"), undefined);
});
