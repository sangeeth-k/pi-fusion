import { randomBytes } from "node:crypto";
import type { ChildAgent, ChildAgentFactory, ChildRunResult } from "./runtime-types.ts";
import type { WriterLock, LockLease } from "./lock.ts";
import { appendLog, redact, textDigest } from "./log.ts";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface JobView {
  id: string;
  role: string;
  task: string;
  status: JobStatus;
  progress: string;
  turns: number;
  usage: ChildRunResult["usage"];
  result?: string;
  error?: string;
  writable: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface JobRecord extends JobView {
  cwd: string;
  sessionFile: string;
}

export interface JobRunnerInput {
  job: JobRecord;
  signal: AbortSignal;
  onProgress(message: string): void;
}

export interface JobManagerOptions {
  maxConcurrent: number;
  lock: WriterLock;
  createRunner(job: JobRecord): Promise<ChildAgent>;
  deliver?(job: JobRecord): void | Promise<void>;
  onUsage?(job: JobRecord, usage: ChildRunResult["usage"]): void;
  logDir: string;
}

interface InternalJob extends JobRecord {
  controller?: AbortController;
  runner?: ChildAgent;
  lease?: LockLease;
  parentSignal?: AbortSignal;
  parentAbort?: () => void;
  onProgress?: (message: string) => void;
  resolveCompletion(result: JobRecord): void;
  completion: Promise<JobRecord>;
  nextInput: string;
  cancelled: boolean;
  background: boolean;
}

function id(): string {
  return randomBytes(5).toString("hex");
}

function cloneView(job: InternalJob): JobRecord {
  const {
    controller: _controller,
    runner: _runner,
    lease: _lease,
    parentSignal: _parentSignal,
    parentAbort: _parentAbort,
    onProgress: _onProgress,
    resolveCompletion: _resolveCompletion,
    completion: _completion,
    nextInput: _nextInput,
    cancelled: _cancelled,
    background: _background,
    ...view
  } = job;
  return { ...view };
}

export class JobManager {
  private readonly options: JobManagerOptions;
  private readonly jobs = new Map<string, InternalJob>();
  private readonly queue: string[] = [];
  private active = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private maxConcurrent: number;

  constructor(options: JobManagerOptions) {
    this.options = options;
    this.maxConcurrent = Math.max(1, Math.min(16, Math.trunc(options.maxConcurrent)));
  }

  setMaxConcurrent(value: number): void {
    this.maxConcurrent = Math.max(1, Math.min(16, Math.trunc(value)));
    this.pump();
  }

  list(): JobRecord[] {
    return [...this.jobs.values()].map(cloneView);
  }

  get(jobId: string): JobRecord | undefined {
    const job = this.jobs.get(jobId);
    return job ? cloneView(job) : undefined;
  }

  async start(input: {
    id?: string;
    role: string;
    task: string;
    cwd: string;
    sessionFile: string;
    writable: boolean;
    background: boolean;
    signal?: AbortSignal;
    onProgress?: (message: string) => void;
  }): Promise<{ job: JobRecord; foregroundText?: string }> {
    let resolveCompletion: (result: JobRecord) => void = () => undefined;
    const completion = new Promise<JobRecord>((resolve) => {
      resolveCompletion = resolve;
    });
    const job: InternalJob = {
      id: input.id ?? id(),
      role: input.role,
      task: input.task,
      cwd: input.cwd,
      status: "queued",
      progress: "Queued",
      turns: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
      writable: input.writable,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sessionFile: input.sessionFile,
      resolveCompletion,
      completion,
      nextInput: input.task,
      cancelled: false,
      background: input.background,
      parentSignal: input.signal,
      onProgress: input.onProgress,
    };
    const blocker = !input.background && input.writable ? this.options.lock.inspect(input.cwd) : undefined;
    this.jobs.set(job.id, job);
    if (blocker) {
      job.status = "failed";
      job.progress = "Workspace is locked by another writer.";
      job.error = `Workspace is locked by ${blocker.agent}.`;
      job.updatedAt = Date.now();
      job.resolveCompletion(cloneView(job));
      return { job: cloneView(job), foregroundText: job.error };
    }
    this.queue.push(job.id);
    if (input.signal) {
      job.parentAbort = () => { void this.cancel(job.id); };
      input.signal.addEventListener("abort", job.parentAbort, { once: true });
      if (input.signal.aborted) job.parentAbort();
      void completion.then(() => input.signal?.removeEventListener("abort", job.parentAbort!));
    }
    const taskDigest = textDigest(job.task);
    appendLog(this.options.logDir, {
      event: "job.queued",
      jobId: job.id,
      role: job.role,
      taskLength: taskDigest.length,
      taskSha256: taskDigest.sha256,
    });
    this.pump();
    if (input.background) return { job: cloneView(job) };
    const finished = await completion;
    return { job: finished, foregroundText: finished.result ?? finished.error ?? "" };
  }

  async cancel(jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job || ["done", "failed", "cancelled"].includes(job.status)) return false;
    if (job.status === "queued") {
      this.cancelQueued(job, "Cancelled before it started.");
      return true;
    }
    job.cancelled = true;
    job.controller?.abort();
    if (job.runner) await job.runner.abort();
    return true;
  }

  async resume(jobId: string, message = "Continue from where you stopped."): Promise<JobRecord | undefined> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === "running" || job.status === "queued") return undefined;
    job.cancelled = false;
    job.background = true;
    job.nextInput = message;
    job.status = "queued";
    job.progress = "Resume queued";
    job.updatedAt = Date.now();
    job.completion = new Promise<JobRecord>((resolveCompletion) => {
      job.resolveCompletion = resolveCompletion;
    });
    this.queue.push(job.id);
    const taskDigest = textDigest(message);
    appendLog(this.options.logDir, {
      event: "job.resumed",
      jobId: job.id,
      role: job.role,
      taskLength: taskDigest.length,
      taskSha256: taskDigest.sha256,
    });
    this.pump();
    return cloneView(job);
  }

  private cancelQueued(job: InternalJob, message: string): void {
    const index = this.queue.indexOf(job.id);
    if (index >= 0) this.queue.splice(index, 1);
    job.status = "cancelled";
    job.progress = message;
    job.error = message;
    job.updatedAt = Date.now();
    job.resolveCompletion(cloneView(job));
    appendLog(this.options.logDir, { event: "job.cancelled", jobId: job.id, role: job.role });
  }

  private pump(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      let selectedIndex = -1;
      let selectedLease: LockLease | undefined;
      for (let index = 0; index < this.queue.length; index += 1) {
        const job = this.jobs.get(this.queue[index]);
        if (!job) {
          this.queue.splice(index, 1);
          index -= 1;
          continue;
        }
        if (!job.writable) {
          selectedIndex = index;
          break;
        }
        const attempt = this.options.lock.tryAcquire(job.cwd, `subagent-${job.id}`);
        if (attempt.ok) {
          selectedIndex = index;
          selectedLease = attempt.lease;
          break;
        }
      }
      if (selectedIndex < 0) {
        this.schedulePump();
        return;
      }
      const [jobId] = this.queue.splice(selectedIndex, 1);
      const job = this.jobs.get(jobId);
      if (!job) {
        selectedLease?.release();
        continue;
      }
      job.lease = selectedLease;
      this.active += 1;
      void this.execute(job);
    }
  }

  private schedulePump(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, 250);
  }

  private async execute(job: InternalJob): Promise<void> {
    job.status = "running";
    job.progress = "Starting";
    job.updatedAt = Date.now();
    job.controller = new AbortController();
    job.turns += 1;
    appendLog(this.options.logDir, { event: "job.started", jobId: job.id, role: job.role });
    try {
      job.runner ??= await this.options.createRunner(cloneView(job));
      const input = job.nextInput;
      const result = await job.runner.run(input, {
        signal: job.controller.signal,
        onProgress: (progress) => {
          job.progress = progress;
          job.updatedAt = Date.now();
          job.onProgress?.(progress);
        },
      });
      job.usage = {
        input: job.usage.input + result.usage.input,
        output: job.usage.output + result.usage.output,
        cacheRead: job.usage.cacheRead + result.usage.cacheRead,
        cacheWrite: job.usage.cacheWrite + result.usage.cacheWrite,
        costUsd: job.usage.costUsd + result.usage.costUsd,
      };
      job.result = result.text;
      this.options.onUsage?.(cloneView(job), result.usage);
      job.status = job.cancelled || result.aborted ? "cancelled" : "done";
      job.progress = job.status === "done" ? "Completed" : "Cancelled";
      job.updatedAt = Date.now();
      appendLog(this.options.logDir, {
        event: job.status === "done" ? "job.done" : "job.cancelled",
        jobId: job.id,
        role: job.role,
        usage: result.usage,
      });
      if (job.background && job.status === "done") await this.options.deliver?.(cloneView(job));
    } catch (error) {
      job.status = job.cancelled ? "cancelled" : "failed";
      job.error = error instanceof Error ? error.message : String(error);
      job.progress = job.status === "failed" ? "Failed" : "Cancelled";
      job.updatedAt = Date.now();
      appendLog(this.options.logDir, {
        event: job.status === "failed" ? "job.failed" : "job.cancelled",
        jobId: job.id,
        role: job.role,
        error: redact(job.error),
      });
    } finally {
      job.lease?.release();
      job.lease = undefined;
      job.controller = undefined;
      this.active -= 1;
      job.resolveCompletion(cloneView(job));
      this.pump();
    }
  }

  async dispose(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    await Promise.all([...this.jobs.values()].map(async (job) => {
      if (job.status === "running") await this.cancel(job.id);
      await job.runner?.dispose();
    }));
  }
}
