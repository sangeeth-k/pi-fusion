import type { ModelRef } from "./config.ts";
import type { ModelLike } from "./models.ts";
import { childSessionFile } from "./agents.ts";
import { redact, appendLog, textDigest } from "./log.ts";
import { SIDEKICK_PROMPT as SIDEKICK_SYSTEM_PROMPT } from "./prompts.ts";
import type { ChildAgent, ChildAgentFactory, ChildRunResult, ToolResult } from "./runtime-types.ts";
import type { WriterLock } from "./lock.ts";

export interface SidekickRequest {
  cwd: string;
  piSessionId: string;
  agentDir: string;
  sessionsDir: string;
  model: ModelLike;
  modelRef: ModelRef;
  brief: string;
  tools: string[];
  trustedProject: boolean;
  timeoutSec: number;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  adapterContext?: unknown;
}

export interface SidekickManagerOptions {
  factory: ChildAgentFactory;
  lock: WriterLock;
  logDir: string;
  onUsage?: (model: ModelLike, usage: ChildRunResult["usage"], agent: string) => void;
}

function errorStatus(error: unknown): number | undefined {
  if (error !== null && typeof error === "object") {
    const status = (error as { status?: unknown; statusCode?: unknown }).status
      ?? (error as { statusCode?: unknown }).statusCode;
    if (typeof status === "number") return status;
  }
  return undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class SidekickManager {
  private readonly options: SidekickManagerOptions;
  private readonly children = new Map<string, Promise<ChildAgent>>();

  constructor(options: SidekickManagerOptions) {
    this.options = options;
  }

  private getChild(request: SidekickRequest): Promise<ChildAgent> {
    const sessionFile = childSessionFile(
      request.sessionsDir,
      request.cwd,
      request.piSessionId,
      "sidekick",
      request.model,
    );
    const key = `${sessionFile}|${request.model.provider}|${request.model.id}`;
    const existing = this.children.get(key);
    if (existing) return existing;

    const created = this.options.factory.createChildAgent({
      cwd: request.cwd,
      agentDir: request.agentDir,
      model: request.model,
      effort: request.modelRef.effort,
      tools: request.tools,
      systemPromptAppend: SIDEKICK_SYSTEM_PROMPT,
      sessionFile,
      trustedProject: request.trustedProject,
    }, request.adapterContext);
    this.children.set(key, created);
    created.catch(() => this.children.delete(key));
    return created;
  }

  async run(request: SidekickRequest): Promise<ToolResult> {
    const brief = request.brief.trim();
    if (!brief) return { text: "A non-empty sidekick brief is required.", isError: true };
    const lock = this.options.lock.tryAcquire(request.cwd, "fusion-sidekick");
    if (!lock.ok) {
      return {
        text: `The workspace is locked by ${lock.holder.agent}; wait for that writer to finish before handing off.`,
        details: { holder: lock.holder.agent },
        isError: true,
      };
    }

    const startedAt = Date.now();
    const digest = textDigest(brief);
    const controller = new AbortController();
    let timedOut = false;
    let interrupted = request.signal?.aborted ?? false;
    if (interrupted) controller.abort();
    const abortFromParent = () => {
      interrupted = true;
      controller.abort();
    };
    request.signal?.addEventListener("abort", abortFromParent, { once: true });
    appendLog(this.options.logDir, {
      event: "handoff.start",
      provider: request.model.provider,
      model: request.model.id,
      briefLength: digest.length,
      briefSha256: digest.sha256,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, request.timeoutSec) * 1000);

    try {
      const child = await this.getChild(request);
      const result = await child.run(brief, {
        signal: controller.signal,
        onProgress: request.onProgress,
      });
      const durationMs = Date.now() - startedAt;
      this.options.onUsage?.(request.model, result.usage, "sidekick");
      appendLog(this.options.logDir, {
        event: "handoff.end",
        provider: request.model.provider,
        model: request.model.id,
        durationMs,
        usage: result.usage,
        brief: brief,
        briefLength: digest.length,
        briefSha256: digest.sha256,
        aborted: result.aborted || interrupted || timedOut,
      });

      if (timedOut || (result.aborted && !interrupted)) {
        return {
          text: `Sidekick handoff timed out after ${request.timeoutSec} seconds.${result.text ? `\n\nPartial report:\n${result.text}` : ""}`,
          details: { tokens: result.usage, durationMs },
          isError: true,
        };
      }
      if (interrupted || result.aborted) {
        return {
          text: `Sidekick handoff interrupted.${result.text ? `\n\nPartial report:\n${result.text}` : ""}`,
          details: { tokens: result.usage, durationMs },
          isError: true,
        };
      }
      return {
        text: result.text || "Sidekick returned no text.",
        details: {
          tokens: result.usage,
          durationMs,
          sessionFile: childSessionFile(request.sessionsDir, request.cwd, request.piSessionId, "sidekick", request.model),
        },
      };
    } catch (error) {
      const status = errorStatus(error);
      const message = errorText(error);
      let text: string;
      if (status === 429 || /\b429\b|rate.?limit/i.test(message)) {
        text = `Sidekick provider ${request.model.provider} rate-limited the request (429). No provider fallback was attempted.`;
      } else if (status === 403 || /\b403\b|forbidden/i.test(message)) {
        text = `Sidekick provider ${request.model.provider} rejected the request (403). No provider fallback was attempted.`;
      } else if (/api.?key|credentials|authentication|unauthorized/i.test(message)) {
        text = `Sidekick provider ${request.model.provider} has no usable credentials; run /login ${request.model.provider}.`;
      } else if (timedOut) {
        text = `Sidekick handoff timed out after ${request.timeoutSec} seconds.`;
      } else if (interrupted) {
        text = "Sidekick handoff interrupted.";
      } else {
        text = `Sidekick failed: ${redact(message)}`;
      }
      const durationMs = Date.now() - startedAt;
      appendLog(this.options.logDir, {
        event: "handoff.error",
        provider: request.model.provider,
        model: request.model.id,
        durationMs,
        errorKind: status === 429 ? "rate-limit" : status === 403 ? "forbidden" : interrupted ? "interrupted" : "error",
        error: message,
        briefLength: digest.length,
        briefSha256: digest.sha256,
      });
      return { text, details: { durationMs }, isError: true };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abortFromParent);
      lock.lease.release();
    }
  }

  async dispose(): Promise<void> {
    const children = await Promise.allSettled([...this.children.values()]);
    this.children.clear();
    await Promise.all(children.flatMap((result) => result.status === "fulfilled" ? [result.value.dispose()] : []));
  }
}
