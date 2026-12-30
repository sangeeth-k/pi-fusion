import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgentDir } from "../src/paths.ts";

if (process.env.FUSION_LIVE !== "1") {
  process.stdout.write("untested: set FUSION_LIVE=1 to run live checks\n");
  process.exit(0);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const agentDir = resolveAgentDir(args, process.env, os.homedir());
const configPath = path.join(agentDir, "fusion", "config.json");
const packageEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piCli = process.env.PI_BIN || path.join(path.dirname(packageEntry), "bundle", "cli.js");
const project = path.join(os.tmpdir(), `pi-fusion-live-${process.pid}`);

function parseRef(value) {
  const match = /^([^/]+)\/([^:]+)(?::([A-Za-z]+))?$/.exec(value ?? "");
  return match ? { provider: match[1], id: match[2], effort: match[3] ?? "medium" } : undefined;
}

function readOptions() {
  const leadArg = args.indexOf("--lead");
  const sidekickArg = args.indexOf("--sidekick");
  if (leadArg >= 0 || sidekickArg >= 0) {
    const lead = parseRef(args[leadArg + 1]);
    const sidekick = parseRef(args[sidekickArg + 1]);
    return lead && sidekick ? { solos: [lead, sidekick], pairs: [{ lead, sidekick }] } : { solos: [], pairs: [] };
  }
  if (!existsSync(configPath)) return { solos: [], pairs: [] };
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const solos = [];
  const pairs = [];
  for (const favorite of config.favorites ?? []) {
    if (favorite.kind === "solo") solos.push(favorite.model);
    if (favorite.kind === "fusion") {
      solos.push(favorite.lead, favorite.sidekick);
      pairs.push({ lead: favorite.lead, sidekick: favorite.sidekick });
    }
  }
  if (config.lastSolo) solos.push(config.lastSolo);
  if (config.lastFusion) {
    solos.push(config.lastFusion.lead, config.lastFusion.sidekick);
    pairs.push(config.lastFusion);
  }
  const uniqueSolos = [...new Map(solos.filter(Boolean).map((ref) => [`${ref.provider}/${ref.id}`, ref])).values()];
  const uniquePairs = [...new Map(pairs.filter((pair) => pair?.lead && pair?.sidekick).map((pair) => (
    [`${pair.lead.provider}/${pair.lead.id}+${pair.sidekick.provider}/${pair.sidekick.id}`, pair]
  ))).values()];
  return { solos: uniqueSolos, pairs: uniquePairs };
}

function tokenCounts(text) {
  const counts = [...text.matchAll(/([A-Za-z0-9_-]+)(?:\s+\([^)]*\))?\s+·\s+input\s+(\d+)\s+·\s+output\s+(\d+)/gi)];
  return counts.length
    ? counts.map((match) => `${match[1]} ${match[2]} input / ${match[3]} output`).join(", ")
    : "token counts unavailable";
}

function run(label, messages) {
  const result = spawnSync(process.execPath, [
    piCli,
    "--agent-dir", agentDir,
    "--no-session",
    "-e", path.join(root, "index.ts"),
    ...messages.flatMap((message) => ["-p", message]),
  ], {
    cwd: project,
    env: process.env,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const untested = /no credentials|no usable credentials|run \/login|no auth|not authenticated/i.test(text);
  return {
    label,
    status: result.status === 0 ? "passed" : untested ? "untested" : "failed",
    tokens: tokenCounts(text),
  };
}

const options = readOptions();
if (options.solos.length === 0 && options.pairs.length === 0) {
  process.stdout.write("untested: no models configured\n");
  process.exit(0);
}

mkdirSync(project, { recursive: true });
const reports = [];
try {
  for (const model of options.solos) {
    const ref = `${model.provider}/${model.id}:${model.effort ?? "medium"}`;
    reports.push(run(`Solo ${ref}`, [
      `/fusion solo ${ref}`,
      "Reply with the single word OK.",
      "/fusion stats",
    ]));
  }
  for (const pair of options.pairs) {
    const lead = `${pair.lead.provider}/${pair.lead.id}:${pair.lead.effort ?? "medium"}`;
    const sidekick = `${pair.sidekick.provider}/${pair.sidekick.id}:${pair.sidekick.effort ?? "medium"}`;
    reports.push(run(`Fusion ${lead} + ${sidekick}`, [
      `/fusion pair ${lead} ${sidekick}`,
      "Use fusion_sidekick to create and delete a temporary file named fusion-live-check.txt, then report what happened.",
      "/fusion stats",
    ]));
  }
} finally {
  for (const report of reports) {
    process.stdout.write(`${report.label} · ${report.status} · ${report.tokens}\n`);
  }
  rmSync(project, { recursive: true, force: true });
}
if (reports.some((report) => report.status === "failed")) process.exitCode = 1;
