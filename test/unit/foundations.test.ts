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
  validateConfig,
} from "../../src/config.ts";
import { clampEffort, parseModelRef, resolveRef, supportedEfforts } from "../../src/models.ts";
import { loadedEntryPath, projectKey, resolveAgentDir } from "../../src/paths.ts";
import { formatFooter } from "../../src/status.ts";
import { parseEffortCommand } from "../../src/commands.ts";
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

test("fusion defaults and merge preserve presets while clamping role policy", () => {
  const defaults = defaultConfig();
  assert.equal(defaults.leadTools, "full");
  assert.equal(defaults.handoffTimeoutSec, 1800);
  assert.equal(defaults.subagents.maxConcurrent, 5);
  assert.deepEqual(defaults.soloPresets.map((preset) => preset.key), [
    "astra",
    "sol",
    "deepseek-tokenpass",
    "deepseek-baseten",
  ]);
  assert.deepEqual(defaults.pairPresets.map((preset) => preset.key), [
    "astra+sol",
    "astra+deepseek-tokenpass",
    "astra+deepseek-baseten",
    "sol+deepseek-tokenpass",
    "sol+deepseek-baseten",
  ]);

  const config = validateConfig({
    subagents: {
      maxConcurrent: 100,
      roles: {
        explorer: { enabled: true, writable: false, tools: ["read", "bash", "edit", "write"] },
        tester: { enabled: true, writable: false, tools: ["read", "bash", "powershell", "edit", "write"] },
        custom: { enabled: true, writable: true, tools: ["read", "edit", "bash"] },
      },
    },
    soloPresets: [{ key: "astra", label: "Astra changed", model: { provider: "openai-codex", id: "gpt-6.3-astra", effort: "unrecognized" } }],
  });
  assert.equal(config.subagents.maxConcurrent, 16);
  assert.deepEqual(config.subagents.roles.explorer.tools, ["read"]);
  assert.deepEqual(config.subagents.roles.tester.tools, ["read", "bash", "powershell"]);
  assert.deepEqual(config.subagents.roles.custom.tools, ["read", "edit", "bash"]);
  assert.equal(config.soloPresets[0].label, "Astra changed");
  assert.equal(config.soloPresets[0].model.effort, "high");
  assert.equal(validateConfig({ subagents: { maxConcurrent: 0 } }).subagents.maxConcurrent, 1);
  assert.deepEqual(
    validateConfig({
      subagents: { roles: { reviewer: { enabled: true, model: null, writable: false, tools: ["read", "edit", "write", "bash", "powershell"] } } },
    }).subagents.roles.reviewer.tools,
    ["read"],
  );
});

test("config strips credential properties while preserving required preset keys", () => {
  const input = {
    key: "not allowed",
    apiKey: "should not persist",
    soloPresets: [{ key: "astra", label: "Astra", apiKey: "no", model: { provider: "openai-codex", id: "gpt-6.3-astra", token: "no", effort: "high" } }],
    subagents: { roles: { custom: { enabled: true, model: null, tools: ["read"], writable: false, password: "no" } } },
  };
  const cleaned = stripCredentialProperties(input);
  assert.equal(cleaned.stripped, true);
  const value = cleaned.value as typeof input;
  assert.equal("apiKey" in value, false);
  assert.equal(value.soloPresets[0].key, "astra");
  assert.equal("apiKey" in value.soloPresets[0], false);
  assert.equal("token" in value.soloPresets[0].model, false);
  assert.equal("password" in value.subagents.roles.custom, false);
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
  const astra = get("openai-codex", "gpt-6.3-astra");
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
      lead: { model: { provider: "openai-codex", id: "gpt-6.3-astra", name: "GPT-6.3 Astra" }, effort: "high" },
      sidekick: { model: { provider: "deepseek", id: "flash", name: "DeepSeek Flash" }, effort: "low" },
      jobsRunning: 1,
      maxConcurrent: 5,
    }),
    "Fusion · GPT-6.3 Astra (high) @openai-codex + DeepSeek Flash (low) @deepseek · jobs 1/5",
  );
});

test("effort command parser accepts per-agent levels and rejects invalid input", () => {
  assert.deepEqual(parseEffortCommand("explorer", "high"), { roleName: "explorer", effort: "high" });
  assert.deepEqual(parseEffortCommand("sidekick", "low"), { roleName: "sidekick", effort: "low" });
  assert.equal(parseEffortCommand(undefined, "high"), undefined);
  assert.equal(parseEffortCommand("lead", "fast"), undefined);
});
