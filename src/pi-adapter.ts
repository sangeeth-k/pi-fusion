import { mkdirSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai/compat";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
  AgentSession,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  InlineExtension,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Effort } from "./config.ts";
import type { ModelLike } from "./models.ts";
import type {
  ChildAgent,
  ChildAgentSpec,
  FusionToolHandlers,
  ToolResult,
  UsageTotals,
} from "./runtime-types.ts";

export interface PiAdapter {
  getAgentDir(): string;
  listAvailableModels(context: ExtensionContext): ModelLike[];
  findModel(context: ExtensionContext, provider: string, id: string): ModelLike | undefined;
  hasAuth(context: ExtensionContext, provider: string): Promise<boolean>;
  supportedEfforts(model: ModelLike): Effort[];
  createChildAgent(spec: ChildAgentSpec, context?: unknown): Promise<ChildAgent>;
  createTools(handlers: FusionToolHandlers): ToolDefinition<any>[];
}

function asModel(model: ModelLike): Model<any> {
  return model as Model<any>;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readUsage(message: unknown): UsageTotals {
  if (message === null || typeof message !== "object") {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  }
  const usage = (message as { usage?: Record<string, unknown> }).usage;
  const cost = usage?.cost;
  const costObject = cost !== null && typeof cost === "object" ? cost as Record<string, unknown> : undefined;
  return {
    input: number(usage?.input),
    output: number(usage?.output),
    cacheRead: number(usage?.cacheRead),
    cacheWrite: number(usage?.cacheWrite),
    costUsd: number(costObject?.total),
  };
}

function addUsage(total: UsageTotals, next: UsageTotals): void {
  total.input += next.input;
  total.output += next.output;
  total.cacheRead += next.cacheRead;
  total.cacheWrite += next.cacheWrite;
  total.costUsd += next.costUsd;
}

function messageText(message: unknown): string {
  if (message === null || typeof message !== "object") return "";
  const candidate = message as { role?: string; content?: unknown };
  if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) return "";
  return candidate.content
    .filter((part): part is { type: "text"; text: string } => (
      part !== null && typeof part === "object"
      && (part as { type?: string }).type === "text"
      && typeof (part as { text?: unknown }).text === "string"
    ))
    .map((part) => part.text)
    .join("");
}

function buildToolResult(result: ToolResult) {
  return {
    content: [{ type: "text" as const, text: result.text }],
    details: result.details,
    isError: result.isError ?? false,
  };
}

