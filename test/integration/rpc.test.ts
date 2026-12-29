import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const entryPath = join(repoRoot, "index.ts");
const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piCli = process.env.PI_BIN || join(dirname(piEntry), "bundle", "cli.js");

class RpcProcess {
  readonly records: unknown[] = [];
  private buffer = "";
  private readonly waiters: Array<{ predicate: (record: unknown) => boolean; resolve(record: unknown): void; reject(error: Error): void }> = [];
  private readonly process: ChildProcessWithoutNullStreams;
  private requestNumber = 0;

  constructor(
    agentDir: string | undefined,
    cwd: string,
    extensions: string[] = [],
    environment: NodeJS.ProcessEnv = process.env,
    useAgentDirFlag = true,
  ) {
    const args = [
      piCli,
      "--mode", "rpc",
      "--offline",
      "--no-session",
      "--no-mcp",
    ];
    if (agentDir && useAgentDirFlag) args.push("--agent-dir", agentDir);
    for (const extension of extensions) args.push("-e", extension);
    this.process = spawn(process.execPath, args, { cwd, env: environment });
    this.process.stdout.on("data", (data: Buffer) => {
      this.buffer += data.toString("utf8");
      while (true) {
        const newline = this.buffer.indexOf("\n");
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline).replace(/\r$/, "");
        this.buffer = this.buffer.slice(newline + 1);
        if (!line) continue;
        let record: unknown;
        try {
          record = JSON.parse(line) as unknown;
        } catch {
          continue;
        }
        this.records.push(record);
        for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
          const waiter = this.waiters[index];
          if (waiter.predicate(record)) {
            this.waiters.splice(index, 1);
            waiter.resolve(record);
          }
        }
      }
    });
    this.process.on("exit", () => {
      for (const waiter of this.waiters.splice(0)) waiter.reject(new Error("Pi RPC process exited."));
    });
  }

  waitFor(predicate: (record: unknown) => boolean, timeoutMs = 8000): Promise<unknown> {
    const existing = this.records.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      let waiter: (typeof this.waiters)[number];
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("Timed out waiting for Pi RPC record."));
      }, timeoutMs);
      waiter = {
        predicate,
        resolve: (record) => {
          clearTimeout(timer);
          resolve(record);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      this.waiters.push(waiter);
    });
  }

  async command(type: string, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = `pi-fusion-${++this.requestNumber}`;
    const response = this.waitFor((record) => (
      record !== null && typeof record === "object"
      && (record as { type?: string }).type === "response"
      && (record as { id?: string }).id === id
    ));
    this.process.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    return await response as Record<string, unknown>;
  }

  async close(): Promise<void> {
    const exit = new Promise<void>((resolve) => this.process.once("exit", () => resolve()));
    this.process.stdin.end();
    await Promise.race([exit, new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
    if (!this.process.killed) this.process.kill();
  }
}

test("Pi 1.12 RPC loads Fusion, prints the entry path, and leaves no command when removed", async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion Prüfung 测试 "));
  const cwd = join(root, "workspace");
  const profile = process.env.PI_FUSION_INTEGRATION_PROFILE;
  const agentDir = profile === "agent-env"
    ? process.env.PI_CODING_AGENT_DIR
    : profile === "agent-flag"
      ? process.env.PI_FUSION_TEST_AGENT_DIR
      : profile === "default-home"
        ? undefined
        : join(root, "profile with spaces");
  const environment = { ...process.env };
  if (profile === "default-home") delete environment.PI_CODING_AGENT_DIR;
  const useAgentDirFlag = profile !== "default-home" && profile !== "agent-env";
  try {
    mkdirSync(cwd, { recursive: true });
    const withFusion = new RpcProcess(agentDir, cwd, [entryPath], environment, useAgentDirFlag);
    const commands = await withFusion.command("get_commands");
    assert.equal((commands.data as { commands?: Array<{ name: string }> }).commands?.some((command) => command.name === "fusion"), true);
    const prompt = await withFusion.command("prompt", { message: "/fusion path" });
    assert.equal((prompt.data as { disposition?: string }).disposition, "handled");
    await withFusion.waitFor((record) => JSON.stringify(record).includes(entryPath));
    await withFusion.close();

    const withoutFusion = new RpcProcess(agentDir, cwd, [], environment, useAgentDirFlag);
    const noCommands = await withoutFusion.command("get_commands");
    assert.equal((noCommands.data as { commands?: Array<{ name: string }> }).commands?.some((command) => command.name === "fusion"), false);
    await withoutFusion.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a scripted fake provider completes one Fusion sidekick handoff", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion fake RPC "));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "profile with spaces");
  mkdirSync(cwd, { recursive: true });
  const scriptFile = join(root, "fake-script.json");
  const fixture = join(repoRoot, "test", "fixtures", "fake-providers.ts");
  writeFileSync(scriptFile, `${JSON.stringify({
    "fake-openai-codex": [
      { toolCall: { name: "fusion_sidekick", arguments: { brief: "Return a concise fake handoff result." } } },
      { text: "Lead finished the handoff." },
    ],
    "fake-vercel-ai-gateway": [{ text: "Sidekick finished the requested brief." }],
  })}\n`, "utf8");
  const environment = {
    ...process.env,
    PI_FUSION_FAKE_SCRIPT: scriptFile,
    PI_FUSION_FAKE_KEY: "test-only-dummy",
  };
  let rpc: RpcProcess | undefined;
  try {
    rpc = new RpcProcess(agentDir, cwd, [fixture, entryPath], environment);
    const selection = await rpc.command("prompt", {
      message: "/fusion pair fake-openai-codex/gpt-6.3-astra:high fake-vercel-ai-gateway/deepseek/deepseek-v4.1-flash:high",
    });
    assert.equal((selection.data as { disposition?: string }).disposition, "handled");
    const prompt = await rpc.command("prompt", { message: "Start the scripted handoff." });
    assert.equal((prompt.data as { disposition?: string }).disposition, "started");
    await rpc.waitFor((record) => JSON.stringify(record).includes("Lead finished the handoff."), 20000);
    await rpc.command("prompt", { message: "/fusion stats" });
    await rpc.waitFor((record) => JSON.stringify(record).toLowerCase().includes("tokens"), 5000);
  } finally {
    await rpc?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
