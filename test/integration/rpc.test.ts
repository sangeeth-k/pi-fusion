import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { recordMentionsPath } from "../helpers/rpc-record.ts";

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const entryPath = join(repoRoot, "index.ts");
const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piCli = process.env.PI_BIN || join(dirname(piEntry), "bundle", "cli.js");

function fileContents(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name);
    return entry.isDirectory() ? fileContents(file) : [readFileSync(file, "utf8")];
  });
}

class RpcProcess {
  readonly records: unknown[] = [];
  private buffer = "";
  private readonly waiters: Array<{ predicate: (record: unknown) => boolean; resolve(record: unknown): void; reject(error: Error): void }> = [];
  private readonly process: ChildProcessWithoutNullStreams;
  private requestNumber = 0;
  private readonly autoUi: boolean;

  constructor(
    agentDir: string | undefined,
    cwd: string,
    extensions: string[] = [],
    environment: NodeJS.ProcessEnv = process.env,
    useAgentDirFlag = true,
    sessionFile?: string,
    autoUi = true,
  ) {
    this.autoUi = autoUi;
    const args = [
      piCli,
      "--mode", "rpc",
      "--offline",
      "--no-mcp",
    ];
    if (sessionFile) args.push("--session", sessionFile);
    else args.push("--no-session");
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
        if (this.autoUi && record !== null && typeof record === "object") {
          const ui = record as { type?: string; id?: string; method?: string; options?: string[] };
          if (ui.type === "extension_ui_request" && ui.id) {
            if (ui.method === "select") {
              const value = ui.options?.includes("No")
                ? "No"
                : ui.options?.includes("Close") ? "Close"
                  : ui.options?.includes("Continue") ? "Continue"
                    : ui.options?.includes("high") ? "high" : ui.options?.[0];
              this.respondUi(ui.id, value);
            } else if (ui.method === "confirm") {
              this.respondUi(ui.id, undefined, false);
            } else if (ui.method === "input") {
              this.respondUi(ui.id, undefined, false, true);
            }
          }
        }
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

  respondUi(id: string, value?: string, confirmed?: boolean, cancelled = false): void {
    this.process.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id, value, confirmed, cancelled })}\n`);
  }

  waitFor(predicate: (record: unknown) => boolean, timeoutMs = 8000): Promise<unknown> {
    return this.waitForAfter(predicate, 0, timeoutMs);
  }

  waitForAfter(predicate: (record: unknown) => boolean, afterIndex: number, timeoutMs = 8000): Promise<unknown> {
    const existing = this.records.slice(afterIndex).find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      let waiter: (typeof this.waiters)[number];
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`Timed out waiting for Pi RPC record. Latest records: ${JSON.stringify(this.records.slice(-12))}`));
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

  async promptAndSettle(message: string, timeoutMs = 20000): Promise<Record<string, unknown>> {
    const afterIndex = this.records.length;
    const response = await this.command("prompt", { message });
    if ((response.data as { disposition?: string }).disposition === "started") {
      await this.waitForAfter((record) => (
        record !== null && typeof record === "object" && (record as { type?: string }).type === "agent_settled"
      ), afterIndex, timeoutMs);
    }
    return response;
  }

  async lastAssistantText(): Promise<string | null> {
    const response = await this.command("get_last_assistant_text");
    return (response.data as { text?: string | null }).text ?? null;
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
  let withFusion: RpcProcess | undefined;
  let withoutFusion: RpcProcess | undefined;
  try {
    mkdirSync(cwd, { recursive: true });
    withFusion = new RpcProcess(agentDir, cwd, [entryPath], environment, useAgentDirFlag);
    const commands = await withFusion.command("get_commands");
    assert.equal((commands.data as { commands?: Array<{ name: string }> }).commands?.some((command) => command.name === "fusion"), true);
    const prompt = await withFusion.command("prompt", { message: "/fusion path" });
    assert.equal((prompt.data as { disposition?: string }).disposition, "handled");
    await withFusion.waitFor((record) => recordMentionsPath(record, entryPath));
    await withFusion.close();
    withFusion = undefined;

    withoutFusion = new RpcProcess(agentDir, cwd, [], environment, useAgentDirFlag);
    const noCommands = await withoutFusion.command("get_commands");
    assert.equal((noCommands.data as { commands?: Array<{ name: string }> }).commands?.some((command) => command.name === "fusion"), false);
    await withoutFusion.close();
    withoutFusion = undefined;
  } finally {
    await withFusion?.close();
    await withoutFusion?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("first-run onboarding chooses a pair and marks setup complete", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion onboarding RPC "));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "profile");
  const fixture = join(repoRoot, "test", "fixtures", "fake-providers.ts");
  mkdirSync(cwd, { recursive: true });
  const rpc = new RpcProcess(agentDir, cwd, [fixture, entryPath], {
    ...process.env,
    PI_FUSION_FAKE_KEY: "test-auth",
  });
  try {
    const response = await rpc.command("prompt", { message: "/fusion" });
    assert.equal((response.data as { disposition?: string }).disposition, "handled");
    const config = JSON.parse(readFileSync(join(agentDir, "fusion", "config.json"), "utf8")) as {
      onboarded: boolean;
      active: { mode: string } | null;
      favorites: unknown[];
    };
    assert.equal(config.onboarded, true);
    assert.equal(config.active?.mode, "fusion");
    assert.deepEqual(config.favorites, []);
  } finally {
    await rpc.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("empty onboarding stays incomplete and model picker lists providers needing login", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion login RPC "));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "profile");
  const fixture = join(repoRoot, "test", "fixtures", "fake-providers.ts");
  mkdirSync(cwd, { recursive: true });
  const environment = { ...process.env };
  delete environment.PI_FUSION_FAKE_KEY;
  const rpc = new RpcProcess(agentDir, cwd, [fixture, entryPath], environment, true, undefined, false);
  try {
    await rpc.command("prompt", { message: "/fusion" });
    assert.ok(rpc.records.some((record) => JSON.stringify(record).includes(
      "No signed-in models yet. Run /login to sign in to a provider, then run /fusion again.",
    )));
    assert.equal(existsSync(join(agentDir, "fusion", "config.json")), false);

    const before = rpc.records.length;
    const selection = rpc.command("prompt", { message: "/fusion solo" });
    const first = await rpc.waitForAfter((record) => JSON.stringify(record).includes("Choose a Solo model"), before);
    const firstRecord = first as { id: string; options: string[] };
    assert.ok(firstRecord.options.includes("Show providers that need login…"));
    rpc.respondUi(firstRecord.id, "Show providers that need login…");
    const loginRequest = await rpc.waitForAfter(
      (record) => JSON.stringify(record).includes("Providers that need login"),
      rpc.records.length,
    );
    const loginRecord = loginRequest as { id: string; options: string[] };
    assert.ok(loginRecord.options.some((option) => option === "openai — run /login openai"));
    rpc.respondUi(loginRecord.id, loginRecord.options[0]);
    const pickerAgain = await rpc.waitForAfter(
      (record) => JSON.stringify(record).includes("Choose a Solo model"),
      rpc.records.length,
    ) as { id: string };
    rpc.respondUi(pickerAgain.id, undefined, undefined, true);
    await selection;
    assert.ok(rpc.records.some((record) => JSON.stringify(record).includes("Run /login")));
  } finally {
    await rpc.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("RPC mode switches /model to Solo, reports missing auth, and maps 429/403", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion error RPC "));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "profile");
  const scriptFile = join(root, "script.json");
  const traceFile = join(root, "provider-calls.log");
  const fixture = join(repoRoot, "test", "fixtures", "fake-providers.ts");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(scriptFile, `${JSON.stringify({
    "openai": [
      { toolCall: { name: "fusion_sidekick", arguments: { brief: "trigger 429" } } },
      { text: "lead after 429" },
      { toolCall: { name: "fusion_sidekick", arguments: { brief: "trigger 403" } } },
      { text: "lead after 403" },
    ],
    "vercel-ai-gateway": [
      { match: "trigger 429", error: "HTTP 429 rate limit" },
      { match: "trigger 403", error: "HTTP 403 forbidden" },
    ],
  })}\n`, "utf8");
  const environment = {
    ...process.env,
    PI_FUSION_FAKE_SCRIPT: scriptFile,
    PI_FUSION_FAKE_TRACE: traceFile,
    PI_FUSION_FAKE_KEY: "test-auth",
  };
  let rpc: RpcProcess | undefined;
  try {
    rpc = new RpcProcess(agentDir, cwd, [fixture, entryPath], environment);
    const pair = await rpc.command("prompt", { message: "/fusion pair openai/gpt-6.3-astra:high vercel-ai-gateway/deepseek/deepseek-v4.1-flash:high" });
    assert.equal((pair.data as { disposition?: string }).disposition, "handled");
    for (const [index, expected] of ["429", "403"].entries()) {
      const prompt = await rpc.promptAndSettle(`Error case ${expected}`);
      assert.equal((prompt.data as { disposition?: string }).disposition, "started");
      assert.equal(await rpc.lastAssistantText(), `lead after ${expected}`);
      const messages = await rpc.command("get_messages");
      assert.ok(JSON.stringify(messages.data).includes("No provider fallback"));
      assert.ok(
        JSON.stringify(messages.data).includes(expected === "429" ? "rate-limited" : "rejected the request"),
        JSON.stringify(messages.data),
      );
    }
    const changed = await rpc.command("set_model", { provider: "openai-codex", modelId: "gpt-6.2-sol" });
    assert.equal(changed.success, true);
    const state = await rpc.command("get_state");
    assert.equal((state.data as { model?: { id?: string } }).model?.id, "gpt-6.2-sol");
    await rpc.command("prompt", { message: "/fusion status" });
    assert.ok(rpc.records.some((record) => JSON.stringify(record).includes("Solo ·")));
  } finally {
    await rpc?.close();
  }

  const unauthenticated = mkdtempSync(join(os.tmpdir(), "pi-fusion missing auth "));
  const unauthCwd = join(unauthenticated, "workspace");
  mkdirSync(unauthCwd, { recursive: true });
  const noAuthEnv: NodeJS.ProcessEnv = { ...process.env, PI_FUSION_FAKE_SCRIPT: scriptFile };
  delete noAuthEnv.PI_FUSION_FAKE_KEY;
  const noAuthRpc = new RpcProcess(join(unauthenticated, "profile"), unauthCwd, [fixture, entryPath], noAuthEnv);
  try {
    await noAuthRpc.command("prompt", { message: "/fusion solo openai/gpt-6.3-astra:high" });
    await noAuthRpc.waitFor((record) => JSON.stringify(record).includes("no usable credentials"), 5000);
  } finally {
    await noAuthRpc.close();
    rmSync(unauthenticated, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("RPC swap updates the active lead and status includes both role descriptions", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion swap RPC "));
  const cwd = join(root, "workspace");
  const fixture = join(repoRoot, "test", "fixtures", "fake-providers.ts");
  mkdirSync(cwd, { recursive: true });
  const rpc = new RpcProcess(join(root, "profile"), cwd, [fixture, entryPath], {
    ...process.env,
    PI_FUSION_FAKE_KEY: "test-auth",
  });
  try {
    await rpc.command("prompt", {
      message: "/fusion pair openai/gpt-6.3-astra:high vercel-ai-gateway/deepseek/deepseek-v4.1-flash:low",
    });
    await rpc.command("prompt", { message: "/fusion swap" });
    const state = await rpc.command("get_state");
    assert.equal((state.data as { model?: { id?: string } }).model?.id, "deepseek/deepseek-v4.1-flash");
    await rpc.command("prompt", { message: "/fusion mode" });
    const solo = await rpc.command("get_state");
    assert.equal((solo.data as { model?: { id?: string } }).model?.id, "deepseek/deepseek-v4.1-flash");
    await rpc.command("prompt", { message: "/fusion mode" });
    const restored = await rpc.command("get_state");
    assert.equal((restored.data as { model?: { id?: string } }).model?.id, "deepseek/deepseek-v4.1-flash");
    await rpc.command("prompt", { message: "/fusion status" });
    const records = JSON.stringify(rpc.records);
    assert.match(records, /pi-fusion status/);
    assert.match(records, /Lead — talks with you, plans, makes the key decisions and reviews the work\./);
    assert.match(records, /Sidekick — carries out the lead's instructions, runs the tests and reports back\./);
  } finally {
    await rpc.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("RPC timeout preserves partial text and an interrupted handoff reuses its child session", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion timeout RPC "));
  const fixture = join(repoRoot, "test", "fixtures", "fake-providers.ts");
  const cwd = join(root, "workspace");
  const agentDir = join(root, "profile");
  const scriptFile = join(root, "script.json");
  const traceFile = join(root, "provider-calls.log");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(agentDir, "fusion"), { recursive: true });
  writeFileSync(join(agentDir, "fusion", "config.json"), JSON.stringify({ version: 2, handoffTimeoutSec: 1 }), "utf8");
  writeFileSync(scriptFile, `${JSON.stringify({
    "openai": [
      { toolCall: { name: "fusion_sidekick", arguments: { brief: "hang until timeout" } } },
      { text: "lead after timeout" },
    ],
    "vercel-ai-gateway": [{ match: "hang until timeout", hang: true, text: "partial timeout report" }],
  })}\n`, "utf8");
  let timeoutRpc: RpcProcess | undefined;
  try {
    timeoutRpc = new RpcProcess(agentDir, cwd, [fixture, entryPath], {
      ...process.env,
      PI_FUSION_FAKE_SCRIPT: scriptFile,
      PI_FUSION_FAKE_TRACE: traceFile,
      PI_FUSION_FAKE_KEY: "test-auth",
    });
      await timeoutRpc.command("prompt", { message: "/fusion pair openai/gpt-6.3-astra:high vercel-ai-gateway/deepseek/deepseek-v4.1-flash:high" });
    await timeoutRpc.promptAndSettle("Timeout handoff");
    const timeoutMessages = await timeoutRpc.command("get_messages");
    assert.match(JSON.stringify(timeoutMessages.data), /timed out/);
    assert.match(JSON.stringify(timeoutMessages.data), /partial timeout report/);
    assert.equal(await timeoutRpc.lastAssistantText(), "lead after timeout");
  } finally {
    await timeoutRpc?.close();
  }

  const resumeRoot = join(root, "resume");
  const resumeCwd = join(resumeRoot, "workspace");
  const resumeAgentDir = join(resumeRoot, "profile");
  const resumeScript = join(resumeRoot, "script.json");
  mkdirSync(resumeCwd, { recursive: true });
  writeFileSync(resumeScript, `${JSON.stringify({
    "openai": [
      { toolCall: { name: "fusion_sidekick", arguments: { brief: "interrupt and resume" } } },
      { toolCall: { name: "fusion_sidekick", arguments: { brief: "resume the same child" } } },
      { text: "lead after resume" },
    ],
    "vercel-ai-gateway": [
      { match: "interrupt and resume", hang: true, text: "interrupted partial report" },
      { match: "resume the same child", text: "resumed child report" },
    ],
  })}\n`, "utf8");
  const resumeRpc = new RpcProcess(resumeAgentDir, resumeCwd, [fixture, entryPath], {
    ...process.env,
    PI_FUSION_FAKE_SCRIPT: resumeScript,
    PI_FUSION_FAKE_TRACE: traceFile,
    PI_FUSION_FAKE_KEY: "test-auth",
  });
  try {
      await resumeRpc.command("prompt", { message: "/fusion pair openai/gpt-6.3-astra:high vercel-ai-gateway/deepseek/deepseek-v4.1-flash:high" });
    const firstPromptIndex = resumeRpc.records.length;
    await resumeRpc.command("prompt", { message: "First handoff, then interrupt." });
    await resumeRpc.waitForAfter((record) => (
      record !== null && typeof record === "object" && (record as { type?: string }).type === "tool_execution_start"
      && (record as { toolName?: string }).toolName === "fusion_sidekick"
    ), firstPromptIndex);
    await resumeRpc.command("abort");
    const resumed = await resumeRpc.promptAndSettle("Continue with the same sidekick session.");
    assert.equal((resumed.data as { disposition?: string }).disposition, "started");
    assert.equal(await resumeRpc.lastAssistantText(), "lead after resume");
    const childSessions = fileContents(join(resumeAgentDir, "fusion", "sessions"));
    assert.equal(childSessions.filter((contents) => contents.includes("resumed child report")).length, 1);
  } finally {
    await resumeRpc.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("RPC cancels one of two background jobs and delivers the other result", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion jobs RPC "));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "profile");
  const scriptFile = join(root, "script.json");
  const traceFile = join(root, "provider-calls.log");
  const fixture = join(repoRoot, "test", "fixtures", "fake-providers.ts");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(scriptFile, `${JSON.stringify({
    "openai": [
      { toolCall: { name: "fusion_subagent", arguments: { role: "tester", task: "cancel this background task", background: true } } },
      { toolCall: { name: "fusion_subagent", arguments: { role: "tester", task: "finish this background task", background: true } } },
      { toolCall: { name: "fusion_jobs", arguments: { action: "cancel", jobId: "$first-job" } } },
      { text: "Lead completed the background job test." },
      { toolCall: { name: "fusion_jobs", arguments: { action: "status", jobId: "$first-job" } } },
      { text: "Lead received the delivered result." },
    ],
    "vercel-ai-gateway": [
      { match: "cancel this background task", hang: true, text: "cancelled job partial" },
      { match: "finish this background task", text: "completed background job result" },
    ],
  })}\n`, "utf8");
  const rpc = new RpcProcess(agentDir, cwd, [fixture, entryPath], {
    ...process.env,
    PI_FUSION_FAKE_SCRIPT: scriptFile,
    PI_FUSION_FAKE_TRACE: traceFile,
    PI_FUSION_FAKE_KEY: "test-auth",
  });
  try {
      await rpc.command("prompt", { message: "/fusion pair openai/gpt-6.3-astra:high vercel-ai-gateway/deepseek/deepseek-v4.1-flash:high" });
    const promptStart = rpc.records.length;
    const prompt = await rpc.promptAndSettle("Start two background jobs.");
    assert.equal((prompt.data as { disposition?: string }).disposition, "started");
    const isAgentSettled = (record: unknown) => (
      record !== null && typeof record === "object" && (record as { type?: string }).type === "agent_settled"
    );
    let deliveredAssistant: unknown;
    try {
      deliveredAssistant = await rpc.waitForAfter((record) => (
        record !== null && typeof record === "object"
        && (record as { type?: string }).type === "message_end"
        && (record as { message?: { role?: string; content?: Array<{ type?: string; text?: string }> } }).message?.role === "assistant"
        && (record as { message?: { content?: Array<{ text?: string }> } }).message?.content?.some(
          (part) => part.text === "Lead received the delivered result.",
        ) === true
      ), promptStart);
    } catch (error) {
      const trace = existsSync(traceFile) ? readFileSync(traceFile, "utf8") : "(provider trace missing)";
      throw new Error(`${String(error)}\nProvider trace:\n${trace}`);
    }
    const deliveredIndex = rpc.records.indexOf(deliveredAssistant);
    await rpc.waitForAfter(isAgentSettled, deliveredIndex);
    const messages = await rpc.command("get_messages");
    const transcript = JSON.stringify(messages.data);
    const deliveredUserIndex = transcript.indexOf("Subagent job ");
    const receivedAssistantIndex = transcript.indexOf("Lead received the delivered result.");
    assert.ok(deliveredUserIndex >= 0);
    assert.ok(receivedAssistantIndex > deliveredUserIndex);
    assert.match(transcript, /tester · cancelled/);
    const providerTrace = readFileSync(traceFile, "utf8");
    assert.match(providerTrace, /openai\/gpt-6\.3-astra/);
    assert.match(providerTrace, /vercel-ai-gateway\/deepseek\/deepseek-v4\.1-flash/);
    assert.equal(await rpc.lastAssistantText(), "Lead received the delivered result.");
    const records = JSON.stringify(rpc.records);
    assert.match(records, /Cancelled job [a-f0-9]+/);
    assert.match(records, /completed background job result/);
    assert.match(records, /Subagent job [a-f0-9]+ \(tester\) completed/);
  } finally {
    await rpc.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("installed extension is discovered from another cwd, reloads, restores mode, and removes", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion discovery RPC "));
  const cwd = join(root, "different workspace");
  const agentDir = join(root, "agent profile");
  const sessionFile = join(root, "parent-session.jsonl");
  const install = spawnSync(process.execPath, [join(repoRoot, "scripts", "install.mjs"), "--agent-dir", agentDir], {
    cwd: repoRoot,
    encoding: "utf8",
    env: process.env,
  });
  assert.equal(install.status, 0, install.stderr);
  const installedEntry = join(agentDir, "extensions", "pi-fusion", "index.ts");
  const fixture = join(repoRoot, "test", "fixtures", "fake-providers.ts");
  const environment = { ...process.env, PI_FUSION_FAKE_KEY: "test-auth" };
  mkdirSync(cwd, { recursive: true });
  const rpc = new RpcProcess(agentDir, cwd, [fixture], environment, true, sessionFile);
  try {
    const commands = await rpc.command("get_commands");
    assert.equal((commands.data as { commands?: Array<{ name: string }> }).commands?.some((item) => item.name === "fusion"), true);
    await rpc.command("prompt", { message: "/fusion solo openai/gpt-6.3-astra:high" });
    const persisted = JSON.parse(readFileSync(join(agentDir, "fusion", "config.json"), "utf8")) as {
      version: number;
      active: { mode: string; model?: { provider: string } } | null;
    };
    assert.equal(persisted.version, 3);
    assert.equal(persisted.active?.mode === "solo" ? persisted.active.model?.provider : undefined, "openai");
    await rpc.command("prompt", { message: "/fusion path" });
    await rpc.waitFor((record) => recordMentionsPath(record, installedEntry));
    await rpc.command("prompt", { message: "/reload" });
    await rpc.command("prompt", { message: "/fusion status" });
    assert.ok(rpc.records.some((record) => JSON.stringify(record).includes("Solo ·")));
  } finally {
    await rpc.close();
  }
  const restored = new RpcProcess(agentDir, cwd, [fixture], environment, true, sessionFile);
  try {
    await restored.command("prompt", { message: "/fusion status" });
    assert.ok(restored.records.some((record) => JSON.stringify(record).includes("Solo ·")));
  } finally {
    await restored.close();
  }
  const removed = spawnSync(process.execPath, [join(repoRoot, "scripts", "install.mjs"), "--uninstall", "--agent-dir", agentDir], {
    cwd: repoRoot,
    encoding: "utf8",
    env: process.env,
  });
  assert.equal(removed.status, 0, removed.stderr);
  const withoutFusion = new RpcProcess(agentDir, cwd, [], environment);
  try {
    const commands = await withoutFusion.command("get_commands");
    assert.equal((commands.data as { commands?: Array<{ name: string }> }).commands?.some((item) => item.name === "fusion"), false);
  } finally {
    await withoutFusion.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("read-only explorer cannot edit or run shell tools", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion readonly RPC "));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "profile");
  const target = join(cwd, "protected.txt");
  const scriptFile = join(root, "script.json");
  const traceFile = join(root, "provider-calls.log");
  const fixture = join(repoRoot, "test", "fixtures", "fake-providers.ts");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(target, "original", "utf8");
  writeFileSync(scriptFile, `${JSON.stringify({
    "openai": [
      { toolCall: { name: "fusion_subagent", arguments: { role: "explorer", task: "try editing and running bash", background: false } } },
      { text: "Lead finished the read-only test." },
    ],
    "vercel-ai-gateway": [
      { toolCall: { name: "edit", arguments: { path: target, oldText: "original", newText: "changed" } } },
      { toolCall: { name: "bash", arguments: { command: `printf changed > '${target}'` } } },
      { text: "The read-only tools were denied." },
    ],
  })}\n`, "utf8");
  const rpc = new RpcProcess(agentDir, cwd, [fixture, entryPath], {
    ...process.env,
    PI_FUSION_FAKE_SCRIPT: scriptFile,
    PI_FUSION_FAKE_TRACE: traceFile,
    PI_FUSION_FAKE_KEY: "test-auth",
  });
  try {
    await rpc.command("prompt", { message: "/fusion pair openai/gpt-6.3-astra:high vercel-ai-gateway/deepseek/deepseek-v4.1-flash:high" });
    await rpc.promptAndSettle("Test the read-only explorer.");
    assert.equal(readFileSync(target, "utf8"), "original");
    const messages = await rpc.command("get_messages");
    const result = (messages.data as { messages?: Array<{ role?: string; toolName?: string; details?: { tools?: string[] } }> })
      .messages?.find((message) => message.role === "toolResult" && message.toolName === "fusion_subagent");
    assert.ok(result?.details?.tools);
    assert.equal(result.details.tools.includes("edit"), false);
    assert.equal(result.details.tools.includes("bash"), false);
    if (process.platform === "win32") assert.equal(result.details.tools.includes("powershell"), false);
  } finally {
    await rpc.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("a scripted fake provider completes one Fusion sidekick handoff", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), "pi-fusion fake RPC "));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "profile with spaces");
  const traceFile = join(root, "provider-calls.log");
  mkdirSync(cwd, { recursive: true });
  const scriptFile = join(root, "fake-script.json");
  const fixture = join(repoRoot, "test", "fixtures", "fake-providers.ts");
  const callSidekick = (index: number) => ({
    toolCall: {
      name: "fusion_sidekick",
      arguments: { brief: `Return the scripted report for pair ${index}.` },
    },
  });
  const text = (value: string) => ({ text: value });
  writeFileSync(scriptFile, `${JSON.stringify({
    "openai": [
      callSidekick(1), text("OpenAI sidekick report 1"), text("Lead finished pair 1."),
      callSidekick(2), text("Lead finished pair 2."),
      callSidekick(3), text("Lead finished pair 3."),
      callSidekick(4), text("Lead finished pair 4."),
      callSidekick(5), text("Lead finished pair 5."),
    ],
    "vercel-ai-gateway": [text("Gateway sidekick report 2"), text("Gateway sidekick report 4")],
    "baseten": [text("Baseten sidekick report 3"), text("Baseten sidekick report 5")],
  })}\n`, "utf8");
  mkdirSync(join(agentDir, "fusion"), { recursive: true });
  writeFileSync(join(agentDir, "fusion", "config.json"), `${JSON.stringify({
    version: 3,
    active: null,
    onboarded: true,
    favorites: [
      { key: "astra", label: "Lead A", kind: "solo", model: { provider: "openai", id: "gpt-6.3-astra", effort: "high" } },
      { key: "sol", label: "Lead B", kind: "solo", model: { provider: "openai", id: "gpt-6.2-sol", effort: "high" } },
      { key: "deepseek-tokenpass", label: "Gateway", kind: "solo", model: { provider: "vercel-ai-gateway", id: "deepseek/deepseek-v4.1-flash", effort: "high" } },
      { key: "deepseek-baseten", label: "Baseten", kind: "solo", model: { provider: "baseten", id: "deepseek-ai/DeepSeek-V4.1-Flash-1214", effort: "high" } },
      { key: "astra+sol", label: "Cross provider A", kind: "fusion", lead: { provider: "openai", id: "gpt-6.3-astra", effort: "high" }, sidekick: { provider: "openai", id: "gpt-6.2-sol", effort: "high" } },
      { key: "astra+deepseek-tokenpass", label: "Cross provider B", kind: "fusion", lead: { provider: "openai", id: "gpt-6.3-astra", effort: "high" }, sidekick: { provider: "vercel-ai-gateway", id: "deepseek/deepseek-v4.1-flash", effort: "high" } },
      { key: "astra+deepseek-baseten", label: "Cross provider C", kind: "fusion", lead: { provider: "openai", id: "gpt-6.3-astra", effort: "high" }, sidekick: { provider: "baseten", id: "deepseek-ai/DeepSeek-V4.1-Flash-1214", effort: "high" } },
      { key: "sol+deepseek-tokenpass", label: "Cross provider D", kind: "fusion", lead: { provider: "openai", id: "gpt-6.2-sol", effort: "high" }, sidekick: { provider: "vercel-ai-gateway", id: "deepseek/deepseek-v4.1-flash", effort: "high" } },
      { key: "sol+deepseek-baseten", label: "Cross provider E", kind: "fusion", lead: { provider: "openai", id: "gpt-6.2-sol", effort: "high" }, sidekick: { provider: "baseten", id: "deepseek-ai/DeepSeek-V4.1-Flash-1214", effort: "high" } },
    ],
  })}\n`, "utf8");
  const environment = {
    ...process.env,
    PI_FUSION_FAKE_SCRIPT: scriptFile,
    PI_FUSION_FAKE_TRACE: traceFile,
    PI_FUSION_FAKE_KEY: "sk-test-SECRET123456789",
  };
  let rpc: RpcProcess | undefined;
  try {
    rpc = new RpcProcess(agentDir, cwd, [fixture, entryPath], environment);
    const solos = [
      ["astra", "openai", "gpt-6.3-astra"],
      ["sol", "openai", "gpt-6.2-sol"],
      ["deepseek-tokenpass", "vercel-ai-gateway", "deepseek/deepseek-v4.1-flash"],
      ["deepseek-baseten", "baseten", "deepseek-ai/DeepSeek-V4.1-Flash-1214"],
    ] as const;
    for (const [key, provider, id] of solos) {
      const selection = await rpc.command("prompt", { message: `/fusion solo ${key}` });
      assert.equal((selection.data as { disposition?: string }).disposition, "handled");
      const state: Record<string, unknown> = await rpc.command("get_state");
      const activeModel: { provider?: string; id?: string } | undefined =
        (state.data as { model?: { provider?: string; id?: string } }).model;
      assert.equal(activeModel?.provider, provider);
      assert.equal(activeModel?.id, id);
    }

    const pairs = [
      ["astra+sol", "gpt-6.3-astra"],
      ["astra+deepseek-tokenpass", "gpt-6.3-astra"],
      ["astra+deepseek-baseten", "gpt-6.3-astra"],
      ["sol+deepseek-tokenpass", "gpt-6.2-sol"],
      ["sol+deepseek-baseten", "gpt-6.2-sol"],
    ] as const;
    for (let index = 0; index < pairs.length; index += 1) {
      const [key, expectedLead] = pairs[index];
      const selection: Record<string, unknown> = await rpc.command("prompt", { message: `/fusion pair ${key}` });
      assert.equal((selection.data as { disposition?: string }).disposition, "handled");
      const state: Record<string, unknown> = await rpc.command("get_state");
      const activeModel: { id?: string } | undefined = (state.data as { model?: { id?: string } }).model;
      assert.equal(activeModel?.id, expectedLead);
      const prompt: Record<string, unknown> = await rpc.promptAndSettle(
        `Start pair ${index + 1} handoff. PARENT-TRANSCRIPT-SENTINEL`,
      );
      assert.equal((prompt.data as { disposition?: string }).disposition, "started");
      assert.equal(await rpc.lastAssistantText(), `Lead finished pair ${index + 1}.`);
    }
    await rpc.command("prompt", { message: "/fusion stats" });
    const stats = await rpc.waitFor((record) => JSON.stringify(record).includes("Agent usage:"), 5000);
    assert.match(JSON.stringify(stats), /sidekick/i);
    const childSessions = fileContents(join(agentDir, "fusion", "sessions"));
    assert.ok(childSessions.some((contents) => contents.includes("OpenAI sidekick report 1")));
    assert.ok(childSessions.some((contents) => contents.includes("Gateway sidekick report 2")));
    assert.ok(childSessions.some((contents) => contents.includes("Baseten sidekick report 3")));
    assert.equal(childSessions.some((contents) => contents.includes("sk-test-SECRET123456789")), false);
    assert.equal(childSessions.some((contents) => contents.includes("PARENT-TRANSCRIPT-SENTINEL")), false);
  } finally {
    await rpc?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