export function createPiAdapter(pi: ExtensionAPI): PiAdapter {
  return {
    getAgentDir,
    listAvailableModels(context) {
      return context.modelRegistry.getAvailable();
    },
    findModel(context, provider, id) {
      return context.modelRegistry.find(provider, id);
    },
    async hasAuth(context, provider) {
      return Boolean(await context.modelRegistry.getProviderAuth(provider));
    },
    supportedEfforts(model) {
      return getSupportedThinkingLevels(asModel(model)) as Effort[];
    },
    async createChildAgent(spec, context) {
      if (!context) throw new Error("Child agent context is unavailable.");
      const extensionContext = context as ExtensionContext;
      const runtime = await ModelRuntime.create({
        authPath: path.join(spec.agentDir, "auth.json"),
        refreshOnCreate: false,
      });
      const extensionProvider = extensionContext.modelRegistry.getRegisteredProviderConfig(spec.model.provider);
      if (extensionProvider) runtime.registerProvider(spec.model.provider, extensionProvider);

      const model = runtime.getModel(spec.model.provider, spec.model.id);
      if (!model) {
        await runtime.dispose();
        throw new Error(`Child model ${spec.model.provider}/${spec.model.id} is not available.`);
      }

      mkdirSync(path.dirname(spec.sessionFile), { recursive: true });
      const sessionManager = SessionManager.create(spec.cwd, path.dirname(spec.sessionFile));
      sessionManager.setSessionFile(spec.sessionFile);

      const tools = new Set(spec.tools);
      const guard: InlineExtension = (inlinePi) => {
        inlinePi.on("tool_call", (event) => {
          if (!tools.has(event.toolName)) {
            return {
              block: true,
              reason: `The ${event.toolName} tool is not permitted for this agent.`,
            };
          }
        });
      };
      const resourceLoader = new DefaultResourceLoader({
        cwd: spec.cwd,
        agentDir: spec.agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: !spec.trustedProject,
        appendSystemPrompt: [spec.systemPromptAppend],
        extensionFactories: [guard],
      });

      let session: AgentSession;
      try {
        const created = await createAgentSession({
          cwd: spec.cwd,
          agentDir: spec.agentDir,
          modelRuntime: runtime,
          model,
          thinkingLevel: spec.effort as ThinkingLevel,
          tools: spec.tools,
          resourceLoader,
          sessionManager,
        });
        session = created.session;
      } catch (error) {
        await runtime.dispose();
        throw error;
      }

      return {
        async run(text, options) {
          const start = session.messages.length;
          const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
          let interrupted = options?.signal?.aborted ?? false;
          const onAbort = () => {
            interrupted = true;
            void session.abort();
          };
          const unsubscribe = session.subscribe((event) => {
            if (event.type === "tool_execution_start") {
              options?.onProgress?.(`Using ${event.toolName}`);
            } else if (event.type === "turn_start") {
              options?.onProgress?.("Starting agent turn");
            }
          });
          if (interrupted) void session.abort();
          options?.signal?.addEventListener("abort", onAbort, { once: true });
          try {
            await session.prompt(text);
          } catch (error) {
            if (!interrupted) throw error;
          } finally {
            options?.signal?.removeEventListener("abort", onAbort);
            unsubscribe();
          }
          const messages = session.messages.slice(start);
          const providerError = messages.find((message) => (
            message.role === "assistant" && message.stopReason === "error"
          ));
          if (providerError?.role === "assistant") {
            throw new Error(providerError.errorMessage ?? "Child provider request failed.");
          }
          const output = messages.map(messageText).filter(Boolean).join("\n");
          for (const message of messages) addUsage(totals, readUsage(message));
          return { text: output, usage: totals, aborted: interrupted };
        },
        async abort() {
          await session.abort();
        },
        async dispose() {
          await session.dispose();
          await runtime.dispose();
        },
        activeToolNames() {
          return session.getActiveToolNames();
        },
      };
    },
    createTools(handlers) {
      const sidekickParameters = Type.Object({ brief: Type.String() });
      const subagentParameters = Type.Object({
        role: Type.String(),
        task: Type.String(),
        background: Type.Optional(Type.Boolean()),
      });
      const jobsParameters = Type.Object({
        action: Type.Union([
          Type.Literal("list"),
          Type.Literal("status"),
          Type.Literal("cancel"),
          Type.Literal("resume"),
        ]),
        jobId: Type.Optional(Type.String()),
        message: Type.Optional(Type.String()),
      });
      const sidekick: ToolDefinition<typeof sidekickParameters> = {
        name: "fusion_sidekick",
        label: "Fusion sidekick",
        description: "Delegate implementation work to the persistent Fusion sidekick.",
        parameters: sidekickParameters,
        execute: async (_toolCallId, params, context) => {
          const result = await handlers.sidekick(params.brief, context);
          return buildToolResult(result);
        },
      };
      const subagent: ToolDefinition<typeof subagentParameters> = {
        name: "fusion_subagent",
        label: "Fusion subagent",
        description: "Start a focused explorer, tester, reviewer, or configured custom subagent.",
        parameters: subagentParameters,
        execute: async (_toolCallId, params, context) => {
          const result = await handlers.subagent(params.role, params.task, params.background ?? false, context);
          return buildToolResult(result);
        },
      };
      const jobs: ToolDefinition<typeof jobsParameters> = {
        name: "fusion_jobs",
        label: "Fusion jobs",
        description: "List, inspect, cancel, or resume subagent jobs.",
        parameters: jobsParameters,
        execute: async (_toolCallId, params) => {
          const result = await handlers.jobs(params.action, params.jobId, params.message);
          return buildToolResult(result);
        },
      };
      return [sidekick, subagent, jobs];
    },
  };
}
