import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JobManager } from "../../src/jobs.ts";
import { WriterLock } from "../../src/lock.ts";
import { appendLog, redact, textDigest } from "../../src/log.ts";
import { SidekickManager } from "../../src/sidekick.ts";
import { bindToolExecution } from "../../src/tool-execution.ts";
import type { ChildAgent, ChildAgentSpec, ChildRunOptions, ChildRunResult } from "../../src/runtime-types.ts";
import type { ModelLike } from "../../src/models.ts";
import { projectKey } from "../../src/paths.ts";

const model: ModelLike = { provider: "fake", id: "flash", name: "Fake Flash", reasoning: true };

function temporaryDirectory(): string {
  return os.tmpdir();
}

function createWorkspace(root: string): string {
  const cwd = path.join(root, "Prüfung 测试 repo");
  mkdirSync(cwd, { recursive: true });
  return cwd;
}

function result(text: string, aborted = false): ChildRunResult {
  return { text, aborted, usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 } };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("writer lock is exclusive, releases after failures, and removes stale pids", () => {
  const root = mkdtempSync(path.join(temporaryDirectory(), "fusion-lock-"));
  try {
    const cwd = createWorkspace(root);
    const locksDir = path.join(root, "locks");
    const first = new WriterLock(locksDir);
    const second = new WriterLock(locksDir);
    const lease = first.tryAcquire(cwd, "sidekick");
    assert.equal(lease.ok, true);
    const blocked = second.tryAcquire(cwd, "subagent");
    assert.equal(blocked.ok, false);
    if (!lease.ok) throw new Error("lock missing");
    lease.lease.release();
    const recovered = second.tryAcquire(cwd, "subagent");
    assert.equal(recovered.ok, true);
    if (recovered.ok) recovered.lease.release();
    try {
      const thrownLease = first.tryAcquire(cwd, "throwing-job");
      assert.equal(thrownLease.ok, true);
      if (!thrownLease.ok) throw new Error("lock missing before throwing job");
      try {
        throw new Error("runner failed");
      } finally {
        thrownLease.lease.release();
      }
    } catch (error) {
      assert.match(String(error), /runner failed/);
    }
    const afterError = second.tryAcquire(cwd, "after-error");
    assert.equal(afterError.ok, true);
    if (afterError.ok) afterError.lease.release();
    const otherCwd = path.join(root, "other");
    mkdirSync(otherCwd);
    const active = second.tryAcquire(otherCwd, "other");
    assert.equal(active.ok, true);
    if (active.ok) active.lease.release();

    const stalePath = path.join(locksDir, `${projectKey(cwd)}.lock`);
    writeFileSync(stalePath, JSON.stringify({ pid: 2147483647, agent: "stale", since: Date.now() }), "utf8");
    const staleAttempt = first.tryAcquire(cwd, "fresh");
    assert.equal(staleAttempt.ok, true);
    if (staleAttempt.ok) staleAttempt.lease.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("log redaction masks token formats and never stores prompt bodies", () => {
  const secret = "custom-secret-value-12345";
  const redacted = redact(`sk-abc123456789 Bearer bearer-token-123 ${"a".repeat(40)} ${secret}`, { DEMO_SECRET: secret });
  assert.equal(redacted.includes("abc123456789"), false);
  assert.equal(redacted.includes("bearer-token-123"), false);
  assert.equal(redacted.includes("a".repeat(40)), false);
  assert.equal(redacted.includes(secret), false);

  const root = mkdtempSync(path.join(temporaryDirectory(), "fusion-log-"));
  try {
    const dir = path.join(root, "logs");
    const brief = `do not retain ${secret} or all parent transcript text`;
    const briefSha256 = textDigest(brief).sha256;
    const file = appendLog(
      dir,
      { event: "handoff", brief, briefSha256, provider: "fake" },
      new Date("2025-01-02T03:04:05.000Z"),
      { DEMO_SECRET: secret },
    );
    const contents = readFileSync(file, "utf8");
    assert.equal(contents.includes(brief), false);
    assert.equal(contents.includes(secret), false);
    assert.match(briefSha256, /^[a-f0-9]{64}$/);
    assert.ok(contents.includes(briefSha256));
    assert.equal(contents.includes("sha256"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tool execution binding forwards Pi's signal and returns interrupted results", async () => {
  const controller = new AbortController();
  const context = { cwd: "workspace" } as never;
  const execute = bindToolExecution(
    async (_params: { brief: string }, invocation) => {
      assert.equal(invocation.signal, controller.signal);
      assert.equal(invocation.ctx, context);
      const interrupted = invocation.signal?.aborted ?? false;
      return { text: interrupted ? "interrupted" : "completed", isError: interrupted };
    },
    (toolResult) => ({
      content: [{ type: "text" as const, text: toolResult.text }],
      details: undefined,
      isError: toolResult.isError,
    }),
  );
  controller.abort();
  const result = await execute("call-1", { brief: "stop" }, controller.signal, undefined, context);
  const content = result.content[0];
  assert.ok(content && content.type === "text");
  assert.equal(content.text, "interrupted");
  assert.equal(result.isError, true);
});

test("sidekick reuses one child session and sends only the brief", async () => {
  const root = mkdtempSync(path.join(temporaryDirectory(), "fusion-sidekick-"));
  try {
    const cwd = createWorkspace(root);
    const calls: string[] = [];
    const specs: ChildAgentSpec[] = [];
    let created = 0;
    const factory = {
      async createChildAgent(spec: ChildAgentSpec): Promise<ChildAgent> {
        created += 1;
        specs.push(spec);
        return {
          async run(text) {
            calls.push(text);
            return result("completed");
          },
          async abort() {},
          async dispose() {},
          activeToolNames() { return spec.tools; },
        };
      },
    };
    const manager = new SidekickManager({
      factory,
      lock: new WriterLock(path.join(root, "locks")),
      logDir: path.join(root, "logs"),
    });
    const request = {
      cwd,
      piSessionId: "session 123",
      agentDir: root,
      sessionsDir: path.join(root, "fusion", "sessions"),
      model,
      modelRef: { provider: "fake", id: "flash", effort: "high" as const },
      tools: ["read", "write"],
      trustedProject: false,
      timeoutSec: 5,
    };
    await manager.run({ ...request, brief: "implement only this brief" });
    await manager.run({ ...request, brief: "continue this brief" });
    assert.equal(created, 1);
    assert.deepEqual(calls, ["implement only this brief", "continue this brief"]);
    assert.equal(specs[0].trustedProject, false);
    assert.equal(specs[0].systemPromptAppend.includes("You are the sidekick"), true);
    assert.match(specs[0].sessionFile, /sidekick--fake--flash\.jsonl$/);
    await manager.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sidekick maps credentials, rate-limit, timeout, and interruption errors", async () => {
  const root = mkdtempSync(path.join(temporaryDirectory(), "fusion-sidekick-errors-"));
  try {
    const cwd = createWorkspace(root);
    const managerFor = (run: (text: string, options?: ChildRunOptions) => Promise<ChildRunResult>) => new SidekickManager({
      factory: {
        async createChildAgent(spec) {
          return { run, async abort() {}, async dispose() {}, activeToolNames() { return spec.tools; } };
        },
      },
      lock: new WriterLock(path.join(root, "locks")),
      logDir: path.join(root, "logs"),
    });
    const request = {
      cwd,
      piSessionId: "s1",
      agentDir: root,
      sessionsDir: path.join(root, "sessions"),
      model,
      modelRef: { provider: "fake", id: "flash", effort: "high" as const },
      brief: "run this",
      tools: ["read"],
      trustedProject: true,
      timeoutSec: 1,
    };

    const noAuth = managerFor(async () => { throw new Error("Missing API key"); });
    const missing = await noAuth.run(request);
    assert.match(missing.text, /run \/login fake/);

    const rateLimited = managerFor(async () => { throw Object.assign(new Error("provider error"), { status: 429 }); });
    const limited = await rateLimited.run(request);
    assert.match(limited.text, /rate-limited.*429/i);
    assert.match(limited.text, /No provider fallback/);
    const forbidden = managerFor(async () => { throw Object.assign(new Error("denied"), { status: 403 }); });
    const forbiddenResult = await forbidden.run(request);
    assert.match(forbiddenResult.text, /403/);
    assert.match(forbiddenResult.text, /No provider fallback/);

    const timeoutManager = managerFor((_text, options) => new Promise((resolve) => {
      options?.signal?.addEventListener("abort", () => resolve(result("partial work", true)), { once: true });
    }));
    const timeout = await timeoutManager.run({ ...request, timeoutSec: 0.01 });
    assert.match(timeout.text, /timed out/);
    assert.match(timeout.text, /partial work/);

    let first = true;
    let created = 0;
    const interruptedManager = new SidekickManager({
      factory: {
        async createChildAgent(spec) {
          created += 1;
          return {
            async run(_text, options) {
              if (first) {
                first = false;
                return new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve(result("interrupted partial", true)), { once: true }));
              }
              return result("resumed");
            },
            async abort() {},
            async dispose() {},
            activeToolNames() { return spec.tools; },
          };
        },
      },
      lock: new WriterLock(path.join(root, "other-locks")),
      logDir: path.join(root, "logs"),
    });
    const controller = new AbortController();
    const run = interruptedManager.run({ ...request, signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    const interrupted = await run;
    assert.match(interrupted.text, /interrupted partial/);
    const resumed = await interruptedManager.run(request);
    assert.match(resumed.text, /resumed/);
    assert.equal(created, 1);
    await Promise.all([noAuth.dispose(), rateLimited.dispose(), forbidden.dispose(), timeoutManager.dispose(), interruptedManager.dispose()]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sidekick and job logs never contain briefs, task text, or fake keys", async () => {
  const root = mkdtempSync(path.join(temporaryDirectory(), "fusion-log-secrecy-"));
  try {
    const cwd = createWorkspace(root);
    const secret = "sk-test-SECRET123456789";
    const brief = `implement private work with ${secret}`;
    const task = `review private work with ${secret}`;
    const sidekick = new SidekickManager({
      factory: {
        async createChildAgent(spec) {
          return {
            async run() { return result("done"); },
            async abort() {},
            async dispose() {},
            activeToolNames() { return spec.tools; },
          };
        },
      },
      lock: new WriterLock(path.join(root, "locks")),
      logDir: path.join(root, "logs"),
    });
    await sidekick.run({
      cwd,
      piSessionId: "secret-log-session",
      agentDir: root,
      sessionsDir: path.join(root, "sessions"),
      model,
      modelRef: { provider: "fake", id: "flash", effort: "high" },
      brief,
      tools: ["read"],
      trustedProject: true,
      timeoutSec: 1,
    });

    const jobs = new JobManager({
      maxConcurrent: 1,
      lock: new WriterLock(path.join(root, "job-locks")),
      logDir: path.join(root, "logs"),
      async createRunner() {
        return {
          async run() { return result("done"); },
          async abort() {},
          async dispose() {},
          activeToolNames() { return ["read"]; },
        };
      },
    });
    await jobs.start({
      role: "reviewer",
      task,
      cwd,
      sessionFile: path.join(root, "job.jsonl"),
      writable: false,
      background: false,
    });
    const logFile = path.join(root, "logs", `fusion-${new Date().toISOString().slice(0, 10)}.log`);
    const contents = readFileSync(logFile, "utf8");
    assert.equal(contents.includes(brief), false);
    assert.equal(contents.includes(task), false);
    assert.equal(contents.includes(secret), false);
    await Promise.all([sidekick.dispose(), jobs.dispose()]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("jobs run in parallel, queue excess work, cancel independently, resume, and await foreground", async () => {
  const root = mkdtempSync(path.join(temporaryDirectory(), "fusion-jobs-"));
  try {
    const cwd = createWorkspace(root);
    let running = 0;
    let peak = 0;
    let creates = 0;
    const gates = new Map<string, () => void>();
    const manager = new JobManager({
      maxConcurrent: 5,
      lock: new WriterLock(path.join(root, "locks")),
      logDir: path.join(root, "logs"),
      async createRunner(job) {
        creates += 1;
        return {
          async run(text, options) {
            running += 1;
            peak = Math.max(peak, running);
            try {
              if (text.startsWith("blocked")) {
                return await new Promise<ChildRunResult>((resolve) => {
                  let settled = false;
                  gates.set(text, () => {
                    if (settled) return;
                    settled = true;
                    resolve(result(`done ${text}`));
                  });
                  options?.signal?.addEventListener("abort", () => {
                    if (settled) return;
                    settled = true;
                    resolve(result(`cancelled ${text}`, true));
                  }, { once: true });
                });
              }
              return result(`${job.id}:${text}`);
            } finally {
              running -= 1;
            }
          },
          async abort() {},
          async dispose() {},
          activeToolNames() { return ["read"]; },
        };
      },
    });

    const backgroundJobs = await Promise.all(Array.from({ length: 7 }, (_, index) => manager.start({
      role: "tester",
      task: `blocked ${index}`,
      cwd,
      sessionFile: path.join(root, `${index}.jsonl`),
      writable: false,
      background: true,
    })));
    await waitFor(() => manager.list().filter((job) => job.status === "running").length === 5);
    assert.equal(manager.list().filter((job) => job.status === "queued").length, 2);
    assert.equal(peak, 5);
    for (let index = 0; index < 7; index += 1) {
      await waitFor(() => gates.size > index);
      [...gates.values()][index]();
    }
    await waitFor(() => manager.list().every((job) => job.status === "done"));
    assert.equal(manager.list().length, 7);

    peak = 0;
    const cancelFirst = await manager.start({
      role: "tester",
      task: "blocked cancel",
      cwd,
      sessionFile: path.join(root, "cancel.jsonl"),
      writable: false,
      background: true,
    });
    const finishSecond = await manager.start({
      role: "tester",
      task: "blocked finish",
      cwd,
      sessionFile: path.join(root, "finish.jsonl"),
      writable: false,
      background: true,
    });
    await waitFor(() => manager.list().filter((job) => job.status === "running").length === 2);
    await manager.cancel(cancelFirst.job.id);
    gates.get("blocked finish")?.();
    await waitFor(() => ["cancelled", "done"].includes(manager.get(cancelFirst.job.id)?.status ?? ""));
    await waitFor(() => manager.get(finishSecond.job.id)?.status === "done");

    const foreground = await manager.start({
      role: "reviewer",
      task: "quick foreground result",
      cwd,
      sessionFile: path.join(root, "foreground.jsonl"),
      writable: false,
      background: false,
    });
    assert.equal(foreground.job.status, "done");
    assert.match(foreground.foregroundText ?? "", /quick foreground result/);
    const runnerCount = creates;
    const resumed = await manager.resume(foreground.job.id, "continue it");
    assert.equal(resumed?.status, "running");
    await waitFor(() => manager.get(foreground.job.id)?.status === "done" && manager.get(foreground.job.id)?.turns === 2);
    assert.equal(creates, runnerCount);
    await manager.dispose();
    assert.equal(backgroundJobs.length, 7);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a writable foreground job fails fast while another writer holds the workspace lock", async () => {
  const root = mkdtempSync(path.join(temporaryDirectory(), "fusion-writable-job-"));
  try {
    const cwd = createWorkspace(root);
    const lock = new WriterLock(path.join(root, "locks"));
    const held = lock.tryAcquire(cwd, "sidekick");
    assert.equal(held.ok, true);
    let created = false;
    const jobs = new JobManager({
      maxConcurrent: 5,
      lock,
      logDir: path.join(root, "logs"),
      async createRunner() {
        created = true;
        throw new Error("runner should not start while locked");
      },
    });
    const result = await jobs.start({
      role: "implementer",
      task: "write a file",
      cwd,
      sessionFile: path.join(root, "implementer.jsonl"),
      writable: true,
      background: false,
    });
    assert.equal(result.job.status, "failed");
    assert.match(result.foregroundText ?? "", /locked by sidekick/);
    assert.equal(created, false);
    if (held.ok) held.lease.release();
    await jobs.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
