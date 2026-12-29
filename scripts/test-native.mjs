import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const resultsDir = path.join(root, "test-results");
mkdirSync(resultsDir, { recursive: true });
const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
const platform = process.platform;
const arch = process.arch;
const outputFile = path.join(resultsDir, `native-${platform}-${arch}-${timestamp}.json`);
const packageEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piCli = process.env.PI_BIN || path.join(path.dirname(packageEntry), "bundle", "cli.js");
const testFiles = (directory) => readdirSync(path.join(root, "test", directory))
  .filter((file) => file.endsWith(".test.ts"))
  .map((file) => path.join("test", directory, file));

function run(name, args, env = process.env) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 280000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    name,
    passed: result.status === 0,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message,
  };
}

const piVersion = run("pi-version", [piCli, "--version"]);
const tempHome = mkdtempSync(path.join(os.tmpdir(), "pi-fusion native home "));
const agentDir = path.join(tempHome, "profile with spaces and Unicode Prüfung");
const runs = [
  run("typecheck", [path.join(root, "node_modules", "typescript", "bin", "tsc"), "--noEmit"]),
  run("unit", ["--test", ...testFiles("unit")]),
  run("integration-default-home", ["--test", ...testFiles("integration")], {
    ...process.env,
    HOME: tempHome,
    USERPROFILE: tempHome,
    PI_FUSION_INTEGRATION_PROFILE: "default-home",
  }),
  run("integration-agent-flag", ["--test", ...testFiles("integration")], {
    ...process.env,
    PI_FUSION_INTEGRATION_PROFILE: "agent-flag",
    PI_FUSION_TEST_AGENT_DIR: agentDir,
  }),
  run("integration-agent-env", ["--test", ...testFiles("integration")], {
    ...process.env,
    PI_FUSION_INTEGRATION_PROFILE: "agent-env",
    PI_CODING_AGENT_DIR: agentDir,
  }),
];

const cpu = os.cpus()[0];
const record = {
  os: {
    type: os.type(),
    release: os.release(),
    version: os.version(),
    platform,
    arch,
    cpu: cpu?.model ?? "unknown",
  },
  node: process.version,
  piVersion: piVersion.stdout.trim(),
  piVersionPassed: piVersion.passed,
  runs,
  passed: piVersion.passed && runs.every((runResult) => runResult.passed),
};
writeFileSync(outputFile, `${JSON.stringify(record, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify({ outputFile, os: record.os, node: record.node, piVersion: record.piVersion, passed: record.passed, runs: runs.map(({ name, passed, status }) => ({ name, passed, status })) }, null, 2)}\n`);
rmSync(tempHome, { recursive: true, force: true });
if (!record.passed) process.exitCode = 1;
