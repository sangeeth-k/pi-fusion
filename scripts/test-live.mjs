import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.FUSION_LIVE !== "1") {
  process.stdout.write("UNTESTED · set FUSION_LIVE=1 to run provider checks\n");
  process.exit(0);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piCli = process.env.PI_BIN || path.join(path.dirname(packageEntry), "bundle", "cli.js");
const agentDir = mkdtempSync(path.join(os.tmpdir(), "pi-fusion live profile "));
const project = mkdtempSync(path.join(os.tmpdir(), "pi-fusion live project "));
const reports = [];

function run(label, args) {
  const result = spawnSync(process.execPath, [piCli, "--agent-dir", agentDir, "--no-session", "-e", path.join(root, "index.ts"), ...args], {
    cwd: project,
    env: process.env,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status === 0) reports.push({ label, status: "PASS" });
  else if (/no credentials|no usable credentials|run \/login|no auth/i.test(text)) reports.push({ label, status: "UNTESTED" });
  else reports.push({ label, status: "FAIL" });
}

try {
  const config = {
    version: 1,
    soloPresets: [
      { key: "astra", label: "Astra", model: { provider: "openai-codex", id: "gpt-6.3-astra", effort: "high" } },
      { key: "sol", label: "Sol", model: { provider: "openai-codex", id: "gpt-6.2-sol", effort: "medium" } },
      { key: "deepseek-tokenpass", label: "Token Pass", model: { provider: "vercel-ai-gateway", id: "deepseek/deepseek-v4.1-flash", effort: "high" } },
      { key: "deepseek-baseten", label: "Baseten", model: { provider: "baseten", id: "deepseek-ai/DeepSeek-V4.1-Flash-1214", effort: "high" } },
    ],
    pairPresets: [],
  };
  const fusionDir = path.join(agentDir, "fusion");
  mkdirSync(fusionDir, { recursive: true });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(path.join(fusionDir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  for (const preset of config.soloPresets) {
    run(`solo ${preset.key}`, ["--model", `${preset.model.provider}/${preset.model.id}`, "--thinking", preset.model.effort, "-p", "Reply with the single word OK."]);
  }
  for (const [lead, sidekick] of [
    ["openai-codex/gpt-6.3-astra", "openai-codex/gpt-6.2-sol"],
    ["openai-codex/gpt-6.3-astra", "vercel-ai-gateway/deepseek/deepseek-v4.1-flash"],
    ["openai-codex/gpt-6.3-astra", "baseten/deepseek-ai/DeepSeek-V4.1-Flash-1214"],
    ["openai-codex/gpt-6.2-sol", "vercel-ai-gateway/deepseek/deepseek-v4.1-flash"],
    ["openai-codex/gpt-6.2-sol", "baseten/deepseek-ai/DeepSeek-V4.1-Flash-1214"],
  ]) {
    run(`pair ${lead} + ${sidekick}`, ["-p", `/fusion pair ${lead}:high ${sidekick}:high`, "-p", "Use fusion_sidekick to create and delete a temporary file named fusion-live-check.txt, then report what happened."]);
  }
  process.stdout.write("Agent · Model · Status\n");
  for (const report of reports) process.stdout.write(`${report.label} · ${report.status}\n`);
  if (reports.some((report) => report.status === "FAIL")) process.exitCode = 1;
} finally {
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
}
